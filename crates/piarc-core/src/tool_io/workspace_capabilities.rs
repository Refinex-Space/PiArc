//! Observations requested by a running task. Command execution remains in exec/run.
mod declarations;
mod installed;

/// The `java` programs of the JDKs installed in the system locations (Program Files on
/// Windows, `/Library/Java/JavaVirtualMachines` on macOS): code intelligence picks a runtime
/// for jdtls among them (ADR-0148).
pub(crate) fn installed_jdk_programs() -> Vec<PathBuf> {
    installed::jdk_programs()
}
mod manager;
pub(super) mod versions;

use std::ffi::{OsStr, OsString};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use piarc_git::{Checkout, CheckoutKind, ExecOptions, Git, Reader};
use piarc_host::Peer;
use piarc_protocol::workspace::{
    Availability, Capability, CapabilityFact, GitFact, GitTopology, ProbeLimit, ProgramFact,
    ProgramSource, ToolchainFact, WorkspaceCapabilitiesParams, WorkspaceCapabilitiesResult,
};
use piarc_protocol::{ErrorKind, ErrorObject};
use serde_json::Value;

use super::{SessionIo, ToolIo, exec::launch_dir, to_value};
use crate::storage::now_ms;
use piarc_fs::Scope;

const PROBE_TTL: Duration = Duration::from_secs(30);
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
type Env = [(OsString, OsString)];

#[derive(Default)]
pub(super) struct Versions {
    git: Option<Version>,
    node: Option<Version>,
}

struct Version {
    cwd: PathBuf,
    checkout_id: String,
    identity: String,
    since: Instant,
    value: ProgramFact,
}

struct Candidate {
    path: PathBuf,
    source: ProgramSource,
    declared_version: Option<String>,
}

struct Observation<'a> {
    session: &'a SessionIo,
    cwd: PathBuf,
    checkout: Option<Checkout>,
    checkout_id: String,
    env: Vec<(OsString, OsString)>,
}

impl ToolIo {
    pub(super) async fn workspace_capabilities(
        &self,
        params: WorkspaceCapabilitiesParams,
        peer: &Peer,
    ) -> Result<Value, ErrorObject> {
        let session = self.session(&params.session_id)?;
        let input = &params.input;
        if input.purpose.trim().is_empty()
            || input.purpose.chars().count() > 160
            || input.purpose.chars().any(char::is_control)
            || input
                .cwd
                .as_ref()
                .is_some_and(|p| p.is_empty() || p.chars().count() > 512)
        {
            return Err(ErrorObject::new(
                ErrorKind::InvalidParams,
                "Invalid capability query.",
                false,
            ));
        }
        if self.policy.is_some() {
            let Value::Object(approved) = to_value(input)? else {
                return Err(ErrorObject::new(
                    ErrorKind::InvalidParams,
                    "Invalid capability query.",
                    false,
                ));
            };
            self.claim_native_tool(
                "WorkspaceCapabilities",
                &params.session_id,
                &params.tool_call_id,
                &approved,
                peer,
            )?;
        }
        let context = Observation::new(self, &session, input.cwd.as_deref()).await?;
        let fact = match input.capability {
            Capability::PackageManager => {
                CapabilityFact::PackageManager(context.package_manager(self).await?)
            }
            Capability::Git => CapabilityFact::Git(context.git(self).await),
            Capability::Node => {
                CapabilityFact::Node(context.toolchain(self, Capability::Node).await?)
            }
            Capability::Java => {
                CapabilityFact::Java(context.toolchain(self, Capability::Java).await?)
            }
        };
        to_value(&WorkspaceCapabilitiesResult {
            query: params.input,
            cwd: piarc_fs::display(&context.cwd),
            scope_root: piarc_fs::display(session.scope.root()),
            checkout_id: context.checkout_id,
            observed_at_ms: now_ms(),
            fact,
        })
    }
}

impl ToolIo {
    async fn project_declarations(
        &self,
        s: &SessionIo,
        cwd: &Path,
        kind: Capability,
    ) -> Result<declarations::Project, ErrorObject> {
        let read_deny = self.read_deny(s).await?;
        let trusted = matches!(kind, Capability::Java | Capability::PackageManager)
            && self.project_trusted(s).await;
        let start = cwd.to_owned();
        let scope = s.scope.project_root();
        tokio::task::spawn_blocking(move || {
            declarations::inspect(&scope, &start, kind, read_deny.as_ref(), trusted)
        })
        .await
        .map_err(|_| {
            ErrorObject::new(
                ErrorKind::InternalError,
                "Could not inspect project declarations.",
                true,
            )
        })
    }
    pub(super) async fn private_node_compatible(
        &self,
        s: &SessionIo,
        cwd: &Path,
        version: &str,
    ) -> Result<bool, ErrorObject> {
        let project = self.project_declarations(s, cwd, Capability::Node).await?;
        let mut fact = ProgramFact {
            availability: Availability::Available,
            version: Some(version.to_owned()),
            source: None,
            path: None,
            checked_at_ms: None,
            declared_version: None,
            declared_compatibility: None,
            limit: None,
        };
        versions::apply_constraints(&mut fact, &project.declarations, Capability::Node);
        Ok(project.complete
            && !project.declarations.is_empty()
            && fact.availability == Availability::Available)
    }
    pub(super) async fn preparation_node_facts(
        &self,
        s: &SessionIo,
    ) -> Result<(String, ToolchainFact), ErrorObject> {
        let context = Observation::new(self, s, Some(&piarc_fs::display(s.scope.root()))).await?;
        let fact = context.toolchain(self, Capability::Node).await?;
        Ok((context.checkout_id, fact))
    }

    pub(super) async fn preparation_facts(
        &self,
        s: &SessionIo,
    ) -> Result<(String, GitFact), ErrorObject> {
        let context = Observation::new(self, s, Some(&piarc_fs::display(s.scope.root()))).await?;
        let mut git = context.git(self).await;
        if let Some(installed) = git.installed.take() {
            git = git_fact(
                context.checkout.as_ref(),
                installed,
                &context.env,
                s.scope.root(),
                &context.cwd,
            )
            .await;
        }
        Ok((context.checkout_id, git))
    }
}

impl<'a> Observation<'a> {
    async fn new(
        io: &ToolIo,
        session: &'a SessionIo,
        requested: Option<&str>,
    ) -> Result<Self, ErrorObject> {
        let cwd = launch_dir(session, requested)?.dir;
        let root = session.scope.root();
        if !cwd.starts_with(root) {
            return Err(ErrorObject::new(
                ErrorKind::PermissionDenied,
                "Capability queries must stay in the session's file root.",
                false,
            ));
        }
        let scan = cwd.clone();
        let checkout = tokio::task::spawn_blocking(move || piarc_git::resolve(&scan))
            .await
            .map_err(|_| {
                ErrorObject::new(
                    ErrorKind::InternalError,
                    "Could not inspect checkout metadata.",
                    true,
                )
            })?
            .ok();
        let checkout_id = checkout_identity(&session.scope, checkout.as_ref())?;
        Ok(Self {
            session,
            cwd,
            checkout,
            checkout_id,
            env: io.command_environment().await,
        })
    }

    fn roots(&self) -> [&Path; 2] {
        let root = self.session.scope.root();
        let checkout = self
            .checkout
            .as_ref()
            .filter(|r| r.kind != CheckoutKind::NotGit);
        [root, checkout.map_or(root, |c| c.root.as_path())]
    }

    async fn git(&self, io: &ToolIo) -> GitFact {
        let neutral = &io.config.data_dir;
        let candidate = path_candidate(&self.env, "git", &self.roots());
        let mut cache = self.session.capability_versions.lock().await;
        let program =
            observe_version(&mut cache.git, self, neutral, candidate, Capability::Git).await;
        drop(cache);
        let mut installed = None;
        if program.availability != Availability::Available {
            for path in installed::git_paths(io.config.git_discovery_paths.as_deref()) {
                let candidate = inspect_candidate(path, ProgramSource::InstalledGit, &self.roots());
                if candidate.is_ok() {
                    let alternate =
                        observe_version(&mut None, self, neutral, candidate, Capability::Git).await;
                    if alternate.availability == Availability::Available {
                        installed = Some(alternate);
                        break;
                    }
                }
            }
        }
        let mut fact = git_fact(
            self.checkout.as_ref(),
            program,
            &self.env,
            self.session.scope.root(),
            &self.cwd,
        )
        .await;
        fact.installed = installed;
        fact
    }

    async fn node_candidate(&self, io: &ToolIo, found: Lookup) -> Lookup {
        match io.checkout_node(&self.checkout_id, true).await {
            Ok(Some(path)) => Ok(Candidate {
                path,
                source: ProgramSource::CheckoutInstallation,
                declared_version: None,
            }),
            Err(_) => Err((
                Availability::Unknown,
                Some(ProbeLimit::UnverifiedProgram),
                None,
            )),
            Ok(None) => match found {
                Ok(found) if !io.is_verification_node(&found.path).await => Err((
                    Availability::Unknown,
                    Some(ProbeLimit::UnverifiedProgram),
                    Some(found),
                )),
                other => other,
            },
        }
    }

    fn java_selection(
        &self,
        found: Lookup,
        project: &declarations::Project,
    ) -> (ProgramFact, Option<ProgramFact>) {
        let declared = |candidate| {
            let (_, mut fact) = lookup_fact(candidate);
            if project.complete {
                versions::compare_declaration(&mut fact, &project.declarations, Capability::Java);
            }
            fact
        };
        let original = declared(java_candidate(&self.env, &self.roots(), found));
        if original.declared_compatibility != Some(Availability::Available)
            && project.complete
            && project
                .wrappers
                .iter()
                .any(|w| w.project_trusted && w.runnable_entry)
        {
            for path in installed::jdk_programs() {
                let Ok(candidate) =
                    inspect_candidate(path, ProgramSource::InstalledJdk, &self.roots())
                else {
                    continue;
                };
                if !installed::system_jdk(&candidate.path) {
                    continue;
                }
                let alternate = declared(java_candidate(&[], &self.roots(), Ok(candidate)));
                if alternate.declared_compatibility == Some(Availability::Available) {
                    return (alternate, Some(original));
                }
            }
        }
        (original, None)
    }

    async fn toolchain(&self, io: &ToolIo, kind: Capability) -> Result<ToolchainFact, ErrorObject> {
        let project = io
            .project_declarations(self.session, &self.cwd, kind)
            .await?;
        let found = path_candidate(
            &self.env,
            if kind == Capability::Node {
                "node"
            } else {
                "java"
            },
            &self.roots(),
        );
        let (mut program, original_program) = if kind == Capability::Java {
            self.java_selection(found, &project)
        } else {
            let candidate = self.node_candidate(io, found).await;
            let mut cache = self.session.capability_versions.lock().await;
            let mut program =
                observe_version(&mut cache.node, self, &io.config.data_dir, candidate, kind).await;
            versions::apply_constraints(&mut program, &project.declarations, kind);
            (program, None)
        };
        if !project.complete && program.availability == Availability::Available {
            program.availability = Availability::Unknown;
            program.limit = Some(ProbeLimit::UnreadableDeclaration);
        }
        Ok(ToolchainFact {
            program,
            declarations: project.declarations,
            declarations_complete: project.complete,
            wrappers: project.wrappers,
            original_program,
        })
    }
}

pub(super) fn checkout_identity(
    scope: &Scope,
    checkout: Option<&Checkout>,
) -> Result<String, ErrorObject> {
    let bound_id =
        |p: &Path| piarc_fs::DirectoryBinding::existing_directory(p).map(|b| b.identity());
    let root = scope.root();
    if bound_id(root).ok() != Some(scope.root_identity()) {
        return Err(ErrorObject::new(
            ErrorKind::PermissionDenied,
            "The session file root has changed.",
            false,
        ));
    }
    let checkout = checkout.filter(|r| r.kind != CheckoutKind::NotGit);
    let metadata = checkout
        .and_then(|c| c.git_dir.as_ref())
        .map(|dir| (dir, bound_id(dir).ok()));
    let owner = checkout.map(|c| (&c.root, c.kind, bound_id(&c.root).ok()));
    let identity = format!(
        "{root:?}/{:?}/{owner:?}/{metadata:?}",
        scope.root_identity()
    );
    Ok(piarc_checkpoint::to_hex(&piarc_checkpoint::hash_of(
        identity.as_bytes(),
    )))
}

type Lookup = Result<Candidate, (Availability, Option<ProbeLimit>, Option<Candidate>)>;

pub(super) fn env_value<'a>(env: &'a Env, key: &str) -> Option<&'a OsStr> {
    env.iter()
        .find(|(k, _)| {
            if cfg!(windows) {
                k.eq_ignore_ascii_case(key)
            } else {
                k == key
            }
        })
        .map(|(_, v)| v.as_os_str())
}

fn path_candidate(env: &Env, name: &str, roots: &[&Path]) -> Lookup {
    let Some(path) = env_value(env, "PATH") else {
        return Err((
            Availability::Unknown,
            Some(ProbeLimit::CustomResolution),
            None,
        ));
    };
    let file = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_owned()
    };
    for dir in std::env::split_paths(path) {
        if !dir.is_absolute()
            || dir
                .components()
                .any(|c| c == std::path::Component::ParentDir)
        {
            return Err((
                Availability::Unknown,
                Some(ProbeLimit::CustomResolution),
                None,
            ));
        }
        let path = dir.join(&file);
        if cfg!(windows)
            && ["cmd", "bat", "ps1", "com"]
                .iter()
                .any(|ext| path.with_extension(ext).is_file())
        {
            return Err((
                Availability::Unknown,
                Some(ProbeLimit::UnverifiedProgram),
                None,
            ));
        }
        match fs::symlink_metadata(&path) {
            Ok(_) => return inspect_candidate(path, ProgramSource::CommandPath, roots),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => {
                return Err((
                    Availability::Unknown,
                    Some(ProbeLimit::UnverifiedProgram),
                    None,
                ));
            }
        }
    }
    Err((Availability::Missing, None, None))
}

fn inspect_candidate(path: PathBuf, source: ProgramSource, roots: &[&Path]) -> Lookup {
    let trusted_location = !roots.iter().any(|root| path.starts_with(root));
    let is_git = path
        .file_stem()
        .is_some_and(|name| name.eq_ignore_ascii_case("git"));
    let Ok(physical) = piarc_git::canonical(&path) else {
        return Err((
            Availability::Unknown,
            Some(ProbeLimit::UnverifiedProgram),
            None,
        ));
    };
    let candidate = Candidate {
        path: physical,
        source,
        declared_version: None,
    };
    if !trusted_location || roots.iter().any(|root| candidate.path.starts_with(root)) {
        return Err((
            Availability::Unknown,
            Some(ProbeLimit::UnverifiedProgram),
            None,
        ));
    }
    if cfg!(target_os = "macos") && candidate.path == Path::new("/usr/bin/git") {
        for prefix in [
            "/Library/Developer/CommandLineTools",
            "/Applications/Xcode.app/Contents/Developer",
        ] {
            let installed = Path::new(prefix).join("usr/bin/git");
            if trusted_git(&installed) && executable_image(&installed) {
                return Ok(Candidate {
                    path: installed,
                    source: ProgramSource::DeveloperTools,
                    declared_version: None,
                });
            }
        }
        return Err((
            Availability::Unknown,
            Some(ProbeLimit::UnverifiedProgram),
            Some(candidate),
        ));
    }
    if cfg!(target_os = "macos") && candidate.path == Path::new("/usr/bin/java")
        || !executable_image(&candidate.path)
        || is_git && !trusted_git(&candidate.path)
    {
        return Err((
            Availability::Unknown,
            Some(ProbeLimit::UnverifiedProgram),
            Some(candidate),
        ));
    }
    Ok(candidate)
}

fn trusted_git(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        path.ancestors()
            .all(|part| fs::metadata(part).is_ok_and(|m| m.uid() == 0 && m.mode() & 0o022 == 0))
    }
    #[cfg(windows)]
    {
        installed::program_files().any(|dir| path.starts_with(dir.join("Git")))
    }
}

/// A script, cmd launcher, alias or other workspace-controlled file is never a probe program.
fn executable_image(path: &Path) -> bool {
    if !fs::metadata(path).is_ok_and(|m| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            m.is_file() && m.permissions().mode() & 0o111 != 0
        }
        #[cfg(not(unix))]
        m.is_file()
    }) {
        return false;
    }
    let Ok(mut f) = File::open(path) else {
        return false;
    };
    let mut header = [0; 4];
    if f.read_exact(&mut header).is_err() {
        return false;
    }
    if cfg!(windows) {
        return header.starts_with(b"MZ");
    }
    matches!(
        header,
        [0x7f, b'E', b'L', b'F']
            | [0xcf, 0xfa, 0xed, 0xfe]
            | [0xce, 0xfa, 0xed, 0xfe]
            | [0xfe, 0xed, 0xfa, 0xcf]
            | [0xfe, 0xed, 0xfa, 0xce]
            | [0xca, 0xfe, 0xba, 0xbe]
            | [0xca, 0xfe, 0xba, 0xbf]
    )
}

fn java_candidate(env: &Env, roots: &[&Path], path: Lookup) -> Lookup {
    let java_home = env_value(env, "JAVA_HOME").filter(|home| !home.is_empty());
    let mut found = if let Some(home) = java_home {
        let home = Path::new(home);
        if !home.is_absolute() {
            return Err((
                Availability::Unknown,
                Some(ProbeLimit::CustomResolution),
                None,
            ));
        }
        inspect_candidate(
            home.join("bin")
                .join(if cfg!(windows) { "java.exe" } else { "java" }),
            ProgramSource::JavaHome,
            roots,
        )
    } else {
        path
    }?;
    found.declared_version = found.path.parent().and_then(Path::parent).and_then(|home| {
        let scope = piarc_fs::Scope::new(home, home).ok()?;
        let path = scope.check("release", piarc_fs::Access::Read).ok()?;
        // Scope returns the canonical directory spelling, including Windows verbatim prefixes.
        if !path.starts_with(scope.root()) || roots.iter().any(|root| path.starts_with(root)) {
            return None;
        }
        let stat = piarc_fs::stat(&scope, "release", false).ok()?;
        if stat.kind != piarc_protocol::fs::FileKind::File || stat.size > 8192 {
            return None;
        }
        let actual =
            piarc_fs::read_text(&scope, &Default::default(), "release", 0, Some(8192)).ok()?;
        if !actual.eof || actual.size > 8192 || actual.encoding.is_some() {
            return None;
        }
        let contents = actual.text?;
        let line = contents
            .lines()
            .find_map(|l| l.strip_prefix("JAVA_VERSION=\""))?;
        versions::reported_java(line.strip_suffix('"')?)
    });
    Err((
        Availability::Unknown,
        Some(ProbeLimit::UnverifiedProgram),
        Some(found),
    ))
}

pub(super) fn identity(path: &Path) -> Option<String> {
    let m = fs::metadata(path).ok()?;
    #[cfg(unix)]
    let file_id = {
        use std::os::unix::fs::MetadataExt as _;
        (m.dev(), m.ino(), m.ctime(), m.ctime_nsec())
    };
    #[cfg(not(unix))]
    let file_id = m.created().ok()?;
    Some(format!(
        "{path:?}/{file_id:?}/{}/{:?}",
        m.len(),
        m.modified().ok()?
    ))
}

pub(super) fn git_env(env: &Env) -> Vec<(OsString, OsString)> {
    let mut filtered = piarc_git::env::readonly_env(env, &[]);
    filtered
        .retain(|(k, _)| !k.eq_ignore_ascii_case("HOME") && !k.eq_ignore_ascii_case("USERPROFILE"));
    filtered.extend([
        ("GIT_CONFIG_NOSYSTEM".into(), "1".into()),
        (
            "GIT_CONFIG_GLOBAL".into(),
            piarc_git::repo::null_device().into(),
        ),
    ]);
    filtered
}

fn short_options() -> ExecOptions {
    ExecOptions {
        timeout: Some(PROBE_TIMEOUT),
        stdout_limit: Some(4096),
        ..Default::default()
    }
}

fn lookup_fact(candidate: Lookup) -> (Option<Candidate>, ProgramFact) {
    let (candidate, availability, limit) = match candidate {
        Ok(candidate) => (Some(candidate), Availability::Unknown, None),
        Err((availability, limit, candidate)) => (candidate, availability, limit),
    };
    let fact = ProgramFact {
        availability,
        declared_compatibility: None,
        limit,
        version: None,
        checked_at_ms: None,
        declared_version: candidate.as_ref().and_then(|c| c.declared_version.clone()),
        source: candidate.as_ref().map(|c| c.source),
        path: candidate.as_ref().map(|c| piarc_fs::display(&c.path)),
    };
    (candidate, fact)
}

async fn observe_version(
    cache: &mut Option<Version>,
    context: &Observation<'_>,
    neutral: &Path,
    candidate: Lookup,
    kind: Capability,
) -> ProgramFact {
    let (candidate, mut fact) = lookup_fact(candidate);
    let Some(candidate) = candidate.filter(|_| fact.limit.is_none()) else {
        *cache = None;
        return fact;
    };
    let stamp = identity(&candidate.path);
    if let Some(cached) = cache.as_ref().filter(|v| {
        v.cwd == context.cwd
            && v.checkout_id == context.checkout_id
            && Some(&v.identity) == stamp.as_ref()
            && v.value.source == Some(candidate.source)
            && v.since.elapsed() < PROBE_TTL
    }) {
        return cached.value.clone();
    }
    // Absolute, verified binary, outside the checkout and with startup options removed.
    let minimal = context
        .env
        .iter()
        .filter(|(k, _)| {
            ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"]
                .iter()
                .any(|wanted| k.eq_ignore_ascii_case(wanted))
        })
        .cloned()
        .collect();
    let runner = Git::other(
        Arc::new(piarc_exec::ProcessTreeSpawner),
        candidate.path.clone(),
        minimal,
    );
    let result = runner.exec(neutral, &["--version"], short_options()).await;
    fact.checked_at_ms = Some(now_ms());
    match result {
        Ok(out) if out.success() && !out.truncated => {
            if let Some(version) = versions::parse_output(kind, &out.stdout, &out.stderr) {
                fact.version = Some(version);
                fact.availability = Availability::Available;
                *cache = stamp
                    .filter(|before| identity(&candidate.path).as_ref() == Some(before))
                    .map(|identity| Version {
                        cwd: context.cwd.clone(),
                        checkout_id: context.checkout_id.clone(),
                        identity,
                        since: Instant::now(),
                        value: fact.clone(),
                    });
                if cache.is_none() {
                    fact.availability = Availability::Unknown;
                    fact.limit = Some(ProbeLimit::UnverifiedProgram);
                }
                return fact;
            }
            fact.limit = Some(ProbeLimit::InvalidVersion);
        }
        _ => fact.limit = Some(ProbeLimit::LaunchFailed),
    }
    *cache = None;
    fact
}

async fn git_fact(
    checkout: Option<&Checkout>,
    program: ProgramFact,
    env: &Env,
    root: &Path,
    cwd: &Path,
) -> GitFact {
    let topology = match checkout.map(|c| c.kind) {
        None => GitTopology::MetadataUnreadable,
        Some(CheckoutKind::Repository) => GitTopology::Repository,
        Some(CheckoutKind::LinkedWorktree) => GitTopology::LinkedWorktree,
        Some(CheckoutKind::Independent) => GitTopology::Independent,
        Some(CheckoutKind::NotGit) if has_bare_markers(cwd) => GitTopology::Unknown,
        Some(CheckoutKind::NotGit) => GitTopology::NonRepository,
    };
    let mut fact = GitFact {
        installed: None,
        topology,
        program,
        initialization_candidate: false,
        root: checkout
            .filter(|c| c.kind != CheckoutKind::NotGit)
            .map(|c| piarc_fs::display(&c.root)),
        common_dir: None,
        branch: None,
        unborn: None,
        dirty: None,
    };
    let Some(path) = fact
        .program
        .path
        .as_ref()
        .filter(|_| fact.program.availability == Availability::Available)
    else {
        return fact;
    };
    let runner = Git::new(
        Arc::new(piarc_exec::ProcessTreeSpawner),
        PathBuf::from(path),
        git_env(env),
    );
    let Some(checkout) = checkout else {
        return fact;
    };
    if checkout.kind == CheckoutKind::NotGit {
        fact.topology = git_without_checkout(&runner, cwd, &mut fact.common_dir).await;
        fact.initialization_candidate = fact.topology == GitTopology::NonRepository;
        return fact;
    }
    let Ok(Some(reader)) = Reader::open_matching(runner, cwd, &checkout.root, PROBE_TIMEOUT).await
    else {
        fact.topology = GitTopology::MetadataUnreadable;
        return fact;
    };
    fact.common_dir = Some(piarc_fs::display(&reader.repo.common_dir));
    if checkout.kind == CheckoutKind::Independent {
        match reader
            .run(
                &["rev-parse", "--show-superproject-working-tree"],
                short_options(),
            )
            .await
        {
            Ok(out) if out.success() && !out.truncated => {
                fact.topology = if out.stdout.is_empty() {
                    GitTopology::SeparateGitDir
                } else {
                    GitTopology::Submodule
                };
            }
            _ => {}
        }
    }
    record_status(&reader, root, &mut fact).await;
    fact
}

async fn git_without_checkout(
    runner: &Git,
    cwd: &Path,
    common: &mut Option<String>,
) -> GitTopology {
    let args = ["rev-parse", "--is-bare-repository", "--absolute-git-dir"];
    let Ok(out) = runner.exec(cwd, &args, short_options()).await else {
        return GitTopology::Unknown;
    };
    if !out.success() && out.stderr.starts_with("fatal: not a git repository") {
        return GitTopology::NonRepository;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut lines = text.lines();
    if out.success() && !out.truncated && lines.next() == Some("true") {
        *common = lines
            .next()
            .and_then(|p| piarc_git::canonical(Path::new(p)).ok())
            .map(|p| piarc_fs::display(&p));
        return GitTopology::Bare;
    }
    GitTopology::Unknown
}

async fn record_status(reader: &Reader, root: &Path, fact: &mut GitFact) {
    let status_scope = if root.starts_with(&reader.repo.root) {
        root
    } else {
        &reader.repo.root
    };
    let pathspec = status_scope
        .strip_prefix(&reader.repo.root)
        .unwrap_or(Path::new(""));
    let pathspec: OsString = match pathspec.as_os_str() {
        value if value.is_empty() => ".".into(),
        value if cfg!(windows) => value.to_string_lossy().replace('\\', "/").into(),
        value => value.to_owned(),
    };
    let args: Vec<OsString> = [
        "--literal-pathspecs",
        "-c",
        "core.untrackedCache=false",
        "status",
        "--porcelain=v1",
        "--branch",
        "--no-ahead-behind",
        "--ignore-submodules=all",
        "--",
    ]
    .into_iter()
    .map(OsString::from)
    .chain([pathspec])
    .collect();
    if let Ok(out) = reader.run(&args, short_options()).await
        && out.success()
        && let Some((branch, dirty)) = String::from_utf8_lossy(&out.stdout).split_once('\n')
        && let Some(status) = branch.strip_prefix("## ")
    {
        let unborn = status
            .strip_prefix("No commits yet on ")
            .or_else(|| status.strip_prefix("Initial commit on "));
        let name = unborn
            .map_or_else(|| status.split("...").next().unwrap_or(status), |name| name)
            .trim_end_matches('\r');
        fact.unborn = Some(unborn.is_some());
        if name != "HEAD (no branch)" && name.len() <= 255 && !name.chars().any(char::is_control) {
            fact.branch = Some(name.to_owned());
        }
        fact.dirty = Some(!dirty.is_empty() || out.truncated);
    }
}

fn has_bare_markers(cwd: &Path) -> bool {
    cwd.ancestors().any(|p| {
        ["HEAD", "objects", "refs"]
            .iter()
            .any(|name| match fs::symlink_metadata(p.join(name)) {
                Ok(_) => true,
                Err(error) => error.kind() != std::io::ErrorKind::NotFound,
            })
    })
}

pub(super) fn panel_git(
    path_program: Option<PathBuf>,
    fallback: Option<&[PathBuf]>,
    workspace: &Path,
) -> Option<PathBuf> {
    if let Some(program) = path_program {
        if cfg!(target_os = "macos")
            && piarc_git::canonical(&program).is_ok_and(|p| p == Path::new("/usr/bin/git"))
        {
            return inspect_candidate(program, ProgramSource::CommandPath, &[workspace])
                .ok()
                .map(|c| c.path);
        }
        return Some(program);
    }
    installed::git_paths(fallback).into_iter().find_map(|p| {
        inspect_candidate(p, ProgramSource::InstalledGit, &[workspace])
            .ok()
            .map(|c| c.path)
    })
}

pub(super) fn opening_git(env: &Env, roots: &[&Path]) -> Option<PathBuf> {
    path_candidate(env, "git", roots)
        .ok()
        .map(|candidate| candidate.path)
}
