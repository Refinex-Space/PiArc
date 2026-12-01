//! The one-shot database worker (ADR-0120). A caller must already have admitted the operation.
//! Credential bytes travel through inherited stdin only. Neither child stderr nor a driver
//! error string is forwarded. Both pipe sizes and the lifetime of the process tree are bounded.

use std::path::Path;
use std::time::Duration;

use piarc_exec::ProcessTreeSpawner;
use piarc_ports::{ProcessSpawner, SpawnSpec};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

use crate::agent_host::AgentHostLaunch;

/// Stable error codes from the private worker. Never forward arbitrary driver text.
const CODES: &[&str] = &[
    "InvalidRequest",
    "ScopeDenied",
    "UnsupportedOperation",
    "AuthFailed",
    "PermissionDenied",
    "TlsFailed",
    "ConnectionTimeout",
    "NetworkUnreachable",
    "ResultLimitExceeded",
    "OperationFailed",
    "OutcomeUnknown",
];

/// Execute an authorized request with its resolved credential.
pub(crate) async fn execute(
    launch: &AgentHostLaunch,
    body: Zeroizing<Vec<u8>>,
    write: bool,
    cancel: CancellationToken,
) -> Result<Value, &'static str> {
    let hash = option_env!("PIARC_ENV_DRIVER_SHA256").ok_or("UnsupportedOperation")?;
    if body.len() > 128 * 1024 || hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("InvalidRequest");
    }
    let spec = worker_spec(launch, hash).await?;
    if cancel.is_cancelled() {
        return Err("Cancelled");
    }
    let mut child = ProcessTreeSpawner
        .spawn(spec)
        .map_err(|_| "UnsupportedOperation")?;
    let ambiguous = if write {
        "OutcomeUnknown"
    } else {
        "OperationFailed"
    };
    let work = async {
        child.stdin.write_all(&body).await.map_err(|_| ambiguous)?;
        child.stdin.shutdown().await.map_err(|_| ambiguous)?;
        drop(child.stdin);
        let mut output = Zeroizing::new(Vec::new());
        let size = child
            .stdout
            .take(1024 * 1024 + 1)
            .read_to_end(&mut output)
            .await
            .map_err(|_| ambiguous)?;
        if size > 1024 * 1024 {
            return Err(if write {
                ambiguous
            } else {
                "ResultLimitExceeded"
            });
        }
        let status = child.control.wait().await.map_err(|_| ambiguous)?;
        if !status.success() {
            return Err(ambiguous);
        }
        let reply: Value = serde_json::from_slice(&output).map_err(|_| ambiguous)?;
        match reply["status"].as_str() {
            Some("success") => reply.get("data").cloned().ok_or(ambiguous),
            Some("failed") => Err(CODES
                .iter()
                .copied()
                .find(|s| Some(*s) == reply["code"].as_str())
                .unwrap_or(ambiguous)),
            _ => Err(ambiguous),
        }
    };
    // Dropping ProcessTreeSpawner's control terminates the process group / Windows Job.
    tokio::select! { biased;
        ()=cancel.cancelled()=>Err(if write {ambiguous} else {"Cancelled"}),
        result=tokio::time::timeout(Duration::from_secs(20),work)=>result.unwrap_or(Err(if write {ambiguous} else {"ConnectionTimeout"})),
    }
}

async fn worker_spec(launch: &AgentHostLaunch, hash: &str) -> Result<SpawnSpec, &'static str> {
    let mut node = launch.node().ok_or("UnsupportedOperation")?;
    let parent = match launch {
        AgentHostLaunch::Bundled { resources_dir } => resources_dir.join("agent-host"),
        AgentHostLaunch::Custom { bundle, .. } => {
            bundle.parent().ok_or("UnsupportedOperation")?.to_owned()
        }
    };
    // The development Host may use PATH. The credential-bearing worker uses only the
    // explicitly supplied absolute executable or the application's pinned staged runtime.
    if !node.is_absolute() {
        let platform = if cfg!(windows) { "win32" } else { "darwin" };
        let arch = if cfg!(target_arch = "aarch64") {
            "arm64"
        } else {
            "x64"
        };
        let staged = parent
            .ancestors()
            .nth(3)
            .ok_or("UnsupportedOperation")?
            .join("target")
            .join("agent-host-runtime")
            .join(format!("{platform}-{arch}"))
            .join("node");
        node = if cfg!(windows) {
            staged.join("node.exe")
        } else {
            staged.join("bin").join("node")
        };
    }
    let worker = parent
        .join("environment-driver")
        .join(format!("{hash}.mjs"));
    verify(&worker, hash).await?;
    let mut env = Vec::new();
    if cfg!(windows)
        && let Some(root) = std::env::var_os("SystemRoot")
    {
        env.push(("SystemRoot".into(), root));
    }
    Ok(SpawnSpec {
        program: node,
        cwd: parent,
        env,
        args: vec![
            "--no-addons".into(),
            "--no-warnings".into(),
            "--disallow-code-generation-from-strings".into(),
            "--permission".into(),
            format!("--allow-fs-read={}", worker.display()).into(),
            "--max-old-space-size=64".into(),
            worker.into_os_string(),
        ],
    })
}

async fn verify(path: &Path, hash: &str) -> Result<(), &'static str> {
    let file = tokio::fs::File::open(path)
        .await
        .map_err(|_| "UnsupportedOperation")?;
    let mut contents = Vec::new();
    const MAX: u64 = 8 * 1024 * 1024;
    file.take(MAX + 1)
        .read_to_end(&mut contents)
        .await
        .map_err(|_| "UnsupportedOperation")?;
    if contents.len() as u64 > MAX {
        return Err("UnsupportedOperation");
    }
    let actual: String = Sha256::digest(&contents)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if actual == hash {
        Ok(())
    } else {
        Err("UnsupportedOperation")
    }
}
