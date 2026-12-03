//! H11 normal-entry evidence through a real Core, Agent Host and local-only project processes.
use super::{config, git, open, run_git, trust};
use crate::support::{Env, Events, prompt_text, repo_root, shutdown};
use piarc_core::{CoreConfig, CoreRuntime};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;

fn settings(env: &Env) {
    std::fs::write(
        env.data.join("settings.json"),
        r#"{"permissions":{"allow":["Bash"]},"sandbox":{"enabled":true}}"#,
    )
    .unwrap();
}

async fn request(
    env: &Env,
    core: &CoreRuntime,
    events: &Events,
    scenario: &str,
) -> (String, Value) {
    let id = open(core, env).await;
    trust(core, &env.ws).await;
    let turn = crate::prompt(
        core,
        &id,
        &prompt_text("Verify this project using its existing tools", scenario),
    )
    .await;
    events.turn_completed(&id, &turn).await;
    let card = git(core, &id, json!({"op":"preparation"})).await["result"].clone();
    (id, card)
}

fn decision(p: &Value, choice: &str) -> Value {
    json!({"op":"decidePreparation","id":p["id"],"fingerprint":p["fingerprint"],"decision":choice})
}

async fn finished(events: &Events, id: &str) {
    events
        .until("original project command returned", |r, v| {
            r == format!("session/{id}")
                && v["method"] == "item/completed"
                && v["params"]["item"]["itemId"] == "finished"
        })
        .await;
}

fn python() -> &'static str {
    "/Library/Developer/CommandLineTools/usr/bin/python3"
}

fn run_python(program: &Path, cwd: &Path, args: &[&str]) -> String {
    let out = Command::new(program)
        .args(args)
        .current_dir(cwd)
        .env_clear()
        .env("HOME", cwd)
        .env("PATH", "/usr/bin:/bin")
        .env("PIP_CONFIG_FILE", "/dev/null")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{args:?} {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap()
}

fn wheel(env: &Env, variant: &str) {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/sessions/git/h11-wheel.py");
    run_python(
        Path::new(python()),
        &env.ws,
        &["-I", "-B", script.to_str().unwrap(), ".", variant],
    );
}

const PROJECT: &str = r"import json, pathlib, sys, unittest
from importlib.metadata import version
from project_probe import answer
class Original(unittest.TestCase):
    def test_project(self):
        pathlib.Path('actual.json').write_text(json.dumps(dict(version=version('project_probe'), interpreter=sys.executable, prefix=sys.prefix)))
        self.assertEqual(answer(), EXPECTED)
unittest.main()
";

fn sample(name: &str, data: Value) {
    if let Some(dir) = std::env::var_os("PIARC_H11_EVIDENCE") {
        std::fs::write(
            PathBuf::from(dir).join(format!("{name}.json")),
            serde_json::to_vec_pretty(&data).unwrap(),
        )
        .unwrap();
    }
}

fn standard_uninstall(env: &Env) {
    let interpreter = env.ws.join(".venv/bin/python");
    run_python(
        &interpreter,
        &env.ws,
        &[
            "-I",
            "-m",
            "pip",
            "--isolated",
            "--disable-pip-version-check",
            "uninstall",
            "-y",
            "project_probe",
        ],
    );
    run_python(
        &interpreter,
        &env.ws,
        &[
            "-I",
            "-c",
            "from importlib.util import find_spec; assert find_spec('project_probe') is None",
        ],
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn offline_wheel_import_and_original_project_results_are_separate() {
    for fail in [false, true] {
        let env = Env::new(if fail {
            "h11-wheel-failure"
        } else {
            "h11-wheel-success"
        })
        .await;
        settings(&env);
        run_python(Path::new(python()), &env.ws, &["-I", "-m", "venv", ".venv"]);
        run_python(
            Path::new(python()),
            &env.ws,
            &["-I", "-m", "venv", "--without-pip", "other"],
        );
        wheel(&env, "good");
        std::fs::write(
            env.ws.join("original.py"),
            PROJECT.replace("EXPECTED", if fail { "41" } else { "42" }),
        )
        .unwrap();
        let (core, events) = env.start(config(&env));
        let (id, p) = request(&env, &core, &events, "h11-wheel").await;
        assert_eq!(p["status"], "pending", "{p}");
        assert!(
            env.requests("h11-wheel")
                .iter()
                .any(|r| r.body.to_string().contains("ModuleNotFoundError"))
        );
        assert!(!env.ws.join("actual.json").exists());
        let receipt = git(&core, &id, decision(&p, "approve")).await;
        assert_eq!(receipt["result"]["status"], "succeeded", "{receipt}");
        finished(&events, &id).await;
        let actual: Value =
            serde_json::from_slice(&std::fs::read(env.ws.join("actual.json")).unwrap()).unwrap();
        assert_eq!(actual["version"], "1.0.0");
        assert_eq!(actual["interpreter"], p["wheel"]["interpreter"]);
        assert_eq!(
            Path::new(actual["prefix"].as_str().unwrap())
                .canonicalize()
                .unwrap(),
            env.ws.join(".venv").canonicalize().unwrap()
        );
        for interpreter in [env.ws.join("other/bin/python"), PathBuf::from(python())] {
            run_python(
                &interpreter,
                &env.ws,
                &[
                    "-I",
                    "-B",
                    "-c",
                    "from importlib.util import find_spec; assert find_spec('project_probe') is None",
                ],
            );
        }
        let state = crate::window(&core, &id, None).await;
        let check = state["verification"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["toolCallId"] == "finished")
            .unwrap();
        assert_eq!(
            check["status"],
            if fail { "failed" } else { "succeeded" },
            "{check}"
        );
        standard_uninstall(&env);
        sample(
            if fail {
                "wheel-project-failed"
            } else {
                "wheel-project-passed"
            },
            json!({"version":actual["version"],"interpreterMatched":true,"packageScope":".venv","source":"locked-local-wheel","preparation":receipt["result"]["status"],"projectExit":check["exitCode"],"projectResult":check["status"],"globalAndAdjacentUnmodified":true,"standardPipUninstall":true}),
        );
        shutdown(core).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_changed_or_occupied_wheel_target_is_never_replaced() {
    for variant in ["record", "startup", "occupied", "denied"] {
        let env = Env::new(&format!("h11-wheel-{variant}")).await;
        settings(&env);
        run_python(
            Path::new(python()),
            &env.ws,
            &["-I", "-m", "venv", "--without-pip", ".venv"],
        );
        wheel(&env, "good");
        std::fs::write(
            env.ws.join("original.py"),
            PROJECT.replace("EXPECTED", "42"),
        )
        .unwrap();
        let (core, events) = env.start(config(&env));
        let (id, p) = request(&env, &core, &events, "h11-wheel").await;
        assert_eq!(p["status"], "pending", "{p}");
        let file = Path::new(p["program"].as_str().unwrap()).join("project_probe.py");
        if variant == "occupied" {
            std::fs::write(&file, b"existing user file").unwrap();
        } else if variant == "denied" {
            std::fs::write(
                env.data.join("settings.json"),
                r#"{"permissions":{"allow":["Bash"],"deny":["Edit(./.venv/**)"]}}"#,
            )
            .unwrap();
        } else {
            wheel(&env, variant);
        }
        let r = git(&core, &id, decision(&p, "approve")).await;
        assert_eq!(r["result"]["status"], "changed", "{r}");
        assert!(r["result"]["attemptId"].is_null());
        assert!(
            !Path::new(p["program"].as_str().unwrap())
                .join("project_probe-1.0.0.dist-info")
                .exists()
        );
        if variant == "occupied" {
            assert_eq!(std::fs::read(&file).unwrap(), b"existing user file");
        }
        shutdown(core).await;
    }
}

fn fixed_path(env: &Env, paths: &[&Path]) -> CoreConfig {
    let mut cfg = config(env);
    let Some(piarc_core::tool_io::CommandEnv::Fixed(vars)) = &mut cfg.command_env else {
        panic!("fixed command environment")
    };
    vars.retain(|(k, _)| !k.eq_ignore_ascii_case("PATH"));
    vars.push(("PATH".into(), std::env::join_paths(paths).unwrap()));
    cfg
}

fn staged_node() -> PathBuf {
    let arch = if cfg!(target_arch = "aarch64") {
        "darwin-arm64"
    } else {
        "darwin-x64"
    };
    repo_root()
        .join("target/agent-host-runtime")
        .join(arch)
        .join("node/bin/node")
}

fn npm_config(env: &Env, node: &Path) -> CoreConfig {
    let mut cfg = fixed_path(
        env,
        &[
            node.parent().unwrap(),
            Path::new("/usr/bin"),
            Path::new("/bin"),
        ],
    );
    let Some(piarc_core::agent_host::AgentHostLaunch::Custom {
        node: host_node, ..
    }) = &mut cfg.sessions.launch
    else {
        panic!("custom host")
    };
    *host_node = node.to_owned();
    cfg
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn manual_git_handoff_is_rechecked_and_original_repository_operation_runs() {
    let env = Env::new("h11-git-resume").await;
    settings(&env);
    run_git(&env.ws, &env.root, &["init", "-q", "-b", "main"]);
    std::fs::write(env.ws.join("tracked.txt"), "fixture").unwrap();
    run_git(&env.ws, &env.root, &["add", "tracked.txt"]);
    let bin = env.root.join("manual installation 工具");
    std::fs::create_dir(&bin).unwrap();
    let stale = env.root.join("stale bin");
    std::fs::create_dir(&stale).unwrap();
    let mut cfg = fixed_path(&env, &[&stale]);
    let path = bin.join("git");
    cfg.git_discovery_paths = Some(vec![path.clone()]);
    let (core, events) = env.start(cfg.clone());
    let (id, p) = request(&env, &core, &events, "h11-git").await;
    assert_eq!(p["status"], "pending", "{p}");
    assert!(
        env.requests("h11-git")
            .iter()
            .any(|r| r.body.to_string().contains("command not found"))
    );
    let missing = git(&core, &id, decision(&p, "approve")).await;
    assert_eq!(missing["result"]["reason"], "gitStillMissing", "{missing}");
    assert_eq!(missing["result"]["status"], "pending");
    assert!(!env.ws.join("verified.txt").exists());
    shutdown(core).await;
    let (core, events) = env.start(cfg);
    let (done, rx) = crate::support::reply();
    core.resume_session(id.clone(), done).unwrap();
    crate::support::answer(rx).await.unwrap();
    assert_eq!(
        git(&core, &id, json!({"op":"preparation"})).await["result"]["id"],
        p["id"]
    );
    std::os::unix::fs::symlink("/Library/Developer/CommandLineTools/usr/bin/git", &path).unwrap();
    let result = git(&core, &id, decision(&p, "approve")).await;
    assert_eq!(result["result"]["status"], "succeeded", "{result}");
    assert_eq!(
        result["result"]["program"],
        "/Library/Developer/CommandLineTools/usr/bin/git"
    );
    assert!(result["result"]["version"].is_string());
    let (card, _) = crate::permissions::pending(&events, &id).await;
    let (done, rx) = crate::support::reply();
    core.answer_approval(crate::permissions::allow(&card), done)
        .unwrap();
    crate::support::answer(rx).await.unwrap();
    finished(&events, &id).await;
    assert_eq!(
        std::fs::read_to_string(env.ws.join("verified.txt")).unwrap(),
        "tracked.txt\n"
    );
    sample(
        "manual-git",
        json!({"missingResult":missing["result"]["reason"],"sameCard":p["id"]==result["result"]["id"],"verified":result["result"]["version"],"automaticInstalls":0,"manualFixtureRelocations":1,"projectTracked":"tracked.txt"}),
    );
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_package_manager_conflict_does_not_offer_a_new_node() {
    let node = staged_node();
    if !node.is_file() {
        eprintln!("NOT RUN: stage the native packaged Node with its npm");
        return;
    }
    let env = Env::new("h11-manager-conflict").await;
    settings(&env);
    std::fs::write(
        env.ws.join("package.json"),
        r#"{"engines":{"node":">=24 <25","npm":"<9"},"packageManager":"npm@8.19.4"}"#,
    )
    .unwrap();
    std::fs::write(env.ws.join("package-lock.json"), r#"{"lockfileVersion":3}"#).unwrap();
    let cfg = npm_config(&env, &node);
    let (core, events) = env.start(cfg);
    let (_, p) = request(&env, &core, &events, "h11-npm").await;
    assert!(p.is_null(), "{p}");
    let records = env.requests("h11-npm");
    let body = records.last().unwrap().body_json().unwrap();
    let texts = body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["content"].as_array())
        .flatten()
        .filter(|block| block["type"] == "tool_result")
        .map(|block| {
            let content = &block["content"];
            let text = content
                .as_str()
                .or_else(|| content[0]["text"].as_str())
                .unwrap();
            (block["tool_use_id"].as_str().unwrap(), text)
        })
        .collect::<std::collections::HashMap<_, _>>();
    let fact: Value = serde_json::from_str(texts["manager"]).unwrap();
    let npm = &fact["packageManager"]["program"];
    assert_eq!(npm["availability"], "unknown");
    assert_eq!(npm["declaredVersion"], "11.19.1");
    assert_eq!(npm["declaredCompatibility"], "incompatible");
    assert!(
        npm.get("version").is_none() && npm.get("checkedAtMs").is_none(),
        "{npm}"
    );
    assert_eq!(fact["packageManager"]["npmLockVersion"], 3);
    let runtime: Value = serde_json::from_str(texts["node"]).unwrap();
    assert_eq!(runtime["node"]["program"]["availability"], "available");
    assert_eq!(runtime["node"]["program"]["version"], "24.22.3");
    assert_eq!(texts["observed"].trim(), "11.19.1");
    let offer: Value = serde_json::from_str(texts["node-offer"]).unwrap();
    assert_eq!(offer["status"], "unavailable");
    assert!(!env.data.join("toolchains").exists());
    sample(
        "npm-conflict",
        json!({"requested":"8.19.4","actual":texts["observed"].trim(),
        "declaredVersion":npm["declaredVersion"],"declaredCompatibility":npm["declaredCompatibility"],
        "node":runtime["node"]["program"]["version"],"extraNodeInstalls":0,"lockfileVersion":fact["packageManager"]["npmLockVersion"]}),
    );
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn trusted_project_npm_runs_the_project_test_with_its_exact_declared_version() {
    let Some(local_npm) = std::env::var_os("PIARC_H11_PROJECT_NPM").map(PathBuf::from) else {
        eprintln!(
            "NOT RUN: provide a local public npm 10.9.4 distribution to copy into this checkout"
        );
        return;
    };
    let node = staged_node();
    let env = Env::new("h11-local-manager").await;
    settings(&env);
    run_python(
        Path::new(python()),
        &env.ws,
        &[
            "-I",
            "-c",
            "import shutil,sys;shutil.copytree(sys.argv[1],'node_modules/npm',symlinks=True)",
            local_npm.to_str().unwrap(),
        ],
    );
    std::fs::write(env.ws.join("package.json"),r#"{"engines":{"node":"24","npm":"10.9.4"},"packageManager":"npm@10.9.4","scripts":{"test":"node project-test.cjs"}}"#).unwrap();
    std::fs::write(env.ws.join("package-lock.json"), r#"{"lockfileVersion":3}"#).unwrap();
    std::fs::write(env.ws.join("project-test.cjs"),r"const assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path');const npm=fs.realpathSync(process.env.npm_execpath);assert.equal(npm,fs.realpathSync('node_modules/npm/bin/npm-cli.js'));assert.equal(require(path.join(path.dirname(npm),'../package.json')).version,'10.9.4');assert.equal(6 * 7,42);fs.writeFileSync('project-passed.txt',process.versions.node);").unwrap();
    let (core, events) = env.start(npm_config(&env, &node));
    let (_, card) = request(&env, &core, &events, "h11-npm-local").await;
    assert!(card.is_null());
    let requests = env.requests("h11-npm-local");
    let text = &requests.last().unwrap().body;
    assert!(
        text.contains("projectNpmEntry")
            && text.contains("incompatible")
            && text.contains("10.9.4"),
        "{text}"
    );
    assert_eq!(
        std::fs::read_to_string(env.ws.join("project-passed.txt")).unwrap(),
        "24.22.3"
    );
    assert!(!env.data.join("toolchains").exists());
    sample(
        "npm-project",
        json!({"commandNpm":"11.19.1","projectNpm":"10.9.4","npmExecpathMatched":true,"originalScriptPassed":true,"extraNodeInstalls":0}),
    );
    shutdown(core).await;
}
