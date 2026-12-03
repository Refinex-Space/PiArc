//! A small offline subset of the wheel specification. Discovery never starts the interpreter.
mod archive;
use super::{Live, Plan, ProposalFacts, Status, invalid};
use crate::tool_io::{SessionIo, ToolIo, policy::ReadDeny, workspace_capabilities};
use piarc_fs::DirectoryBinding as Dir;
use piarc_protocol::ErrorObject;
use piarc_protocol::preparation::{Wheel, WorkspacePrepareResult};
use piarc_protocol::workspace::{Availability, GitTopology};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

type Step<T> = Result<T, &'static str>;
const MAX_WHEEL: u64 = 4 * 1024 * 1024;

struct Package {
    wheel: Wheel,
    version: String,
    site: PathBuf,
    target: Dir,
    fingerprint: String,
    members: BTreeMap<String, Vec<u8>>,
}

fn hex(bytes: &[u8]) -> String {
    piarc_checkpoint::to_hex(&Sha256::digest(bytes).into())
}

fn bounded(root: &Dir, path: &Path, limit: u64, rules: Option<&ReadDeny>) -> Step<Vec<u8>> {
    if rules.is_some_and(|r| r.restricted_evidence(path)) {
        return Err("restrictedSource");
    }
    let mut bytes = Vec::new();
    root.open_file(path)
        .map_err(|_| "missingSource")?
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "unreadableSource")?;
    if bytes.len() as u64 > limit {
        return Err("unsupportedWheel");
    }
    Ok(bytes)
}

fn lock_entry(lock: &str) -> Step<(&str, &str, &str)> {
    let mut parts = lock.split_ascii_whitespace();
    let (name, version) = parts
        .next()
        .and_then(|s| s.split_once("=="))
        .ok_or("invalidLock")?;
    let hash = parts
        .next()
        .and_then(|s| s.strip_prefix("--hash=sha256:"))
        .ok_or("invalidLock")?;
    if parts.next().is_some()
        || !name.starts_with(|c: char| c.is_ascii_lowercase())
        || name.len() > 64
        || !name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        || matches!(
            name,
            "site" | "sitecustomize" | "usercustomize" | "encodings" | "pip"
        )
        || version.len() > 32
        || !version
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
        || hash.len() != 64
        || !hash
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err("invalidLock");
    }
    Ok((name, version, hash))
}

fn site_directory(venv: &Path, cfg: &str) -> Step<PathBuf> {
    let field = |key: &str| {
        let mut values = cfg
            .lines()
            .filter_map(|l| l.split_once('='))
            .filter(|(k, _)| k.trim() == key);
        let (_, value) = values.next()?;
        values.next().is_none().then_some(value.trim())
    };
    if field("include-system-site-packages") != Some("false") {
        return Err("unverifiedVenv");
    }
    let mut version = field("version")
        .or_else(|| field("version_info"))
        .ok_or("unverifiedVenv")?
        .split('.');
    if version.next() != Some("3") {
        return Err("unverifiedVenv");
    }
    let minor = version
        .next()
        .and_then(|p| p.parse::<u8>().ok())
        .ok_or("unverifiedVenv")?;
    Ok(if cfg!(windows) {
        venv.join("Lib/site-packages")
    } else {
        venv.join("lib")
            .join(format!("python3.{minor}"))
            .join("site-packages")
    })
}

fn inspect(root: &Path, checkout: &str, rules: Option<&ReadDeny>) -> Step<Package> {
    let dir = Dir::existing_directory(root).map_err(|_| "unverifiedVenv")?;
    let lock = bounded(&dir, &root.join("requirements.lock"), 4096, rules)?;
    let (name, version, sha256) =
        lock_entry(std::str::from_utf8(&lock).map_err(|_| "invalidLock")?)?;
    let venv = root.join(".venv");
    let cfg = bounded(&dir, &venv.join("pyvenv.cfg"), 16_384, rules)?;
    let site = site_directory(
        &venv,
        std::str::from_utf8(&cfg).map_err(|_| "unverifiedVenv")?,
    )?;
    let target = Dir::existing_directory(&site).map_err(|_| "unverifiedVenv")?;
    let interpreter = venv.join(if cfg!(windows) {
        "Scripts/python.exe"
    } else {
        "bin/python"
    });
    let physical = interpreter.canonicalize().map_err(|_| "unverifiedVenv")?;
    if rules.is_some_and(|r| {
        [&site, &interpreter, &physical]
            .iter()
            .any(|p| r.restricted_evidence(p))
    }) {
        return Err("restrictedSource");
    }
    let binary = workspace_capabilities::identity(&physical).ok_or("unverifiedVenv")?;
    let source = root
        .join("wheelhouse")
        .join(format!("{name}-{version}-py3-none-any.whl"));
    let bytes = bounded(&dir, &source, MAX_WHEEL, rules)?;
    if hex(&bytes) != sha256 {
        return Err("integrity");
    }
    let members = archive::unpack(&bytes, name, version)?;
    let wheel = Wheel {
        name: name.into(),
        source: piarc_fs::display(&source),
        sha256: sha256.into(),
        interpreter: piarc_fs::display(&interpreter),
    };
    let fingerprint = hex(json!([
        "installWheel",
        1,
        checkout,
        target.identity(),
        site,
        binary,
        wheel,
        version,
        hex(&cfg),
        hex(&lock)
    ])
    .to_string()
    .as_bytes());
    let prefix = format!("{name}-");
    for (index, entry) in std::fs::read_dir(&site)
        .map_err(|_| "unverifiedVenv")?
        .enumerate()
    {
        let entry = entry.map_err(|_| "unverifiedVenv")?;
        let filename = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if index >= 4096 {
            return Err("unverifiedVenv");
        }
        if filename == name
            || filename == format!("{name}.py")
            || (filename.starts_with(&prefix)
                && (filename.ends_with(".dist-info") || filename.ends_with(".egg-info")))
        {
            return Err("existingPackage");
        }
    }
    Ok(Package {
        wheel,
        version: version.into(),
        site,
        target,
        fingerprint,
        members,
    })
}

impl Package {
    fn destinations(&self) -> Vec<PathBuf> {
        let mut paths = vec![self.site.clone()];
        for member in self.members.keys() {
            let path = self.site.join(member);
            if let Some(parent) = path.parent() {
                paths.push(parent.to_owned());
            }
            paths.push(path);
        }
        paths
    }

    // A partial write requires reconciliation. No existing directory or file is replaced.
    fn publish(&self) -> Step<()> {
        let write = |dir: &Dir, name: &str, bytes: &[u8]| -> Step<()> {
            let mut file = dir
                .new_private_file(name)
                .map_err(|_| "partialPublication")?;
            file.write_all(bytes)
                .and_then(|()| file.sync_all())
                .map_err(|_| "partialPublication")
        };
        let mut groups = BTreeMap::new();
        for (path, data) in &self.members {
            if let Some((group, _)) = path.split_once('/') {
                if !groups.contains_key(group) {
                    groups.insert(
                        group,
                        self.target
                            .private_child(group, false)
                            .map_err(|_| "partialPublication")?,
                    );
                }
            } else {
                write(&self.target, path, data)?;
            }
        }
        for (path, data) in &self.members {
            if let Some((group, name)) = path.split_once('/') {
                write(&groups[group], name, data)?;
            }
        }
        for (member, expected) in &self.members {
            let actual = bounded(&self.target, &self.site.join(member), MAX_WHEEL, None)
                .map_err(|_| "partialPublication")?;
            if &actual != expected {
                return Err("partialPublication");
            }
        }
        self.target.verify().map_err(|_| "partialPublication")
    }
}

impl ToolIo {
    async fn wheel_inputs(&self, s: &SessionIo) -> Result<(String, Step<Package>), ErrorObject> {
        let scope = s.scope.project_root();
        let rules = self.read_deny(s).await?;
        tokio::task::spawn_blocking(move || {
            let checkout = piarc_git::resolve(scope.root()).ok();
            let identity = workspace_capabilities::checkout_identity(&scope, checkout.as_ref())?;
            let package = inspect(scope.root(), &identity, rules.as_ref());
            Ok((identity, package))
        })
        .await
        .map_err(|_| invalid("Could not inspect the project wheel."))?
    }

    pub(super) async fn wheel_proposal(&self, s: &SessionIo) -> Result<ProposalFacts, ErrorObject> {
        let (checkout, observed) = self.wheel_inputs(s).await?;
        let mut facts = ProposalFacts {
            checkout,
            candidate: false,
            program: String::new(),
            version: String::new(),
            platform: format!("{}/{}", std::env::consts::OS, std::env::consts::ARCH),
            fingerprint: String::new(),
            distribution: None,
            wheel: None,
            download_choice: None,
            reply: WorkspacePrepareResult {
                status: Status::Unavailable,
                topology: GitTopology::Unknown,
                availability: Availability::Unknown,
                program: None,
                existing_root: None,
                dirty: None,
                id: None,
                reason: None,
            },
        };
        match observed {
            Ok(p) if self.wheel_writes_allowed(s, &p.destinations()).await? => {
                facts.candidate = true;
                facts.program = piarc_fs::display(&p.site);
                facts.version = p.version;
                facts.fingerprint = p.fingerprint;
                facts.wheel = Some(p.wheel);
            }
            Ok(_) => facts.reply.reason = Some("restrictedDestination".into()),
            Err(reason) => facts.reply.reason = Some(reason.into()),
        }
        Ok(facts)
    }

    pub(super) async fn install_wheel(
        &self,
        hub: &crate::sessions::Hub,
        s: &SessionIo,
        plan: &Plan,
        live: &Live,
    ) -> Step<()> {
        let (_, package) = self.wheel_inputs(s).await.map_err(|_| "unverifiedVenv")?;
        let p = package?;
        if plan.root_session_id != plan.session_id {
            let (_, child) = self
                .wheel_inputs(&live.origin)
                .await
                .map_err(|_| "restrictedSource")?;
            if child?.fingerprint != p.fingerprint {
                return Err("changed");
            }
        }
        if p.fingerprint != plan.fingerprint
            || !self.project_trusted(s).await
            || !self
                .wheel_writes_allowed(s, &p.destinations())
                .await
                .map_err(|_| "restrictedDestination")?
            || !self
                .wheel_writes_allowed(&live.origin, &p.destinations())
                .await
                .map_err(|_| "restrictedDestination")?
        {
            return Err("changed");
        }
        hub.publish_preparation(s.scope.root(), || {
            if !self.current_delivery(plan, live) || live.root.verify().is_err() {
                return Err(invalid("cancelled"));
            }
            p.publish().map_err(invalid)
        })
        .map_err(|e| {
            if e.message == "partialPublication" {
                "partialPublication"
            } else {
                "changed"
            }
        })
    }
}
