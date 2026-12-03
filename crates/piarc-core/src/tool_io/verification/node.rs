//! The second reporter reads Node's own per-file events in the parent test process.
//! Test-file stdout/stderr are events for the user's reporter. Only the dedicated, bounded
//! frame emitted on the parent's stderr is consumed here; all other bytes remain visible.
use super::super::{ToolIo, lock};
use base64::Engine as _;
use piarc_exec::{CommandSpec, Stream};
use piarc_fs::Scope;
use piarc_protocol::verification::NodeTestCounts;
use sha2::{Digest, Sha256};
use std::ffi::OsString;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

#[derive(Clone, Debug)]
pub(in crate::tool_io) struct NodeEnvironment {
    program: PathBuf,
    env_digest: String,
}
impl NodeEnvironment {
    pub(in crate::tool_io) fn identity(&self) -> Option<String> {
        let stamp = binary_stamp(&self.program)?;
        Some(super::digest(
            format!("{stamp}/{}", self.env_digest).as_bytes(),
        ))
    }
}

#[derive(Clone, Debug)]
pub(in crate::tool_io) struct Selected {
    env: NodeEnvironment,
    file: String,
    reporter: Option<String>,
    frame: Arc<Mutex<Frame>>,
}
#[derive(Debug, Default)]
struct Frame {
    prefix: String,
    pending: Vec<u8>,
    counts: Option<NodeTestCounts>,
    seen: bool,
}

impl ToolIo {
    pub(in crate::tool_io) async fn is_verification_node(&self, program: &Path) -> bool {
        let Some(expected) = self.verification_installation() else {
            return false;
        };
        self.verification_binaries
            .same_build(program, &expected)
            .await
    }

    fn verification_installation(&self) -> Option<PathBuf> {
        let installed = self.config.verification_node.as_ref()?;
        let expected = if installed.is_absolute() {
            installed.canonicalize().ok()?
        } else {
            if installed != Path::new("node") {
                return None;
            }
            std::env::split_paths(&std::env::var_os("PATH")?)
                .filter(|p| p.is_absolute())
                .map(|p| p.join(if cfg!(windows) { "node.exe" } else { "node" }))
                .find_map(|p| p.canonicalize().ok())?
        };
        Some(piarc_git::strip_verbatim(expected))
    }

    pub(in crate::tool_io) async fn node_environment(
        &self,
        scope: &Scope,
        cwd: &Path,
    ) -> Option<NodeEnvironment> {
        let program = match self.scope_node(scope, cwd, false).await.ok()? {
            Some(program) => program,
            None => {
                let selected = self.exec.verification_node(scope).await?;
                if !self.is_verification_node(&selected).await {
                    return None;
                }
                selected
            }
        };
        let mut env = self.exec.hook_launch().await.env;
        env.sort();
        let mut hash = Sha256::new();
        for (k, v) in env {
            for value in [k, v] {
                let b = value.as_encoded_bytes();
                hash.update(b.len().to_le_bytes());
                hash.update(b);
            }
        }
        Some(NodeEnvironment {
            program,
            env_digest: piarc_checkpoint::to_hex(&hash.finalize().into()),
        })
    }

    pub(in crate::tool_io) async fn selected_node(
        &self,
        scope: &Scope,
        command: &str,
        cwd: &Path,
    ) -> Option<Selected> {
        let (reporter, file) = selected_file(command)?;
        if !cwd.starts_with(scope.root()) {
            return None;
        }
        let env = self.node_environment(scope, cwd).await?;
        Some(Selected {
            env,
            file: file.to_owned(),
            reporter: reporter.map(str::to_owned),
            frame: Arc::default(),
        })
    }
}

// Only literal single-file commands. All shell syntax, wrappers, custom reporters, flags and
// globs retain their ordinary execution and can never produce test-case counts.
fn selected_file(command: &str) -> Option<(Option<&str>, &str)> {
    let args = command.strip_prefix("node ")?;
    let (reporter, file) = if let Some(args) = args.strip_prefix("--test ") {
        if let Some(f) = args.strip_prefix("--test-reporter=tap ") {
            (Some("tap"), f)
        } else if let Some(f) = args.strip_prefix("--test-reporter=spec ") {
            (Some("spec"), f)
        } else {
            (None, args)
        }
    } else {
        (None, args)
    };
    let file = if let Some(quoted) = file.strip_prefix('\'') {
        quoted.strip_suffix('\'')?
    } else {
        if file.chars().any(char::is_whitespace) {
            return None;
        }
        file
    };
    if file.starts_with('-')
        || file.is_empty()
        || file.len() > 256
        || !file
            .chars()
            .all(|c| c.is_alphanumeric() || "-_./ ".contains(c))
        || !Path::new(file)
            .components()
            .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
        || ![".js", ".cjs", ".mjs"]
            .iter()
            .any(|ext| file.ends_with(ext))
    {
        return None;
    }
    Some((reporter, file))
}
/// Convert only the supported literal project invocation to arguments for the selected
/// executable. Shell pipelines, expansions and user-provided startup options are left alone.
pub(in crate::tool_io) fn checkout_args(command: &str) -> Option<Vec<OsString>> {
    let args = match command {
        "node --test" => vec!["--test"],
        "node --version" => vec!["--version"],
        "node -p process.execPath" => vec!["-p", "process.execPath"],
        "node -p process.versions.node" => vec!["-p", "process.versions.node"],
        _ => {
            let (reporter, file) = selected_file(command)?;
            let mut args = Vec::new();
            if command.starts_with("node --test ") {
                args.push("--test");
            }
            match reporter {
                Some("tap") => args.push("--test-reporter=tap"),
                Some("spec") => args.push("--test-reporter=spec"),
                _ => {}
            }
            args.push(file);
            args
        }
    };
    Some(args.into_iter().map(OsString::from).collect())
}

impl Selected {
    pub(in crate::tool_io) fn identity(&self) -> Option<String> {
        self.env.identity()
    }
    pub(in crate::tool_io) fn paths(
        &self,
        scope: &Scope,
        cwd: &Path,
        declared: Option<&serde_json::Value>,
    ) -> Option<Vec<String>> {
        let mut paths = std::collections::BTreeSet::new();
        let mut add = |p: &Path| {
            let rel = p.strip_prefix(scope.root()).ok()?;
            if rel.as_os_str().len()>512 || !rel.components().all(|part|matches!(part,Component::Normal(n) if n.to_str().is_some_and(|n|
                !n.starts_with('.') && n!="node_modules" && n.len()<=256 && !n.ends_with(".pem") && !n.ends_with(".key") &&
                n.chars().all(|c|c.is_alphanumeric() || "._- ".contains(c))))){return None;}
            paths.insert(rel.to_str()?.replace('\\', "/"));
            Some(())
        };
        add(&cwd.join(&self.file))?;
        if let Some(list) = declared {
            let list = list.as_array()?;
            if list.len() > 16 {
                return None;
            }
            for path in list {
                let p = Path::new(path.as_str()?);
                if p.is_absolute() {
                    return None;
                }
                add(&cwd.join(p))?;
            }
        }
        for dir in cwd
            .join(&self.file)
            .parent()?
            .ancestors()
            .take_while(|p| p.starts_with(scope.root()))
        {
            for name in [
                "package.json",
                "package-lock.json",
                "npm-shrinkwrap.json",
                "pnpm-lock.yaml",
                "yarn.lock",
            ] {
                add(&dir.join(name))?;
            }
        }
        (paths.len() <= 32).then(|| paths.into_iter().collect())
    }
    pub(in crate::tool_io) fn counts(&self) -> Option<NodeTestCounts> {
        lock(&self.frame).counts.clone()
    }
    pub(in crate::tool_io) fn instrument(&self, spec: &mut CommandSpec, id: &str) -> bool {
        let Some(reporter) = &self.reporter else {
            return false;
        };
        let prefix = format!("PiArc-test-{id}:");
        let source = include_str!("node-reporter.mjs").replace("__PIARC_FRAME__", &prefix);
        let encoded = base64::engine::general_purpose::STANDARD.encode(source);
        spec.program = self.env.program.clone();
        spec.args = vec![
            "--test".into(),
            format!("--test-reporter={reporter}").into(),
            "--test-reporter-destination=stdout".into(),
            format!("--test-reporter=data:text/javascript;base64,{encoded}").into(),
            "--test-reporter-destination=stderr".into(),
            OsString::from(&self.file),
        ];
        lock(&self.frame).prefix = prefix;
        true
    }
    pub(in crate::tool_io) fn filter(&self, stream: Stream, bytes: Vec<u8>) -> Vec<u8> {
        if stream != Stream::Stderr {
            return bytes;
        }
        let mut frame = lock(&self.frame);
        let prefix = frame.prefix.clone();
        if prefix.is_empty() {
            return bytes;
        }
        let mut data = std::mem::take(&mut frame.pending);
        data.extend(bytes);
        let mut out = Vec::new();
        let mut start = 0;
        while let Some(at) = data[start..]
            .iter()
            .position(|b| *b == prefix.as_bytes()[0])
        {
            let at = start + at;
            out.extend_from_slice(&data[start..at]);
            let rest = &data[at..];
            if prefix.as_bytes().starts_with(rest) {
                frame.pending.extend_from_slice(rest);
                return out;
            }
            if rest.starts_with(prefix.as_bytes()) {
                if let Some(n) = rest.iter().take(512).position(|b| *b == b'\n') {
                    if let Ok(counts) =
                        serde_json::from_slice::<NodeTestCounts>(&rest[prefix.len()..n])
                        && counts.version.len() <= 32
                        && counts.version.split('.').count() == 3
                        && counts.version.split('.').all(|s| s.parse::<u32>().is_ok())
                    {
                        frame.counts = (!frame.seen).then_some(counts);
                        frame.seen = true;
                        start = at + n + 1;
                        continue;
                    }
                } else if rest.len() < 512 {
                    frame.pending.extend_from_slice(rest);
                    return out;
                }
            }
            out.push(data[at]);
            start = at + 1;
        }
        out.extend_from_slice(&data[start..]);
        out
    }
    pub(in crate::tool_io) fn remaining(&self) -> Vec<u8> {
        std::mem::take(&mut lock(&self.frame).pending)
    }
}

/// Cache exactly the last installation pair, keyed by file identity and modification state.
/// Reading uses bounded streaming on the blocking pool. The actual PATH-selected program runs.
#[derive(Clone, Default)]
pub(in crate::tool_io) struct BinaryCache(Arc<tokio::sync::Mutex<Option<(String, String, bool)>>>);

fn binary_stamp(path: &Path) -> Option<String> {
    let m = std::fs::metadata(path).ok()?;
    if !m.is_file() || m.len() > 256 * 1024 * 1024 {
        return None;
    }
    let modified = m
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_nanos();
    #[cfg(unix)]
    let identity = {
        use std::os::unix::fs::MetadataExt as _;
        format!("{}/{}/{}/{}", m.dev(), m.ino(), m.ctime(), m.ctime_nsec())
    };
    #[cfg(not(unix))]
    let identity = format!("{:?}", m.created().ok()?);
    Some(format!("{path:?}/{identity}/{}/{modified}", m.len()))
}

fn binary_hash(path: &Path) -> Option<[u8; 32]> {
    let mut file = std::fs::File::open(path).ok()?.take(256 * 1024 * 1024 + 1);
    let mut hash = Sha256::new();
    let mut buf = [0; 16384];
    loop {
        let n = file.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    (file.limit() != 0).then(|| hash.finalize().into())
}

impl BinaryCache {
    async fn same_build(&self, program: &Path, expected: &Path) -> bool {
        if program == expected {
            return true;
        }
        let (Some(a), Some(b)) = (binary_stamp(program), binary_stamp(expected)) else {
            return false;
        };
        let mut cache = self.0.lock().await;
        if let Some((x, y, ok)) = &*cache
            && *x == a
            && *y == b
        {
            return *ok;
        }
        let (p, e) = (program.to_owned(), expected.to_owned());
        let ok = tokio::task::spawn_blocking(move || {
            if std::fs::metadata(&p).ok()?.len() != std::fs::metadata(&e).ok()?.len() {
                return Some(false);
            }
            Some(binary_hash(&p)? == binary_hash(&e)?)
        })
        .await
        .ok()
        .flatten()
            == Some(true)
            && binary_stamp(program).as_ref() == Some(&a)
            && binary_stamp(expected).as_ref() == Some(&b);
        *cache = Some((a, b, ok));
        ok
    }
}
