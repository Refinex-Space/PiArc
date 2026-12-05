//! Author or install exactly one checked skill tree (ADR-0144).
mod tree;
use super::{SessionIo, ToolIo, policy};
use piarc_config::skills::{Catalog, ResourceDirs};
use piarc_fs::{DirectoryBinding, Scope};
use piarc_host::Peer;
use piarc_protocol::skills::SkillPublicationInput;
use piarc_protocol::skills::{
    ResourceSource, SkillPublicationKind, SkillsPublishParams, SkillsPublishResult,
};
use piarc_protocol::{ErrorKind, ErrorObject};
use std::fs;
use std::path::{Path, PathBuf};
use tokio_util::sync::CancellationToken;
use tree::Tree;

fn invalid(text: &str) -> ErrorObject {
    ErrorObject::new(ErrorKind::InvalidParams, text, false)
}
fn problem(err: impl std::fmt::Display) -> ErrorObject {
    ErrorObject::new(ErrorKind::IoError, err.to_string(), false)
}
fn refused(text: &str) -> ErrorObject {
    ErrorObject::new(ErrorKind::PermissionDenied, text, false)
}
fn unique() -> Result<String, ErrorObject> {
    crate::sessions::new_session_id().map_err(|e| e.to_error_object())
}

fn destination(
    scope: &Scope,
    data: &Path,
    home: Option<&Path>,
    input: Option<&str>,
) -> Result<PathBuf, ErrorObject> {
    let requested = match input {
        None => data.join("skills"),
        Some(s) if s.trim().is_empty() => return Err(invalid("Empty skill destination.")),
        Some(s) if s == "~" || s.starts_with("~/") || s.starts_with("~\\") => home
            .ok_or_else(|| invalid("Home directory unavailable."))?
            .join(s.get(2..).unwrap_or("")),
        Some(s) => PathBuf::from(s),
    };
    let result = scope
        .locate(
            requested
                .to_str()
                .ok_or_else(|| invalid("Invalid destination encoding."))?,
        )
        .map_err(problem)?;
    for path in [&requested, &result] {
        let parts: Vec<_> = path
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_lowercase())
            .collect();
        if parts.iter().any(|c| c == ".git" || c == ".claude.json")
            || parts
                .iter()
                .enumerate()
                .any(|(i, c)| c == ".claude" && parts.get(i + 1).is_none_or(|k| k != "skills"))
        {
            return Err(refused(
                "Only a Claude skills directory may be used for Claude publication.",
            ));
        }
    }
    let under = |parent: &Path| {
        let q = scope.key(parent);
        result
            .ancestors()
            .any(|candidate| scope.key(candidate) == q)
    };
    let data = data.canonicalize().map_err(problem)?;
    if under(&data) && !(under(&data.join("skills")) || under(&data.join("pi/skills"))) {
        return Err(refused(
            "Choose a skill directory outside PiArc's internal application storage.",
        ));
    }
    Ok(result)
}

fn select_target(
    scope: &Scope,
    dirs: &crate::DataDirs,
    resources: &ResourceDirs<'_>,
    input: &SkillPublicationInput,
) -> Result<(PathBuf, Option<String>), ErrorObject> {
    if input.exact_directory == Some(true) && input.destination.is_none() {
        return Err(invalid("An exact directory needs an explicit path."));
    }
    let requested = destination(
        scope,
        dirs.data(),
        dirs.home(),
        input.destination.as_deref(),
    )?;
    let selected = if input.exact_directory == Some(true) {
        let parent = requested
            .parent()
            .ok_or_else(|| invalid("An exact skill directory cannot be a volume root."))?;
        let folder = requested
            .file_name()
            .and_then(|x| x.to_str())
            .filter(|n| tree::portable_part(n))
            .ok_or_else(|| invalid("Invalid exact skill directory name."))?;
        // The parent also has to be a valid skill container, including for a renamed directory.
        destination(scope, dirs.data(), dirs.home(), parent.to_str())?;
        // Never replace an entire discovery root.
        if piarc_config::skills::is_skill_root(resources, &requested) {
            return Err(invalid(
                "The exact destination is a skills catalog; select a skill directory inside it.",
            ));
        }
        (parent.to_owned(), Some(folder.to_owned()))
    } else {
        (requested, None)
    };
    Ok(selected)
}

type InstalledTree = (Tree, (u64, u64));

fn existing(
    path: &Path,
    deny: &dyn Fn(&Path) -> bool,
) -> Result<Option<InstalledTree>, ErrorObject> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(problem(e)),
        Ok(_) => {
            let bound = DirectoryBinding::existing_directory(path).map_err(problem)?;
            let entry = path.join(piarc_config::skills::SKILL_FILE);
            if deny(&entry) {
                return Err(refused(
                    "Read policy prevents inspecting the destination skill.",
                ));
            }
            // Inspect the entry point before walking any user-selected external directory.
            bound.open_file(&entry).map_err(|_| {
                invalid("The destination already exists and is not a readable skill directory.")
            })?;
            let tree = Tree::capture(path, deny)?;
            tree.entry()?;
            bound.verify().map_err(problem)?;
            Ok(Some((tree, bound.identity())))
        }
    }
}

struct Publication {
    payload: Tree,
    previous: Option<InstalledTree>,
    base: DirectoryBinding,
    parent: PathBuf,
    name: String,
    folder: String,
    effects: String,
    source: PathBuf,
}
impl Publication {
    fn target(&self) -> PathBuf {
        self.parent.join(&self.folder)
    }
    fn commit(
        &self,
        deny: &dyn Fn(&Path) -> bool,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Option<PathBuf>, ErrorObject> {
        self.base.verify().map_err(problem)?;
        let mut parent = self.base.clone();
        for component in self
            .parent
            .strip_prefix(self.base.path())
            .map_err(problem)?
            .components()
        {
            let name = component
                .as_os_str()
                .to_str()
                .ok_or_else(|| invalid("Invalid destination component."))?;
            parent = parent.private_child(name, true).map_err(problem)?;
        }
        let target = self.target();
        if existing(&target, deny)? != self.previous {
            return Err(refused("The destination changed. Review it again."));
        }
        let label = format!(".piarc-skill-stage-{}", unique()?);
        let stage = parent.private_child(&label, false).map_err(problem)?;
        let id = stage.identity();
        if let Err(error) = self.payload.write(&stage) {
            stage.remove_private_tree().map_err(problem)?;
            return Err(error);
        }
        drop(stage);
        let backup = self
            .previous
            .as_ref()
            .map(|_| unique().map(|id| format!(".piarc-skill-previous-{}-{id}", self.name)))
            .transpose()?;
        let publish = (|| {
            if cancelled() {
                return Err(refused("Skill publication was cancelled."));
            }
            if let (Some(backup), Some((old, identity))) = (&backup, &self.previous) {
                parent
                    .rename_child_directory(&self.folder, backup, *identity)
                    .map_err(problem)?;
                let parked = Tree::capture(&self.parent.join(backup), &|_| false);
                if !parked.as_ref().is_ok_and(|observed| observed == old) {
                    parent
                        .rename_child_directory(backup, &self.folder, *identity)
                        .map_err(problem)?;
                    return Err(refused("The installed skill changed during replacement."));
                }
            }
            if let Err(e) = parent.rename_child_directory(&label, &self.folder, id) {
                if let (Some(backup), Some((_, identity))) = (&backup, &self.previous) {
                    parent
                        .rename_child_directory(backup, &self.folder, *identity)
                        .map_err(|restore| {
                            problem(format!(
                                "Publication failed ({e}); previous copy retained at {}: {restore}",
                                self.parent.join(backup).display()
                            ))
                        })?;
                }
                return Err(problem(e));
            }
            Ok(())
        })();
        if let Err(error) = publish {
            let remaining =
                DirectoryBinding::existing_directory(&self.parent.join(&label)).map_err(problem)?;
            if remaining.identity() == id {
                remaining.remove_private_tree().map_err(problem)?;
            }
            return Err(error);
        }
        Ok(backup.map(|b| self.parent.join(b)))
    }
}

impl Publication {
    fn inspect(
        source: PathBuf,
        parent: PathBuf,
        folder: Option<String>,
        mode: SkillPublicationKind,
        denied: &dyn Fn(&Path) -> bool,
    ) -> Result<Self, ErrorObject> {
        if denied(&source) {
            return Err(refused(
                "Cannot inspect this source under current read policy.",
            ));
        }
        let payload = Tree::source(&source, denied)?;
        let (name, effects) = payload.describe(
            source.file_name().and_then(|n| n.to_str()).unwrap_or(""),
            mode,
        )?;
        let folder = folder.unwrap_or_else(|| name.clone());
        let target = parent.join(&folder);
        if source != target && (source.starts_with(&target) || target.starts_with(&source)) {
            return Err(invalid("Source and destination overlap."));
        }
        if denied(&target) {
            return Err(refused(
                "Cannot inspect this destination under current read policy.",
            ));
        }
        let previous = existing(&target, denied)?;
        let base = DirectoryBinding::capture(&parent).map_err(problem)?;
        Ok(Publication {
            payload,
            previous,
            base,
            parent,
            name,
            folder,
            effects,
            source,
        })
    }

    fn changes(&self) -> (Vec<PathBuf>, Vec<String>) {
        let target = self.target();
        let mut paths = vec![target.clone(), self.parent.clone()];
        let old = self.previous.as_ref().map(|(tree, _)| tree);
        let mut changes = std::collections::BTreeSet::new();
        for rel in self
            .payload
            .files
            .keys()
            .chain(old.into_iter().flat_map(|tree| tree.files.keys()))
        {
            paths.push(target.join(rel));
            if old.and_then(|tree| tree.files.get(rel)) != self.payload.files.get(rel) {
                changes.insert(rel.display().to_string());
            }
        }
        for rel in self
            .payload
            .directories
            .iter()
            .chain(old.into_iter().flat_map(|tree| tree.directories.iter()))
        {
            paths.push(target.join(rel));
        }
        (paths, changes.into_iter().collect())
    }

    fn summary(&self, scanned: bool, changes: &[String]) -> String {
        let header = if self.previous.is_some() {
            "Replace the installed skill and retain its previous directory."
        } else {
            "Install the selected skill."
        };
        let reach = if scanned {
            "PiArc scans this destination."
        } else {
            "PiArc does not scan this destination. Publish here for another client or for storage?"
        };
        format!(
            "{header}\nFrom {}\nTo {}\n{reach}\n{}Files changed ({})\n{}",
            self.source.display(),
            self.target().display(),
            self.effects,
            changes.len(),
            changes.join("\n")
        )
    }
}

fn enabled(catalog: &Catalog, mode: SkillPublicationKind) -> bool {
    let builtin = match mode {
        SkillPublicationKind::Create => "skill-creator",
        SkillPublicationKind::Install => "skill-installer",
    };
    catalog.skills.iter().any(|skill| {
        skill.info.source == ResourceSource::BuiltIn
            && Path::new(&skill.info.dir)
                .file_name()
                .is_some_and(|n| n == builtin)
            && (skill.info.model_invocable || skill.info.user_invocable)
    })
}

fn editing(s: &SessionIo, peer: &Peer, cancel: &CancellationToken) -> bool {
    !peer.is_closed()
        && !cancel.is_cancelled()
        && super::subagents::current_mode(s) != piarc_protocol::policy::PermissionMode::Plan
}

fn availability(catalog: &Catalog, target: &Path, name: &str, scanned: bool) -> &'static str {
    if let Ok(file) = target.join("SKILL.md").canonicalize() {
        let matches = |path: &str| Path::new(path).canonicalize().is_ok_and(|p| p == file);
        if let Some(skill) = catalog.skills.iter().find(|v| matches(&v.info.path)) {
            return if skill.info.model_invocable || skill.info.user_invocable {
                "available"
            } else {
                "disabled"
            };
        }
        if catalog
            .skills
            .iter()
            .any(|v| v.info.overrides.iter().any(|s| matches(s)))
        {
            return "shadowed";
        }
    }
    if scanned && catalog.skill(name).is_some() {
        "shadowed"
    } else {
        "external"
    }
}

impl ToolIo {
    async fn prepare_skill(
        &self,
        session: &SessionIo,
        params: &SkillPublicationInput,
    ) -> Result<(Publication, bool), ErrorObject> {
        let dirs = self.services()?.storage.dirs();
        let (catalog, settings) = self
            .resource_catalog(session.project(), session.scope.cwd())
            .await?;
        if !enabled(&catalog, params.operation) {
            return Err(refused(
                "This built-in skill is unavailable in the current session.",
            ));
        }
        let resources = ResourceDirs {
            cwd: session.scope.cwd(),
            home: dirs.home(),
            data: Some(dirs.data()),
            packages: &settings.packages().active,
        };
        let (parent, folder) = select_target(&session.scope, dirs, &resources, params)?;
        let source = session.scope.locate(&params.source).map_err(problem)?;
        if !source.starts_with(session.scope.root()) {
            return Err(refused(
                "Stage the selected skill inside this workspace first.",
            ));
        }
        let mode = params.operation;
        let rules = self.read_deny(session).await?;
        let plan = tokio::task::spawn_blocking(move || {
            Publication::inspect(source, parent, folder, mode, &|p| {
                rules.as_ref().is_some_and(|r| r.restricted_evidence(p))
            })
        })
        .await
        .map_err(problem)??;
        let scanned = piarc_config::skills::scans_skill_directory(&resources, &plan.target());
        Ok((plan, scanned))
    }

    async fn publish_checked(
        &self,
        session: &SessionIo,
        p: &SkillsPublishParams,
        plan: Publication,
        scanned: bool,
        peer: &Peer,
        cancel: &CancellationToken,
    ) -> Result<Option<PathBuf>, ErrorObject> {
        let target = plan.target();
        let (paths, changes) = plan.changes();
        if !self.skill_files_allowed(session, &paths).await? {
            return Err(refused("File rules deny this skill destination."));
        }
        self.confirm_skill_publication(p, &target, &plan.summary(scanned, &changes), peer, cancel)
            .await?;
        let (catalog, _) = self
            .resource_catalog(session.project(), session.scope.cwd())
            .await?;
        if !enabled(&catalog, p.input.operation)
            || !editing(session, peer, cancel)
            || !self.skill_files_allowed(session, &paths).await?
        {
            return Err(refused("The active publication policy changed."));
        }
        let rules = self.read_deny(session).await?;
        let locks = self.file_locks();
        let key = session.scope.key(&target);
        let peer = peer.clone();
        let cancel = cancel.clone();
        tokio::task::spawn_blocking(move || {
            let _lock = locks.lock(&key);
            let deny = |p: &Path| rules.as_ref().is_some_and(|r| r.restricted_evidence(p));
            let cancelled = || cancel.is_cancelled() || peer.is_closed();
            if cancelled() {
                return Err(refused("Skill publication cancelled."));
            }
            if Tree::source(&plan.source, &deny)? != plan.payload {
                return Err(refused("The staged skill changed. Review it again."));
            }
            plan.commit(&deny, &cancelled)
        })
        .await
        .map_err(problem)?
    }

    pub(super) async fn publish_skill(
        &self,
        p: SkillsPublishParams,
        peer: &Peer,
    ) -> Result<SkillsPublishResult, ErrorObject> {
        let session = self.session(&p.session_id)?;
        let input = serde_json::to_value(&p.input).map_err(problem)?;
        self.claim_native_tool(
            "PublishSkill",
            &p.session_id,
            &p.tool_call_id,
            input
                .as_object()
                .ok_or_else(|| invalid("Expected tool input."))?,
            peer,
        )?;
        let cancel = policy::memory::generation(&session);
        if !editing(&session, peer, &cancel) {
            return Err(refused(
                "Skill publication needs an active editing session.",
            ));
        }
        let (plan, scanned) = self.prepare_skill(&session, &p.input).await?;
        let target = plan.target();
        let name = plan.name.clone();
        let (status, backup) = if plan
            .previous
            .as_ref()
            .is_some_and(|(tree, _)| tree == &plan.payload)
        {
            ("identical", None)
        } else {
            let status = if plan.previous.is_some() {
                "replaced"
            } else {
                "installed"
            };
            let backup = self
                .publish_checked(&session, &p, plan, scanned, peer, &cancel)
                .await?;
            let detail =
                serde_json::json!({"action":"publish","name":name,"status":status,"target":target});
            self.services()?
                .record("skill", &p.session_id, session.project(), &detail)
                .await?;
            (status, backup)
        };
        let (catalog, _) = self
            .resource_catalog(session.project(), session.scope.cwd())
            .await?;
        Ok(SkillsPublishResult {
            path: piarc_fs::display(&target),
            status: status.into(),
            availability: availability(&catalog, &target, &name, scanned).into(),
            backup: backup.as_deref().map(piarc_fs::display),
        })
    }
}
