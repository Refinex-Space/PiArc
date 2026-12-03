//! Owned files are identified before publication. A completed H09 plan is the activation record.
use super::{Distribution, Live, Plan, PreparationInput, ProposalFacts, Status, artifact, invalid};
use crate::network::routes::Choice;
use crate::tool_io::{SessionIo, ToolIo, workspace_capabilities};
use piarc_fs::DirectoryBinding as Dir;
use piarc_protocol::ErrorObject;
use piarc_protocol::preparation::WorkspacePrepareResult;
use piarc_protocol::workspace::{Availability, Capability, GitTopology};
use piarc_web::download::{DownloadError, Downloader, LockedArtifact};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

const SOURCE: &str = "https://nodejs.org";
const MEMBER: &str = if cfg!(windows) { "node.exe" } else { "node" };
type FileId = (u64, u64);
type Step<T> = Result<T, &'static str>;
#[derive(Serialize, Deserialize, Clone)]
struct Files {
    plan: String,
    key: String,
    stage: FileId,
    archive: FileId,
    member: FileId,
    target: Option<FileId>,
}

fn hash(value: serde_json::Value) -> String {
    piarc_checkpoint::to_hex(&piarc_checkpoint::hash_of(value.to_string().as_bytes()))
}

fn observed_proposal(
    checkout: &str,
    program: &piarc_protocol::workspace::ProgramFact,
) -> ProposalFacts {
    ProposalFacts {
        checkout: checkout.to_owned(),
        candidate: false,
        program: program.path.clone().unwrap_or_default(),
        version: program.version.clone().unwrap_or_default(),
        platform: String::new(),
        fingerprint: String::new(),
        wheel: None,
        distribution: None,
        download_choice: None,
        reply: WorkspacePrepareResult {
            status: Status::Unavailable,
            topology: GitTopology::Unknown,
            availability: program.availability,
            program: Some(program.clone()),
            existing_root: None,
            dirty: None,
            id: None,
            reason: None,
        },
    }
}

fn key(checkout: &str) -> Step<String> {
    let (platform, version, asset) = artifact::host().ok_or("archive")?;
    Ok(hash(json!([checkout, platform, version, asset.sha256])))
}

fn root(data: &Path) -> Step<PathBuf> {
    Ok(data.canonicalize().map_err(|_| "disk")?.join("toolchains"))
}
fn verify(root: &Path, files: &Files, content: bool) -> Step<PathBuf> {
    let (_, _, asset) = artifact::host().ok_or("activation")?;
    let location = root.join(&files.key);
    let dir = Dir::existing_directory(&location).map_err(|_| "activation")?;
    if Some(dir.identity()) != files.target {
        return Err("activation");
    }
    let path = location.join(MEMBER);
    let file = dir.open_file(&path).map_err(|_| "activation")?;
    if Dir::file_id(&file).map_err(|_| "activation")? != files.member
        || content && artifact::digest(file)? != asset.member_sha256
    {
        return Err("activation");
    }
    dir.verify().map_err(|_| "activation")?;
    Ok(piarc_git::strip_verbatim(path))
}
fn cleanup(parent: &Path, files: &Files) -> Step<()> {
    let path = parent.join(format!(".stage-{}", files.plan));
    match std::fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err("conflict"),
        Ok(_) => {}
    }
    let stage = Dir::existing_directory(&path).map_err(|_| "conflict")?;
    if stage.identity() != files.stage {
        return Err("conflict");
    }
    stage
        .remove_owned_file("archive", files.archive)
        .map_err(|_| "conflict")?;
    stage
        .remove_owned_file(MEMBER, files.member)
        .map_err(|_| "conflict")?;
    stage.remove_empty().map_err(|_| "conflict")
}

fn release_empty_target(location: &Path, files: &Files) -> Step<()> {
    if let Some(id) = files.target {
        let bound = Dir::existing_directory(&location.join(&files.key)).map_err(|_| "conflict")?;
        // A published executable may already have been observed. Only an empty reservation can be removed.
        if bound.identity() == id
            && std::fs::symlink_metadata(location.join(&files.key).join(MEMBER))
                .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
        {
            bound.remove_empty().map_err(|_| "conflict")?;
        }
    }
    Ok(())
}

fn transfer_reason(e: DownloadError) -> &'static str {
    match e {
        DownloadError::Proxy(_) | DownloadError::ProxyUnreachable(_) => "proxy",
        DownloadError::Tls(_) => "tls",
        DownloadError::TooLarge | DownloadError::Checksum | DownloadError::Truncated => "integrity",
        DownloadError::Cancelled => "cancelled",
        DownloadError::Disk(_) if e.code() == "diskFull" => "diskFull",
        DownloadError::Disk(_) => "disk",
        _ => "download",
    }
}

impl ToolIo {
    async fn saved_node(&self, checkout: &str, id: Option<&str>) -> Step<Option<Files>> {
        let Some(services) = self.policy.as_ref() else {
            return Ok(None);
        };
        let checkout = checkout.to_owned();
        let id = id.map(str::to_owned);
        let row = services
            .storage
            .run(move |s| s.node_files(&checkout, id.as_deref()))
            .await
            .map_err(|_| "disk")?
            .map_err(|_| "disk")?;
        row.map(|s| serde_json::from_str(&s).map_err(|_| "activation"))
            .transpose()
    }

    pub(in crate::tool_io) async fn checkout_node(
        &self,
        checkout: &str,
        content: bool,
    ) -> Step<Option<PathBuf>> {
        let Some(files) = self.saved_node(checkout, None).await? else {
            return Ok(None);
        };
        if key(checkout)? != files.key {
            return Err("activation");
        }
        let parent = root(&self.config.data_dir)?;
        tokio::task::spawn_blocking(move || verify(&parent, &files, content))
            .await
            .map_err(|_| "activation")?
            .map(Some)
    }

    pub(in crate::tool_io) async fn scope_node(
        &self,
        scope: &piarc_fs::Scope,
        cwd: &Path,
        content: bool,
    ) -> Step<Option<PathBuf>> {
        if !cwd.starts_with(scope.root()) {
            return Ok(None);
        }
        let location = cwd.to_owned();
        let checkout = tokio::task::spawn_blocking(move || piarc_git::resolve(&location))
            .await
            .map_err(|_| "activation")?
            .ok();
        let id = workspace_capabilities::checkout_identity(scope, checkout.as_ref())
            .map_err(|_| "activation")?;
        self.checkout_node(&id, content).await
    }

    pub(super) async fn node_proposal(&self, s: &SessionIo) -> Result<ProposalFacts, ErrorObject> {
        let (checkout, fact) = self.preparation_node_facts(s).await?;
        let available = fact.program.availability;
        let mut facts = observed_proposal(&checkout, &fact.program);
        let Some((platform, version, asset)) = artifact::host() else {
            return Ok(facts);
        };
        if available != Availability::Missing
            || !fact.declarations_complete
            || fact.declarations.is_empty()
        {
            return Ok(facts);
        }
        let mut candidate = fact.program;
        candidate.version = Some(version.to_owned());
        candidate.availability = Availability::Available;
        workspace_capabilities::versions::apply_constraints(
            &mut candidate,
            &fact.declarations,
            Capability::Node,
        );
        if candidate.availability != Availability::Available {
            facts.reply.availability = candidate.availability;
            return Ok(facts);
        }
        let target = root(&self.config.data_dir)
            .map_err(invalid)?
            .join(key(&checkout).map_err(invalid)?);
        let choice = self.network_routes().choice().await;
        let (route, binding) = match &choice {
            Choice::Direct => ("direct", String::new()),
            Choice::System(_) => ("system", String::new()),
            Choice::Manual(url) => ("manual", url.clone()),
            Choice::Unavailable(_) => ("unavailable", String::new()),
        };
        let source = self
            .config
            .web
            .toolchain_fixture
            .as_ref()
            .map_or(SOURCE, |(origin, _)| origin);
        let distribution = Distribution {
            source: asset.url.replacen(SOURCE, source, 1),
            archive: if cfg!(windows) { "zip" } else { "tar.gz" }.into(),
            size: asset.size,
            sha256: asset.sha256.clone(),
            destination: piarc_fs::display(&target),
            route: route.into(),
        };
        facts.program = piarc_fs::display(&target.join(MEMBER));
        facts.version = version.into();
        facts.platform = platform.into();
        facts.fingerprint = hash(json!([
            "installNode",
            1,
            checkout,
            platform,
            version,
            asset.member_sha256,
            distribution,
            binding,
            fact.declarations
        ]));
        facts.distribution = Some(distribution);
        facts.download_choice = Some(choice);
        facts.candidate = route != "unavailable"
            && std::fs::symlink_metadata(&target)
                .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound);
        Ok(facts)
    }

    async fn record_node(&self, plan: &Plan, files: &Files) -> Step<()> {
        let text = serde_json::to_string(files).map_err(|_| "disk")?;
        let p = plan.clone();
        self.services()
            .map_err(|_| "disk")?
            .storage
            .run(move |s| s.record_node_files(&p, &text))
            .await
            .map_err(|_| "disk")?
            .map_err(|_| "disk")?
            .then_some(())
            .ok_or("conflict")
    }

    async fn download_node(
        &self,
        p: &Plan,
        live: &Live,
        path: &Path,
        handle: File,
        choice: Choice,
    ) -> Step<()> {
        let (_, _, asset) = artifact::host().ok_or("archive")?;
        let (url, origin, client) = if let Some((origin, ca)) = &self.config.web.toolchain_fixture {
            let parsed = piarc_web::parse_target(origin).map_err(|_| "download")?;
            if parsed.scheme() != "https"
                || !matches!(parsed.host_str(), Some("127.0.0.1" | "localhost"))
                || parsed.origin().ascii_serialization() != *origin
            {
                return Err("download");
            }
            let allow = piarc_web::Allowlist::new(&["127.0.0.1".into(), "localhost".into()])
                .map_err(|_| "download")?;
            (
                asset.url.replacen(SOURCE, origin, 1),
                origin.clone(),
                Downloader::trusting(ca, Arc::new(piarc_web::SystemResolver), allow),
            )
        } else {
            (asset.url.clone(), SOURCE.into(), Downloader::new())
        };
        let client = client.map_err(transfer_reason)?.with_staging_file(handle);
        let origins = [origin];
        let record = LockedArtifact {
            url: &url,
            origins: &origins,
            size: asset.size,
            sha256: &asset.sha256,
        };
        let mut routes = self.network_routes();
        routes.locked_choice = Some(choice);
        let token = CancellationToken::new();
        let transfer = routes.download_toolchain(&client, &record, path, &token, &|_| {});
        tokio::pin!(transfer);
        loop {
            tokio::select! {
                result=&mut transfer =>return result.map_err(transfer_reason),
                ()=live.peer.closed()=>return Err("cancelled"),
                ()=tokio::time::sleep(std::time::Duration::from_millis(200))=>{
                    if !self.current_delivery(p,live){return Err("cancelled");}
                }
            }
        }
    }

    async fn approved_node_route(&self, s: &SessionIo, p: &Plan, live: &Live) -> Step<Choice> {
        let facts = self.node_proposal(s).await.map_err(|_| "conflict")?;
        let input = PreparationInput {
            action: p.action,
            purpose: p.purpose.clone(),
        };
        if !facts.candidate
            || facts.fingerprint != p.fingerprint
            || !self.current_delivery(p, live)
            || live.root.verify().is_err()
            || !self.project_trusted(s).await
            || !self
                .preparation_allowed(s, &input, Path::new(&p.program))
                .await
                .map_err(|_| "conflict")?
            || !self
                .preparation_allowed(&live.origin, &input, Path::new(&p.program))
                .await
                .map_err(|_| "conflict")?
        {
            return Err("cancelled");
        }
        facts.download_choice.ok_or("download")
    }

    pub(super) async fn install_node(
        &self,
        hub: &crate::sessions::Hub,
        s: &SessionIo,
        p: &Plan,
        live: &Live,
    ) -> Step<()> {
        let target_key = key(&p.checkout_id)?;
        let data = self.config.data_dir.canonicalize().map_err(|_| "disk")?;
        let base = Dir::existing_directory(&data).map_err(|_| "conflict")?;
        let parent = base
            .private_child("toolchains", true)
            .map_err(|_| "conflict")?;
        let location = data.join("toolchains");
        let name = format!(".stage-{}", p.id);
        let stage = parent.private_child(&name, false).map_err(|_| "conflict")?;
        let archive = stage.new_private_file("archive").map_err(|_| "disk")?;
        let out = stage.new_private_file(MEMBER).map_err(|_| "disk")?;
        let mut files = Files {
            plan: p.id.clone(),
            key: target_key,
            stage: stage.identity(),
            archive: Dir::file_id(&archive).map_err(|_| "disk")?,
            member: Dir::file_id(&out).map_err(|_| "disk")?,
            target: None,
        };
        let result = async {
            self.record_node(p, &files).await?;
            let approved = self.approved_node_route(s, p, live).await?;
            self.download_node(
                p,
                live,
                &location.join(&name).join("archive"),
                archive.try_clone().map_err(|_| "disk")?,
                approved,
            )
            .await?;
            let (_, _, asset) = artifact::host().ok_or("archive")?;
            tokio::task::spawn_blocking(move || artifact::extract(archive, out, asset))
                .await
                .map_err(|_| "archive")??;
            if let Some(observer) = &self.config.observer {
                observer.before_preparation_publish().await;
            }
            self.approved_node_route(s, p, live).await?;
            let target = parent
                .private_child(&files.key, false)
                .map_err(|_| "conflict")?;
            files.target = Some(target.identity());
            self.record_node(p, &files).await?;
            hub.publish_preparation(s.scope.root(), || {
                if !self.current_delivery(p, live) || live.root.verify().is_err() {
                    return Err(invalid("cancelled"));
                }
                target
                    .publish_member(&stage, MEMBER, files.member)
                    .map_err(|e| e.to_error_object())
            })
            .map_err(|_| "publish")?;
            let installed = files.clone();
            let dir = location.clone();
            tokio::task::spawn_blocking(move || verify(&dir, &installed, true))
                .await
                .map_err(|_| "activation")??;
            if let Some(observer) = &self.config.observer {
                observer.after_preparation_publish().await;
            }
            if !self.current_delivery(p, live) {
                return Err("activation");
            }
            Ok(())
        }
        .await;
        drop(stage);
        cleanup(&location, &files)?;
        if result.is_err() {
            release_empty_target(&location, &files)?;
        }
        result
    }

    pub(super) async fn reconcile_node(&self, p: &mut Plan) -> Result<(), ErrorObject> {
        let Some(files) = self
            .saved_node(&p.checkout_id, Some(&p.id))
            .await
            .map_err(invalid)?
        else {
            return Ok(());
        };
        if files.plan != p.id || files.key != key(&p.checkout_id).map_err(invalid)? {
            return Err(invalid("conflict"));
        }
        let dir = root(&self.config.data_dir).map_err(invalid)?;
        let state = tokio::task::spawn_blocking(move || {
            let observed = verify(&dir, &files, true).is_ok();
            (observed, cleanup(&dir, &files))
        })
        .await
        .map_err(|_| invalid("activation"))?;
        p.observed_installed = Some(state.0);
        p.reason = Some(
            if state.1.is_err() {
                "conflict"
            } else if state.0 {
                "activation"
            } else {
                "cancelled"
            }
            .into(),
        );
        Ok(())
    }
}
