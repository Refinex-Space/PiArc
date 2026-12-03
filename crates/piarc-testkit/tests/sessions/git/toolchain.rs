//! H10: the real host proposes a private Node, and two distinct project commands run after native consent.
use super::{git, open, trust};
use crate::support::{Env, Events, prompt_text, repo_root, shutdown};
use piarc_core::{CoreConfig, CoreRuntime};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

struct Origin {
    base: String,
    hits: Arc<AtomicUsize>,
    listener: tokio::task::JoinHandle<()>,
}
impl Origin {
    async fn start(file: PathBuf, hold: bool) -> Self {
        let tcp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("https://{}", tcp.local_addr().unwrap());
        let accept =
            tokio_rustls::TlsAcceptor::from(piarc_testkit::npm_registry::server_tls().unwrap());
        let hits = Arc::new(AtomicUsize::new(0));
        let count = hits.clone();
        let listener = tokio::spawn(async move {
            while let Ok((stream, _)) = tcp.accept().await {
                let Ok(mut tls) = accept.accept(stream).await else {
                    continue;
                };
                let mut req = vec![0; 4096];
                let n = tls.read(&mut req).await.unwrap();
                assert!(String::from_utf8_lossy(&req[..n]).starts_with("GET /dist/v"));
                count.fetch_add(1, Ordering::SeqCst);
                if hold {
                    std::future::pending::<()>().await;
                }
                let mut data = tokio::fs::File::open(&file).await.unwrap();
                let len = data.metadata().await.unwrap().len();
                if tls
                    .write_all(
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {len}\r\nConnection: close\r\n\r\n"
                        )
                        .as_bytes(),
                    )
                    .await
                    .is_ok()
                {
                    let _sent = tokio::io::copy(&mut data, &mut tls).await;
                    let _closed = tls.shutdown().await;
                }
            }
        });
        Self {
            base,
            hits,
            listener,
        }
    }
    fn requests(&self) -> usize {
        self.hits.load(Ordering::SeqCst)
    }
}
impl Drop for Origin {
    fn drop(&mut self) {
        self.listener.abort();
    }
}

fn sample(name: &str, facts: &Value) {
    if let Some(dir) = std::env::var_os("PIARC_H10_EVIDENCE") {
        std::fs::write(
            Path::new(&dir).join(format!("{name}.json")),
            serde_json::to_vec_pretty(facts).unwrap(),
        )
        .unwrap();
    }
}

fn archive() -> PathBuf {
    let lock: Value = serde_json::from_str(include_str!(
        "../../../../../third-party/binaries.lock.json"
    ))
    .unwrap();
    let platform = if cfg!(target_arch = "aarch64") {
        "darwin-arm64"
    } else {
        "darwin-x64"
    };
    let url = lock["binaries"]["node"]["artefacts"][platform]["url"]
        .as_str()
        .unwrap();
    std::env::var_os("PIARC_H10_ARCHIVE").map_or_else(
        || {
            repo_root()
                .join(".tools/cache/binaries/node")
                .join(url.rsplit('/').next().unwrap())
        },
        PathBuf::from,
    )
}
fn cfg(env: &Env, origin: &Origin, path: Option<&Path>) -> CoreConfig {
    config_for(env, &origin.base, path)
}
fn config_for(env: &Env, base: &str, path: Option<&Path>) -> CoreConfig {
    let mut cfg = super::config(env);
    let Some(piarc_core::tool_io::CommandEnv::Fixed(vars)) = &mut cfg.command_env else {
        panic!("fixed fixture")
    };
    vars.retain(|(k, _)| !k.eq_ignore_ascii_case("PATH"));
    vars.push((
        "PATH".into(),
        path.map_or_else(
            || "/usr/bin:/bin".into(),
            |bin| std::env::join_paths([bin, Path::new("/usr/bin"), Path::new("/bin")]).unwrap(),
        ),
    ));
    cfg.web.toolchain_fixture = Some((
        base.to_owned(),
        include_bytes!("../../../fixtures/tls/ca.test.crt").to_vec(),
    ));
    cfg
}
fn project(env: &Env, fail: bool) {
    std::fs::write(env.ws.join(".nvmrc"), "24").unwrap();
    std::fs::write(
        env.data.join("settings.json"),
        r#"{"permissions":{"allow":["Bash"]},"sandbox":{"enabled":true}}"#,
    )
    .unwrap();
    let code = r"const test=require('node:test');test('original',()=>{require('node:fs').writeFileSync('actual.json',JSON.stringify({program:process.execPath,version:process.versions.node}));require('node:assert/strict').equal(1,EXPECTED)})";
    std::fs::write(
        env.ws.join("original.test.cjs"),
        code.replace("EXPECTED", if fail { "2" } else { "1" }),
    )
    .unwrap();
}
async fn propose(env: &Env, core: &CoreRuntime, events: &Events) -> (String, Value) {
    let id = open(core, env).await;
    trust(core, &env.ws).await;
    let turn = crate::prompt(
        core,
        &id,
        &prompt_text("Run this project's test", "h10-check"),
    )
    .await;
    events.turn_completed(&id, &turn).await;
    let card = git(core, &id, json!({"op":"preparation"})).await["result"].clone();
    assert_eq!(card["status"], "pending", "{card}");
    assert!(!env.ws.join("actual.json").exists());
    assert!(
        env.requests("h10-check")
            .iter()
            .any(|r| r.body.to_string().contains("command not found"))
    );
    (id, card)
}
fn approve(p: &Value) -> Value {
    json!({"op":"decidePreparation","id":p["id"],"fingerprint":p["fingerprint"],"decision":"approve"})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_official_install_has_separate_true_or_failed_project_evidence_and_cannot_be_replayed() {
    let src = archive();
    if !src.is_file() && std::env::var_os("PIARC_H10_ARCHIVE").is_none() {
        eprintln!(
            "NOT RUN official artifact: stage the native Node archive or set PIARC_H10_ARCHIVE"
        );
        return;
    }
    for fail in [false, true] {
        let env = Env::new(if fail { "h10-fail" } else { "h10-pass" }).await;
        project(&env, fail);
        let origin = Origin::start(src.clone(), false).await;
        let (core, events) = env.start(cfg(&env, &origin, None));
        let (id, p) = propose(&env, &core, &events).await;
        assert_eq!(origin.requests(), 0);
        assert!(!env.data.join("toolchains").exists());
        let (first, again) =
            tokio::join!(git(&core, &id, approve(&p)), git(&core, &id, approve(&p)));
        assert_eq!(first["result"]["status"], "succeeded", "{first}");
        assert_eq!(again["result"]["attemptId"], first["result"]["attemptId"]);
        events
            .until("project check returned", |route, v| {
                route == format!("session/{id}")
                    && v["method"] == "item/completed"
                    && v["params"]["item"]["itemId"] == "actual-check"
            })
            .await;
        let seen: Value =
            serde_json::from_slice(&std::fs::read(env.ws.join("actual.json")).unwrap()).unwrap();
        assert_eq!(seen["program"], p["program"]);
        assert_eq!(seen["version"], p["version"]);
        assert_eq!(origin.requests(), 1);
        let snapshot = crate::window(&core, &id, None).await;
        let facts = snapshot["verification"].as_array().unwrap();
        let command = facts
            .iter()
            .find(|r| r["toolCallId"] == "actual-check")
            .unwrap();
        assert_eq!(
            command["status"],
            if fail { "failed" } else { "succeeded" },
            "{command}"
        );
        assert!(
            facts
                .iter()
                .any(|r| r["kind"] == "preparation" && r["status"] == "succeeded")
        );
        sample(
            if fail {
                "project-failed"
            } else {
                "project-passed"
            },
            &json!({"preparation":first["result"]["status"],"version":seen["version"],"execPathMatchedConsent":seen["program"]==p["program"],"sourceRequests":origin.requests(),"projectStatus":command["status"],"projectExit":command["exitCode"],"projectTests":command["tests"],"sameAttemptOnDuplicate":again["result"]["attemptId"]==first["result"]["attemptId"]}),
        );
        shutdown(core).await;
        let (core, _) = env.start(cfg(&env, &origin, None));
        assert_eq!(
            git(&core, &id, approve(&p)).await["result"]["attemptId"],
            first["result"]["attemptId"]
        );
        assert_eq!(origin.requests(), 1);
        shutdown(core).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn disconnection_during_a_real_tls_download_cleans_only_owned_files_and_does_not_replay() {
    let env = Env::new("h10-cancel").await;
    project(&env, false);
    let origin = Origin::start(archive(), true).await;
    let mut config = cfg(&env, &origin, None);
    let pid = crate::support::record_host_pid(&env, &mut config);
    let (core, events) = env.start(config);
    let (id, p) = propose(&env, &core, &events).await;
    let (receipt, ()) = tokio::join!(git(&core, &id, approve(&p)), async {
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while origin.requests() == 0 {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        crate::support::kill_host(&pid);
    });
    assert_eq!(receipt["result"]["status"], "unknown", "{receipt}");
    assert_eq!(receipt["result"]["reason"], "cancelled");
    assert!(!Path::new(p["program"].as_str().unwrap()).exists());
    assert_eq!(
        std::fs::read_dir(env.data.join("toolchains"))
            .unwrap()
            .count(),
        0
    );
    shutdown(core).await;
    let (core, _) = env.start(cfg(&env, &origin, None));
    let again = git(&core, &id, approve(&p)).await;
    assert_eq!(again["result"]["attemptId"], receipt["result"]["attemptId"]);
    assert_eq!(origin.requests(), 1);
    shutdown(core).await;
}

async fn sibling(core: &CoreRuntime, ws: &Path) -> String {
    let (done, rx) = crate::support::reply();
    core.open_workspace(ws.to_owned(), done).unwrap();
    crate::support::answer(rx).await.unwrap();
    trust(core, ws).await;
    let (done, rx) = crate::support::reply();
    core.create_session(ws.to_owned(), None, crate::support::mock_model(), done)
        .unwrap();
    crate::support::answer(rx).await.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned()
}
async fn run(core: &CoreRuntime, events: &Events, id: &str, scenario: &str) {
    let turn = crate::prompt(core, id, &prompt_text("Check the runtime.", scenario)).await;
    events.turn_completed(id, &turn).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_open_checkouts_have_distinct_node_selections_and_host_and_mcp_keep_their_own_node() {
    let src = archive();
    let dev = std::env::var_os("PIARC_H10_SECOND_NODE").map_or_else(
        || repo_root().join(".tools/harness-dev-node/24.22.2/bin/node"),
        PathBuf::from,
    );
    if (!src.exists() && std::env::var_os("PIARC_H10_ARCHIVE").is_none())
        || (!dev.exists() && std::env::var_os("PIARC_H10_SECOND_NODE").is_none())
    {
        eprintln!("NOT RUN two official runtimes: set PIARC_H10_ARCHIVE and PIARC_H10_SECOND_NODE");
        return;
    }
    let env = Env::new("h10-two-checkouts").await;
    project(&env, false);
    let origin = Origin::start(src, false).await;
    let (core, events) = env.start(cfg(&env, &origin, None));
    let (id, plan) = propose(&env, &core, &events).await;
    let receipt = git(&core, &id, approve(&plan)).await;
    assert_eq!(receipt["result"]["status"], "succeeded", "{receipt}");
    events
        .until("first project's check", |r, v| {
            r == format!("session/{id}")
                && v["method"] == "item/completed"
                && v["params"]["item"]["itemId"] == "actual-check"
        })
        .await;
    shutdown(core).await;
    let other = env.root.join("second checkout");
    std::fs::create_dir(&other).unwrap();
    for name in [".nvmrc", "original.test.cjs"] {
        std::fs::copy(env.ws.join(name), other.join(name)).unwrap();
    }
    let (config, marker) = observed_host(&env, &origin, &dev);
    let (core, events) = env.start(config);
    let (done, rx) = crate::support::reply();
    core.resume_session(id.clone(), done).unwrap();
    crate::support::answer(rx).await.unwrap();
    let second = sibling(&core, &other).await;
    run(&core, &events, &second, "h10-existing").await;
    let actual: Value =
        serde_json::from_slice(&std::fs::read(other.join("actual.json")).unwrap()).unwrap();
    assert_eq!(
        Path::new(actual["program"].as_str().unwrap())
            .canonicalize()
            .unwrap(),
        dev.canonicalize().unwrap()
    );
    assert_ne!(actual["version"], plan["version"]);
    let host: String = serde_json::from_slice(&std::fs::read(marker).unwrap()).unwrap();
    assert_eq!(
        Path::new(&host).canonicalize().unwrap(),
        dev.canonicalize().unwrap()
    );
    let mcp = sibling(&core, &other).await;
    run(&core, &events, &mcp, "h10-mcp").await;
    let probe = events
        .of(&mcp, "item/completed")
        .into_iter()
        .find(|n| n["item"]["tool"] == "mcp__probe__probe")
        .unwrap();
    let report: Value = serde_json::from_str(probe["item"]["output"].as_str().unwrap()).unwrap();
    assert_eq!(
        Path::new(report["execPath"].as_str().unwrap())
            .canonicalize()
            .unwrap(),
        dev.canonicalize().unwrap()
    );
    std::fs::remove_file(env.ws.join("actual.json")).unwrap();
    let first = sibling(&core, &env.ws).await;
    run(&core, &events, &first, "h10-existing").await;
    let selected: Value =
        serde_json::from_slice(&std::fs::read(env.ws.join("actual.json")).unwrap()).unwrap();
    assert_eq!(selected["program"], plan["program"]);
    assert_eq!(selected["version"], plan["version"]);
    assert_eq!(origin.requests(), 1);
    verify_invalidations(&env, &core, &events, &plan).await;
    assert_eq!(origin.requests(), 1);
    shutdown(core).await;
}

fn observed_host(env: &Env, origin: &Origin, dev: &Path) -> (CoreConfig, PathBuf) {
    let settings = env.data.join("settings.json");
    let mut values: Value = serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
    values["mcpServers"] = json!({"probe":{"command":"node","args":[repo_root().join("packages/testkit/src/mcp-probe-server/server.mjs")]}});
    values["permissions"]["allow"] = json!(["Bash", "mcp__probe__*"]);
    std::fs::write(settings, values.to_string()).unwrap();
    let mut config = cfg(env, origin, dev.parent());
    let Some(piarc_core::agent_host::AgentHostLaunch::Custom { node, bundle, .. }) =
        &mut config.sessions.launch
    else {
        panic!("test host")
    };
    let wrapper = env.root.join("host-identity.mjs");
    let marker = env.data.join("agent-host/identity.json");
    std::fs::write(&wrapper,format!("import {{writeFileSync}} from 'node:fs';import {{pathToFileURL}} from 'node:url';writeFileSync({},JSON.stringify(process.execPath));await import(pathToFileURL({}).href);",json!(marker),json!(bundle))).unwrap();
    *node = dev.to_owned();
    *bundle = wrapper;
    (config, marker)
}

async fn verify_invalidations(env: &Env, core: &CoreRuntime, events: &Events, plan: &Value) {
    use std::io::{Read as _, Seek as _, Write as _};
    use std::os::unix::fs::{PermissionsExt as _, symlink};
    // Substituting even the same official bytes at a new inode invalidates subsequent launch.
    let program = Path::new(plan["program"].as_str().unwrap());
    std::fs::rename(program, program.with_extension("previous")).unwrap();
    std::fs::copy(program.with_extension("previous"), program).unwrap();
    std::fs::remove_file(env.ws.join("actual.json")).unwrap();
    let fresh = sibling(core, &env.ws).await;
    run(core, events, &fresh, "h10-existing").await;
    assert!(!env.ws.join("actual.json").exists());
    assert!(
        events
            .of(&fresh, "item/completed")
            .iter()
            .any(|v| v["item"]["itemId"] == "changed-check" && v.to_string().contains("changed"))
    );

    std::fs::remove_file(program).unwrap();
    std::fs::rename(program.with_extension("previous"), program).unwrap();
    std::fs::set_permissions(program, std::fs::Permissions::from_mode(0o700)).unwrap();
    let mut file = std::fs::File::options()
        .read(true)
        .write(true)
        .open(program)
        .unwrap();
    let mut byte = [0];
    file.read_exact(&mut byte).unwrap();
    file.rewind().unwrap();
    file.write_all(&[byte[0] ^ 1]).unwrap();
    blocked_command(env, core, events, "modified-bytes").await;
    file.rewind().unwrap();
    file.write_all(&byte).unwrap();
    drop(file);
    std::fs::rename(program, program.with_extension("previous")).unwrap();
    symlink(program.with_extension("previous"), program).unwrap();
    blocked_command(env, core, events, "linked-file").await;
    std::fs::remove_file(program).unwrap();
    std::fs::rename(program.with_extension("previous"), program).unwrap();
    let dir = program.parent().unwrap();
    let moved = dir.with_extension("moved");
    std::fs::rename(dir, &moved).unwrap();
    symlink(&moved, dir).unwrap();
    blocked_command(env, core, events, "moved-directory").await;
    std::fs::remove_file(dir).unwrap();
    std::fs::rename(moved, dir).unwrap();
    std::fs::write(env.ws.join(".nvmrc"), "18").unwrap();
    blocked_command(env, core, events, "changed-declaration").await;
}
async fn blocked_command(env: &Env, core: &CoreRuntime, events: &Events, call: &str) {
    let id = sibling(core, &env.ws).await;
    run(core, events, &id, "h10-tamper").await;
    assert!(!env.ws.join("actual.json").exists());
    let rows = events.of(&id, "item/completed");
    assert!(
        rows.iter()
            .any(|v| v["item"]["itemId"] == call && v["item"]["status"] == "failed"),
        "{rows:?}"
    );
}

/// Simulate abrupt Core process death at a precise publication boundary. Only the
/// disposable child test process installs this observer; a real restart reads its database.
struct Crash {
    published: bool,
}
impl piarc_core::tool_io::ToolIoObserver for Crash {
    fn before(&self, _: &str, _: &str, _: Option<&str>) -> piarc_ports::BoxFuture<'static, ()> {
        Box::pin(std::future::ready(()))
    }
    fn before_preparation_publish(&self) -> piarc_ports::BoxFuture<'_, ()> {
        if !self.published {
            std::process::exit(79);
        }
        Box::pin(std::future::ready(()))
    }
    fn after_preparation_publish(&self) -> piarc_ports::BoxFuture<'_, ()> {
        if self.published {
            std::process::exit(79);
        }
        Box::pin(std::future::ready(()))
    }
}

async fn crash_child(root: PathBuf) {
    use piarc_ports::SecretStore as _;
    let env = Env::at(root, None).await;
    env.key_store.write(&env.master_key, &[42; 32]).unwrap();
    project(&env, false);
    let mut cfg = config_for(
        &env,
        &std::env::var("PIARC_H10_WORKER_ORIGIN").unwrap(),
        None,
    );
    cfg.tool_observer = Some(Arc::new(Crash {
        published: std::env::var("PIARC_H10_WORKER_PHASE").unwrap() == "published",
    }));
    let (core, events) = env.start(cfg);
    let (id, p) = propose(&env, &core, &events).await;
    std::fs::write(
        env.root.join("case.json"),
        json!({"session":id,"plan":p}).to_string(),
    )
    .unwrap();
    let _result = git(&core, &id, approve(&p)).await;
    panic!("the worker did not stop at the selected boundary");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cold_reconciliation_observes_the_exact_published_member_and_never_repeats_its_move() {
    if let Some(root) = std::env::var_os("PIARC_H10_WORKER_ROOT") {
        crash_child(root.into()).await;
        return;
    }
    let src = archive();
    if !src.exists() && std::env::var_os("PIARC_H10_ARCHIVE").is_none() {
        eprintln!("NOT RUN official fault injection: supply PIARC_H10_ARCHIVE");
        return;
    }
    for published in [false, true] {
        reopen_crash(&src, published).await;
    }
}

async fn reopen_crash(src: &Path, published: bool) {
    use piarc_ports::SecretStore as _;
    let env = Env::new(if published {
        "h10-after-publish"
    } else {
        "h10-before-publish"
    })
    .await;
    let root = env.root.join("interrupted Core");
    let origin = Origin::start(src.to_owned(), false).await;
    let process=tokio::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact","git::toolchain::cold_reconciliation_observes_the_exact_published_member_and_never_repeats_its_move","--nocapture"])
        .env("PIARC_H10_WORKER_ROOT",&root).env("PIARC_H10_WORKER_ORIGIN",&origin.base)
        .env("PIARC_H10_WORKER_PHASE",if published{"published"}else{"staged"})
        .kill_on_drop(true).status();
    let result = tokio::time::timeout(std::time::Duration::from_secs(50), process)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(result.code(), Some(79));
    let case: Value =
        serde_json::from_slice(&std::fs::read(root.join("case.json")).unwrap()).unwrap();
    let p = &case["plan"];
    let id = case["session"].as_str().unwrap();
    let data = root.join("data 数据");
    assert_eq!(
        Path::new(p["program"].as_str().unwrap()).exists(),
        published
    );
    env.key_store.write(&env.master_key, &[42; 32]).unwrap();
    std::fs::copy(env.data.join("pi/models.json"), data.join("pi/models.json")).unwrap();
    let mut config = cfg(&env, &origin, None);
    config.dirs = Some(piarc_core::dirs::DataDirs::new(data.clone(), root.join("cache")).unwrap());
    config.home = Some(root.join("home"));
    let (core, _) = env.start(config);
    let (done, rx) = crate::support::reply();
    core.resume_session(id.to_owned(), done).unwrap();
    crate::support::answer(rx).await.unwrap();
    let view = git(&core, id, json!({"op":"preparation"})).await;
    assert_eq!(view["result"]["status"], "unknown");
    assert_eq!(view["result"]["observedInstalled"], published, "{view}");
    sample(
        if published {
            "lost-publication-receipt"
        } else {
            "verified-before-publication"
        },
        &json!({"recovered":view["result"]["status"],"observedInstalled":view["result"]["observedInstalled"],"sourceRequests":origin.requests(),"attemptRecorded":view["result"]["attemptId"].is_string()}),
    );
    assert!(view["result"]["attemptId"].is_string());
    assert_eq!(
        git(&core, id, approve(p)).await["result"]["attemptId"],
        view["result"]["attemptId"]
    );
    assert_eq!(origin.requests(), 1);
    assert!(
        !data
            .join("toolchains")
            .join(format!(".stage-{}", p["id"].as_str().unwrap()))
            .exists()
    );
    if published {
        let member = Path::new(p["program"].as_str().unwrap());
        std::fs::rename(member, member.with_extension("kept")).unwrap();
        std::fs::write(member, b"preserve this different file").unwrap();
        let replacement = git(&core, id, json!({"op":"preparation"})).await;
        assert_eq!(replacement["result"]["observedInstalled"], false);
        assert_eq!(
            std::fs::read(member).unwrap(),
            b"preserve this different file"
        );
    }
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn incompatible_project_an_occupied_target_and_a_new_deny_issue_no_download_or_receipt() {
    for case in ["incompatible", "occupied", "deny"] {
        let env = Env::new(&format!("h10-{case}")).await;
        project(&env, false);
        if case == "incompatible" {
            std::fs::write(env.ws.join(".nvmrc"), "18").unwrap();
        }
        let origin = Origin::start(archive(), true).await;
        let (core, events) = env.start(cfg(&env, &origin, None));
        let id = open(&core, &env).await;
        trust(&core, &env.ws).await;
        run(&core, &events, &id, "h10-offer").await;
        let plan = git(&core, &id, json!({"op":"preparation"})).await["result"].clone();
        if case == "incompatible" {
            assert!(plan.is_null(), "{plan}");
            assert!(
                env.requests("h10-offer")
                    .iter()
                    .any(|r| r.body.to_string().contains("incompatible"))
            );
        } else {
            assert_eq!(plan["status"], "pending");
            let program = Path::new(plan["program"].as_str().unwrap());
            if case == "occupied" {
                std::fs::create_dir_all(program.parent().unwrap()).unwrap();
                std::fs::write(program, "my file").unwrap();
            } else {
                std::fs::write(
                    env.data.join("settings.json"),
                    r#"{"permissions":{"deny":["PrepareWorkspace"]}}"#,
                )
                .unwrap();
            }
            let reply = git(&core, &id, approve(&plan)).await;
            assert_eq!(
                reply["result"]["status"],
                if case == "occupied" {
                    "changed"
                } else {
                    "blocked"
                }
            );
            assert!(reply["result"]["attemptId"].is_null());
            if case == "occupied" {
                assert_eq!(std::fs::read(program).unwrap(), b"my file");
            }
        }
        assert_eq!(origin.requests(), 0);
        shutdown(core).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_session_approvals_share_one_checkout_publication_and_one_download() {
    let src = archive();
    if !src.is_file() && std::env::var_os("PIARC_H10_ARCHIVE").is_none() {
        eprintln!("NOT RUN official artifact concurrency: set PIARC_H10_ARCHIVE");
        return;
    }
    let env = Env::new("h10-two-owners").await;
    project(&env, false);
    let origin = Origin::start(src, false).await;
    let (core, events) = env.start(cfg(&env, &origin, None));
    let (a, plan_a) = propose(&env, &core, &events).await;
    let b = sibling(&core, &env.ws).await;
    run(&core, &events, &b, "h10-offer").await;
    let plan_b = git(&core, &b, json!({"op":"preparation"})).await["result"].clone();
    assert_eq!(plan_b["status"], "pending");
    assert_eq!(plan_a["fingerprint"], plan_b["fingerprint"]);
    let (left, right) = tokio::join!(
        git(&core, &a, approve(&plan_a)),
        git(&core, &b, approve(&plan_b))
    );
    assert_eq!(
        [&left, &right]
            .into_iter()
            .filter(|v| v["result"]["status"] == "succeeded")
            .count(),
        1,
        "{left} {right}"
    );
    assert_eq!(
        [&left, &right]
            .into_iter()
            .filter(|v| v["result"]["attemptId"].is_string())
            .count(),
        1
    );
    assert_eq!(origin.requests(), 1);
    shutdown(core).await;
}
