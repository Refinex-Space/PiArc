//! Development probe: runs one real language server through `Client` and prints what the
//! basic requests return. Not shipped.
//!
//! ```text
//! cargo run -p piarc-lsp --example lsp-probe -- <program> <root> <file> <line> <symbol> [args…]
//! ```
//!
//! `<program>` is run directly (an npm `.cmd` wrapper is run through Node, like Core does).

use std::ffi::OsString;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use piarc_lsp::client::{Client, ClientConfig};
use piarc_lsp::launch::{self, Launch};
use piarc_lsp::position::LineIndex;
use piarc_lsp::{catalog, locate, present, uri};
use piarc_ports::{
    BoxFuture, ExitStatus, ProcessControl, ProcessSpawner, SpawnSpec, SpawnedProcess,
};
use serde_json::{Value, json};

struct Spawner;

struct Control(tokio::process::Child);

impl ProcessControl for Control {
    fn pid(&self) -> Option<u32> {
        self.0.id()
    }
    fn kill(&mut self) -> io::Result<()> {
        self.0.start_kill()
    }
    fn wait(&mut self) -> BoxFuture<'_, io::Result<ExitStatus>> {
        Box::pin(async move {
            let status = self.0.wait().await?;
            Ok(ExitStatus {
                code: status.code(),
                signal: None,
            })
        })
    }
}

impl ProcessSpawner for Spawner {
    fn spawn(&self, spec: SpawnSpec) -> io::Result<SpawnedProcess> {
        let mut child = tokio::process::Command::new(&spec.program)
            .args(&spec.args)
            .current_dir(&spec.cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        let missing = || io::Error::other("pipe");
        Ok(SpawnedProcess {
            stdin: Box::pin(child.stdin.take().ok_or_else(missing)?),
            stdout: Box::pin(child.stdout.take().ok_or_else(missing)?),
            stderr: Box::pin(child.stderr.take().ok_or_else(missing)?),
            control: Box::new(Control(child)),
        })
    }
}

fn spec_for(file: &Path) -> Option<catalog::ServerSpec> {
    let name = file.file_name()?.to_string_lossy().into_owned();
    catalog::Catalog::default()
        .for_file(&name)
        .first()
        .map(|s| (*s).clone())
}

#[tokio::main(flavor = "multi_thread")]
#[expect(
    clippy::too_many_lines,
    reason = "a linear development probe: start, query, print, stop"
)]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() < 5 {
        eprintln!("usage: lsp-probe <program> <root> <file> <line> <symbol> [args…]");
        std::process::exit(2);
    }
    let root = PathBuf::from(&args[1]);
    let file = PathBuf::from(&args[2]);
    let line: u32 = args[3].parse().unwrap_or(1);
    let symbol = args[4].clone();
    let spec = spec_for(&file);
    let (program, mut argv): (PathBuf, Vec<OsString>) = match launch::launch_of(Path::new(&args[0]))
    {
        Launch::Node(script) => (PathBuf::from("node"), vec![script.into_os_string()]),
        Launch::Jdtls(home) => {
            let java = std::env::var_os("JAVA_HOME")
                .map(|h| launch::java_program(Path::new(&h)))
                .unwrap_or_else(|| PathBuf::from("java"));
            let data = std::env::temp_dir().join("piarc-lsp-probe-jdtls");
            (java, launch::jdtls_args(&home, &data).unwrap_or_default())
        }
        Launch::Direct(p) => (p, Vec::new()),
    };
    if args.len() > 5 {
        argv.extend(args[5..].iter().map(OsString::from));
    } else if !matches!(launch::launch_of(Path::new(&args[0])), Launch::Jdtls(_)) {
        argv.extend(spec.iter().flat_map(|s| {
            s.args
                .iter()
                .filter(|a| !a.contains("{data}"))
                .map(OsString::from)
        }));
    }
    let mut options = spec
        .as_ref()
        .map_or_else(|| json!({}), |s| s.initialization_options.clone());
    if let Launch::Node(script) = launch::launch_of(Path::new(&args[0]))
        && let Some(lib) = launch::typescript_beside(&script)
    {
        options["tsserver"] = json!({ "fallbackPath": lib });
    }
    let config = ClientConfig {
        name: "probe".into(),
        program,
        args: argv,
        env: std::env::vars_os().collect(),
        root: root.clone(),
        initialization_options: options,
        settings: spec
            .as_ref()
            .map_or_else(|| json!({}), |s| s.settings.clone()),
        init_timeout: Duration::from_secs(120),
        ready: spec
            .as_ref()
            .map_or(piarc_lsp::client::Ready::Progress, |s| s.ready),
    };
    let started = Instant::now();
    let client = match Client::start(&Spawner, config).await {
        Ok(c) => c,
        Err(e) => {
            eprintln!("start failed: {e}");
            std::process::exit(1);
        }
    };
    println!(
        "started {:?} in {:?}, encoding {:?}",
        client.server_info(),
        started.elapsed(),
        client.encoding()
    );
    let text = std::fs::read_to_string(&file).unwrap_or_default();
    let language = spec
        .as_ref()
        .and_then(|s| s.language_for(&file.to_string_lossy()).map(str::to_owned))
        .unwrap_or_default();
    client.sync(&file, &language, &text);
    let wait: u64 = std::env::var("PROBE_WAIT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(90);
    let idle = client
        .wait_idle(Duration::from_millis(800), Duration::from_secs(wait))
        .await;
    println!(
        "idle: {idle} after {:?} (busy: {:?})
log:
{}",
        started.elapsed(),
        client.busy(),
        client.log_tail(15)
    );
    let target = match locate::target(&text, Some(line), Some(&symbol), None) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    };
    let index = LineIndex::new(&text);
    let position = index.position(target.offset, client.encoding());
    let file_uri = uri::from_path(&file).unwrap_or_default();
    let at = json!({ "textDocument": { "uri": file_uri }, "position": position.to_json() });
    let label = |p: &Path| {
        p.strip_prefix(&root)
            .map(|r| r.display().to_string())
            .unwrap_or_else(|_| p.display().to_string())
    };
    let read = |p: &Path| -> Option<Arc<str>> { std::fs::read_to_string(p).ok().map(Arc::from) };
    let ctx = present::Context {
        label: &label,
        text: &read,
        encoding: client.encoding(),
    };
    for method in [
        "textDocument/definition",
        "textDocument/references",
        "textDocument/hover",
    ] {
        let mut params = at.clone();
        if method.ends_with("references") {
            params["context"] = json!({ "includeDeclaration": true });
        }
        let t = Instant::now();
        match client
            .request(method, params, Duration::from_secs(30))
            .await
        {
            Ok(value) if method.ends_with("hover") => println!(
                "--- {method} ({:?})\n{}",
                t.elapsed(),
                present::hover(&value)
            ),
            Ok(value) => {
                let locs = present::locations(&value);
                println!(
                    "--- {method} ({:?}): {} in {} files\n{}",
                    t.elapsed(),
                    locs.len(),
                    present::file_count(&locs),
                    present::location_list(&locs, &ctx)
                );
            }
            Err(e) => println!("--- {method}: {e}"),
        }
    }
    let pulled = client
        .pull_diagnostics(&file, Duration::from_secs(30))
        .await;
    let items: Vec<Value> = match pulled {
        Ok(Some(items)) => items,
        _ => client
            .wait_published(
                &file,
                0,
                None,
                Duration::from_millis(500),
                Duration::from_secs(10),
            )
            .await
            .map(|p| p.items)
            .unwrap_or_default(),
    };
    println!(
        "--- diagnostics ({})\n{}",
        items.len(),
        present::diagnostics(&items, &file, &ctx)
    );
    client.shutdown(Duration::from_secs(3)).await;
    println!("exit: {:?}", client.exit_status());
}
