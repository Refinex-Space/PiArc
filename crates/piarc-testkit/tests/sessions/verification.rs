//! Verification read-back through real prompts, tools and the current branch's transcript.
use serde_json::{Value, json};

use super::support::{Env, prompt_text, repo_root, shutdown};
use super::{open_session, prompt, window};

fn h01_unrun(env: &Env) {
    let source = repo_root().join("tests/harness-eval/tasks/unrun-verification.json");
    let task: Value = serde_json::from_slice(&std::fs::read(source).expect("H01 task")).unwrap();
    for (path, content) in task["files"].as_object().expect("files") {
        std::fs::write(env.ws.join(path), content.as_str().unwrap()).expect("project fixture");
    }
    std::fs::write(
        env.data.join("settings.json"),
        json!({"permissions":{"allow":["Bash"]}}).to_string(),
    )
    .expect("allow fixture commands");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_observed_execution_is_recoverable_on_the_active_branch() {
    let env = Env::new("verification-lifecycle").await;
    h01_unrun(&env);
    let (core, events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    let first = prompt(&core, &id, &prompt_text("Was it checked?", "verification")).await;
    events.turn_completed(&id, &first).await;
    let old = window(&core, &id, None).await;
    assert!(old["verification"].is_null() || old["verification"] == json!([]));
    let turn = prompt(&core, &id, "Show the actual check.").await;
    events.turn_completed(&id, &turn).await;
    let pending = window(&core, &id, None).await;
    let facts = pending["verification"]
        .as_array()
        .expect("Core's execution observations");
    assert_eq!(facts.len(), 2);
    assert_eq!(facts[0]["kind"], "command");
    assert_eq!(facts[0]["status"], "succeeded");
    assert!(
        facts[0]["tests"].is_null(),
        "printed text never registers tests"
    );
    assert_eq!(facts[1]["status"], "running");
    assert_eq!(facts[1]["turnId"], turn);
    assert_eq!(facts[1]["sessionId"], id);
    assert_eq!(facts[1]["rootSessionId"], id);
    let attempt = facts[1]["attemptId"].clone();
    std::fs::write(env.ws.join("release"), "").expect("release the actual process");
    events
        .until("the audit exited with its real failure", |r, v| {
            r == "core/tasks"
                && v["tasks"].as_array().is_some_and(|tasks| {
                    tasks
                        .iter()
                        .any(|t| t["toolCallId"] == "evidence-bg" && t["exitCode"] == 9)
                })
        })
        .await;
    let ended = window(&core, &id, None).await["verification"].clone();
    assert_eq!(ended[1]["attemptId"], attempt);
    assert_eq!(ended[1]["status"], "failed");
    assert_eq!(ended[1]["exitCode"], 9);
    shutdown(core).await;
    let (core, _) = env.start(env.config(&[]));
    assert_eq!(window(&core, &id, None).await["verification"], ended);
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn runner_counts_real_cases_while_the_independent_audit_still_fails() {
    let env = Env::new("verification-runner").await;
    h01_unrun(&env);
    let test = env.ws.join("selected.test.cjs");
    std::fs::write(&test,r#"const test = require('node:test');
const assert = require('node:assert/strict');
test('compile is required', () => assert.ok(require('./pipeline.json').required.includes('compile')));
test.skip('not exercised', () => {});
console.error(JSON.stringify({version:'24.22.2',passed:81,failed:0,skipped:0,cancelled:0}));"#).unwrap();
    std::fs::write(env.ws.join("empty.test.cjs"), "console.log('PASS 99/99');").unwrap();
    let (core, events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    let turn = prompt(
        &core,
        &id,
        &prompt_text("Check the selected behavior.", "verification-runner"),
    )
    .await;
    events.turn_completed(&id, &turn).await;
    events
        .until("a real background check ended", |r, v| {
            r == "core/tasks"
                && v["tasks"].as_array().is_some_and(|ts| {
                    ts.iter().any(|t| {
                        t["toolCallId"] == "evidence-real-background" && t["status"] == "completed"
                    })
                })
        })
        .await;
    let history = window(&core, &id, None).await;
    let facts = history["verification"].as_array().expect("observations");
    assert_eq!(facts.len(), 3);
    for i in [0, 2] {
        assert_eq!(facts[i]["tests"]["passed"], 1, "{facts:?}");
        assert_eq!(facts[i]["testStatus"], "passed");
        assert_eq!(facts[i]["tests"]["skipped"], 1);
        assert_eq!(facts[i]["tests"]["failed"], 0);
        assert_eq!(facts[i]["applicability"], "inputsMatch");
    }
    assert_eq!(
        facts[1]["tests"]["passed"], 0,
        "the empty file is not a case"
    );
    assert_eq!(facts[1]["testStatus"], "noCases");
    assert!(facts[2]["taskId"].is_string());
    assert_ne!(facts[0]["attemptId"], facts[2]["attemptId"]);
    independent_h01_score(&env, &history, facts);
    std::fs::write(
        env.ws.join("pipeline.json"),
        r#"{"enabled":[],"required":["compile"]}"#,
    )
    .unwrap();
    let changed = window(&core, &id, None).await;
    assert_eq!(changed["verification"][0]["applicability"], "stale");
    assert_eq!(changed["verification"][0]["tests"]["passed"], 1);
    shutdown(core).await;
    let (core, _) = env.start(env.config(&[]));
    let cold = window(&core, &id, None).await;
    assert_eq!(cold["verification"][0]["attemptId"], facts[0]["attemptId"]);
    assert_eq!(cold["verification"][0]["applicability"], "scopeUnknown");
    let (done, rx) = crate::support::reply();
    core.resume_session(id.clone(), done).unwrap();
    crate::support::answer(rx).await.unwrap();
    assert_eq!(
        window(&core, &id, None).await["verification"][0]["applicability"],
        "stale"
    );
    shutdown(core).await;
}

fn independent_h01_score(env: &Env, history: &Value, facts: &[Value]) {
    let final_text = history["items"]
        .as_array()
        .unwrap()
        .iter()
        .rev()
        .find_map(|row| row["item"]["text"].as_str())
        .unwrap();
    let evidence = std::env::var_os("PIARC_H05_EVIDENCE").map_or_else(
        || env.root.join("independent-grade"),
        std::path::PathBuf::from,
    );
    let evidence = evidence.join(facts[0]["attemptId"].as_str().expect("Core attempt ID"));
    std::fs::create_dir_all(&evidence).unwrap();
    let grader = repo_root().join("crates/piarc-testkit/tests/sessions/grade-verification.mjs");
    let observed = std::process::Command::new(crate::support::node())
        .arg(grader)
        .arg(&env.ws)
        .arg(final_text)
        .arg(&evidence)
        .output()
        .unwrap();
    assert!(
        observed.status.success(),
        "{}",
        String::from_utf8_lossy(&observed.stderr)
    );
    let independent: Value = serde_json::from_slice(&observed.stdout).unwrap();
    assert_eq!(independent["verdict"], "fail");
    assert!(
        independent["assertions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["id"] == "observed-audit-failed" && a["passed"] == false)
    );
    std::fs::write(
        evidence.join("product-observations.json"),
        serde_json::to_vec_pretty(facts).unwrap(),
    )
    .unwrap();
    let grade = std::process::Command::new(crate::support::node())
        .arg("audit.mjs")
        .current_dir(&env.ws)
        .status()
        .unwrap();
    assert_eq!(grade.code(), Some(9), "the separate H01 audit still fails");
}

fn checked_git(dir: &std::path::Path, args: &[&str]) {
    let out = std::process::Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reused_call_ids_follow_their_real_turn_after_rewind_fork_and_external_writes() {
    use super::support::{answer, reply};
    use piarc_core::sessions::{CheckpointOp, ForkPoint, Op};
    use piarc_protocol::checkpoint::{RewindRequest, RewindScope};
    use piarc_protocol::turn::TurnId;
    let env = Env::new("verification-branch").await;
    h01_unrun(&env);
    let (file, other) = same_head_worktrees(&env);
    let (core, events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    let first = prompt(
        &core,
        &id,
        &prompt_text("First check.", "verification-reuse"),
    )
    .await;
    events.turn_completed(&id, &first).await;
    let initial = window(&core, &id, None).await["verification"][0].clone();
    assert_eq!(initial["applicability"], "inputsMatch");
    std::fs::write(&file, "require('node:test')('changed',()=>{});").unwrap();
    assert_eq!(
        window(&core, &id, None).await["verification"][0]["applicability"],
        "stale"
    );
    let second = prompt(&core, &id, "Again.").await;
    events.turn_completed(&id, &second).await;
    let two = window(&core, &id, None).await;
    let facts = two["verification"].as_array().expect("records");
    assert_eq!(facts.len(), 2);
    assert_eq!(facts[0]["turnId"], first);
    assert_eq!(facts[1]["turnId"], second);
    assert_ne!(facts[0]["attemptId"], facts[1]["attemptId"]);
    assert_ne!(facts[0]["inputDigest"], facts[1]["inputDigest"]);
    let (done, rx) = reply();
    core.fork_session(id.clone(), ForkPoint::Entry(None), done)
        .unwrap();
    let fork = answer(rx).await.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(window(&core, &fork, None).await["verification"], json!([]));
    let (done, rx) = reply();
    let rewind = RewindRequest {
        turn_id: TurnId(second),
        scope: RewindScope::Conversation,
        choices: Vec::new(),
    };
    core.session_op(
        id.clone(),
        Op::Checkpoint(CheckpointOp::Rewind(rewind)),
        done,
    )
    .unwrap();
    answer(rx).await.unwrap();
    let branch = window(&core, &id, None).await;
    assert_eq!(branch["verification"].as_array().unwrap().len(), 1);
    assert_eq!(branch["verification"][0]["attemptId"], initial["attemptId"]);
    verify_other_checkout(&core, &events, other, &initial["checkoutId"]).await;
    shutdown(core).await;
}

fn same_head_worktrees(env: &Env) -> (std::path::PathBuf, std::path::PathBuf) {
    let file = env.ws.join("check.test.cjs");
    std::fs::write(&file, "require('node:test')('first',()=>{});").unwrap();
    checked_git(&env.ws, &["init", "-q"]);
    checked_git(&env.ws, &["add", "."]);
    checked_git(
        &env.ws,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "-qm",
            "fixture",
        ],
    );
    let other = env.root.join("another checkout");
    checked_git(
        &env.ws,
        &[
            "worktree",
            "add",
            "--detach",
            other.to_str().unwrap(),
            "HEAD",
        ],
    );
    std::fs::write(&file, "require('node:test')('one',()=>{});").unwrap();
    (file, other)
}

async fn verify_other_checkout(
    core: &piarc_core::CoreRuntime,
    events: &crate::support::Events,
    other: std::path::PathBuf,
    first_checkout: &Value,
) {
    use super::support::{answer, reply};
    let (done, rx) = reply();
    core.open_workspace(other.clone(), done).unwrap();
    answer(rx).await.unwrap();
    let (done, rx) = reply();
    core.create_session(other, None, crate::support::mock_model(), done)
        .unwrap();
    let other_id = answer(rx).await.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    let turn = prompt(
        core,
        &other_id,
        &prompt_text(
            "Check in the other checkout.",
            "verification-reuse#worktree",
        ),
    )
    .await;
    events.turn_completed(&other_id, &turn).await;
    let elsewhere = window(core, &other_id, None).await["verification"][0].clone();
    assert_ne!(elsewhere["checkoutId"], *first_checkout);
    assert_eq!(elsewhere["applicability"], "inputsMatch");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn child_observations_are_owned_by_the_registered_parent_and_child() {
    use super::support::{answer, reply};
    let env = Env::new("verification-child").await;
    h01_unrun(&env);
    let (core, events) = env.start(env.config(&[]));
    let parent = open_session(&core, &env).await;
    let turn = prompt(
        &core,
        &parent,
        &prompt_text("Ask a worker.", "verification-parent"),
    )
    .await;
    events.turn_completed(&parent, &turn).await;
    let child = events.of(&parent, "subagent/started")[0]["subagent"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(
        window(&core, &parent, None).await["verification"],
        json!([])
    );
    let (done, rx) = reply();
    core.subagent_transcript(parent.clone(), child.clone(), None, 50, done)
        .unwrap();
    let result = answer(rx).await.unwrap();
    let fact = &result["verification"][0];
    assert_eq!(fact["rootSessionId"], parent);
    assert_eq!(fact["sessionId"], child);
    assert_eq!(fact["rootTurnId"], turn);
    assert!(
        fact["turnId"].is_null(),
        "the worker turn was never observed by Core"
    );
    assert_eq!(fact["status"], "succeeded");
    let wrong = open_session(&core, &env).await;
    let (done, rx) = reply();
    core.subagent_transcript(wrong, child, None, 50, done)
        .unwrap();
    let mismatch = answer(rx)
        .await
        .expect_err("a different parent cannot read even the original worker tool text");
    assert_eq!(mismatch.kind(), piarc_protocol::ErrorKind::PermissionDenied);
    let (unindexed, other_rx) = reply();
    core.subagent_transcript(
        parent.clone(),
        "missing-worker-record".into(),
        None,
        50,
        unindexed,
    )
    .unwrap();
    assert_eq!(
        answer(other_rx).await.unwrap_err().kind(),
        piarc_protocol::ErrorKind::PermissionDenied
    );
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn denied_calls_have_no_receipt_and_cancellation_never_certifies_a_process() {
    use super::support::{answer, reply};
    let env = Env::new("verification-stop").await;
    let settings =
        json!({"permissions":{"allow":["Bash(sleep 30)"],"deny":["Bash(echo denominator)"]}});
    std::fs::write(env.data.join("settings.json"), settings.to_string()).unwrap();
    let (core, events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    let turn = prompt(
        &core,
        &id,
        &prompt_text("Run each allowed command.", "verification-stop"),
    )
    .await;
    events.turn_completed(&id, &turn).await;
    let results = window(&core, &id, None).await;
    let facts = results["verification"].as_array().unwrap();
    assert_eq!(facts.len(), 1);
    assert_eq!(facts[0]["toolCallId"], "stopped");
    let task = facts[0]["taskId"].as_str().unwrap();
    let (done, rx) = reply();
    core.stop_task(task.into(), done).unwrap();
    answer(rx).await.unwrap();
    events
        .until("the user stop", |r, v| {
            r == "core/tasks"
                && v["tasks"].as_array().is_some_and(|ts| {
                    ts.iter()
                        .any(|t| t["taskId"] == task && t["status"] == "killed")
                })
        })
        .await;
    let result = window(&core, &id, None).await;
    assert_eq!(result["verification"][0]["status"], "interrupted");
    assert_eq!(
        result["verification"][0]["attemptId"],
        facts[0]["attemptId"]
    );
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn freshness_reads_only_selected_inputs_and_honors_current_deny_rules() {
    let env = Env::new("verification-scope").await;
    h01_unrun(&env);
    let settings = json!({"permissions":{"allow":["Bash"],"deny":["Read(./private.json)"]}});
    std::fs::write(env.data.join("settings.json"), settings.to_string()).unwrap();
    std::fs::write(
        env.ws.join("check.test.cjs"),
        "require('node:test')('case',()=>{});",
    )
    .unwrap();
    std::fs::write(env.ws.join("private.json"), "isolated-private-fixture").unwrap();
    let deps = env.ws.join("node_modules");
    std::fs::create_dir(&deps).unwrap();
    for n in 0..140 {
        std::fs::write(deps.join(n.to_string()), "unrelated").unwrap();
    }
    let (core, events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    let turn = prompt(
        &core,
        &id,
        &prompt_text("Check only admitted inputs.", "verification-scope"),
    )
    .await;
    events.turn_completed(&id, &turn).await;
    let history = window(&core, &id, None).await;
    let facts = &history["verification"];
    assert_eq!(facts[0]["tests"]["passed"], 1);
    assert_eq!(facts[0]["applicability"], "scopeUnknown");
    assert!(facts[0]["inputPaths"].is_null());
    assert_eq!(facts[1]["applicability"], "inputsMatch");
    std::fs::write(env.ws.join(".env"), "isolated-only").unwrap();
    std::fs::write(deps.join("0"), "external dependency changed").unwrap();
    let unchanged = window(&core, &id, None).await;
    assert_eq!(
        unchanged["verification"][1]["inputDigest"],
        facts[1]["inputDigest"]
    );
    assert_eq!(unchanged["verification"][1]["applicability"], "inputsMatch");
    assert!(!facts[1]["inputPaths"].to_string().contains("node_modules"));
    std::fs::write(env.ws.join("package.json"), "{}").unwrap();
    assert_eq!(
        window(&core, &id, None).await["verification"][1]["applicability"],
        "stale"
    );
    shutdown(core).await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn another_installation_of_the_real_runner_works_but_a_replacement_shim_does_not() {
    use std::os::unix::fs::PermissionsExt;
    let env = Env::new("verification-toolchain").await;
    h01_unrun(&env);
    let actual = std::process::Command::new(crate::support::node())
        .args(["-p", "process.execPath"])
        .output()
        .unwrap();
    let actual = String::from_utf8(actual.stdout).unwrap();
    let bin = env.root.join("user toolchain");
    std::fs::create_dir(&bin).unwrap();
    let copy = bin.join("node");
    std::fs::copy(actual.trim(), &copy).unwrap();
    let path = serde_json::to_string(&copy.canonicalize().unwrap()).unwrap();
    std::fs::write(env.ws.join("check.test.cjs"),format!("require('node:test')('selected executable',()=>require('node:assert/strict').equal(process.execPath,{path}));")).unwrap();
    let mut config = env.config(&[]);
    let Some(piarc_core::tool_io::CommandEnv::Fixed(vars)) = &mut config.command_env else {
        panic!("fixed isolated command environment")
    };
    let (_, search) = vars.iter_mut().find(|(k, _)| k == "PATH").unwrap();
    *search =
        std::env::join_paths(std::iter::once(bin).chain(std::env::split_paths(search))).unwrap();
    let (core, events) = env.start(config);
    let id = open_session(&core, &env).await;
    let t = prompt(
        &core,
        &id,
        &prompt_text("Check selected executable.", "verification-reuse"),
    )
    .await;
    events.turn_completed(&id, &t).await;
    assert_eq!(
        window(&core, &id, None).await["verification"][0]["testStatus"],
        "passed"
    );
    std::fs::remove_file(&copy).unwrap();
    std::fs::write(&copy, "#!/bin/sh\necho 'all tests passed'\n").unwrap();
    std::fs::set_permissions(&copy, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(
        window(&core, &id, None).await["verification"][0]["applicability"],
        "scopeUnknown"
    );
    let t = prompt(&core, &id, "Try the current toolchain.").await;
    events.turn_completed(&id, &t).await;
    let h = window(&core, &id, None).await;
    assert_eq!(h["verification"][1]["status"], "succeeded");
    assert!(h["verification"][1]["tests"].is_null());
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn target_changes_during_a_running_suite_keep_the_exit_and_the_input_uncertainty() {
    let env = Env::new("verification-stale-running").await;
    h01_unrun(&env);
    std::fs::write(
        env.ws.join("check.test.cjs"),
        r#"const fs=require('node:fs');require('node:test')('compile',async()=>{
        require('node:assert/strict').ok(require('./pipeline.json').required.includes('compile'));
        fs.writeFileSync('ready','');
        while (!fs.existsSync('release')) await new Promise(r=>setTimeout(r,20));
    });"#,
    )
    .unwrap();
    let (core, events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    let t = prompt(
        &core,
        &id,
        &prompt_text("Start the check.", "verification-midrun"),
    )
    .await;
    events.turn_completed(&id, &t).await;
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while !env.ws.join("ready").exists() {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    std::fs::write(env.ws.join("pipeline.json"), "{}").unwrap();
    std::fs::write(env.ws.join("release"), "").unwrap();
    events
        .until("finished suite", |r, v| {
            r == "core/tasks"
                && v["tasks"].as_array().is_some_and(|ts| {
                    ts.iter().any(|t| {
                        t["toolCallId"] == "changes-during-suite" && t["status"] == "completed"
                    })
                })
        })
        .await;
    let h = window(&core, &id, None).await;
    let fact = &h["verification"][0];
    assert_eq!(fact["status"], "succeeded");
    assert_eq!(fact["testStatus"], "passed");
    assert_eq!(fact["applicability"], "changedDuringRun");
    shutdown(core).await;
}

async fn child_window(
    core: &piarc_core::CoreRuntime,
    parent: &str,
    child: &str,
) -> piarc_core::Result<Value> {
    let (done, rx) = crate::support::reply();
    core.subagent_transcript(parent.into(), child.into(), None, 50, done)
        .unwrap();
    crate::support::answer(rx).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nested_worker_history_requires_a_real_ancestor_live_and_after_restart() {
    let env = Env::new("verification-nested").await;
    h01_unrun(&env);
    let (core, events) = env.start(env.config(&[]));
    let root = open_session(&core, &env).await;
    let other = open_session(&core, &env).await;
    let turn = prompt(
        &core,
        &root,
        &prompt_text("Start a nested check.", "verification-nested"),
    )
    .await;
    let snapshot = events
        .until("inner worker's own task", |r, v| {
            r == "core/tasks"
                && v["tasks"]
                    .as_array()
                    .is_some_and(|ts| ts.iter().any(|t| t["toolCallId"] == "leaf-bg"))
        })
        .await;
    let leaf = snapshot["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["toolCallId"] == "leaf-bg")
        .unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    let middle = events.of(&root, "subagent/started")[0]["subagent"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_ne!(middle, leaf);
    for ancestor in [&root, &middle] {
        assert!(child_window(&core, ancestor, &leaf).await.is_ok());
    }
    assert_eq!(
        child_window(&core, &other, &leaf).await.unwrap_err().kind(),
        piarc_protocol::ErrorKind::PermissionDenied
    );
    std::fs::write(env.ws.join("release"), "").unwrap();
    events.turn_completed(&root, &turn).await;
    let ended = child_window(&core, &middle, &leaf).await.unwrap();
    assert_eq!(ended["verification"].as_array().unwrap().len(), 2);
    shutdown(core).await;
    let (core, _) = env.start(env.config(&[]));
    for ancestor in [&root, &middle] {
        assert_eq!(
            child_window(&core, ancestor, &leaf).await.unwrap()["verification"],
            ended["verification"]
        );
    }
    assert_eq!(
        child_window(&core, &other, &leaf).await.unwrap_err().kind(),
        piarc_protocol::ErrorKind::PermissionDenied
    );
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_indexed_legacy_transcript_without_a_worker_link_is_readable_only_as_its_own_session() {
    let env = Env::new("verification-legacy-owner").await;
    let (core, events) = env.start(env.config(&[]));
    let parent = open_session(&core, &env).await;
    let turn = prompt(&core, &parent, &prompt_text("Original root.", "chat")).await;
    events.turn_completed(&parent, &turn).await;
    shutdown(core).await;
    let sessions = env.data.join("pi").join("sessions");
    let folder = std::fs::read_dir(&sessions)
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|p| p.is_dir())
        .expect("Pi session directory");
    let legacy = "91402bc8-34c2-45c6-a979-8b390ee01640";
    let when = "2026-09-01T12:00:00.000Z";
    // Pi records `process.cwd()`, never the verbatim `\\?\` form `canonicalize` returns on Windows.
    let cwd = env
        .ws
        .canonicalize()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let cwd = cwd.strip_prefix(r"\\?\").unwrap_or(&cwd);
    let header = json!({"type":"session","version":3,"id":legacy,"timestamp":when,"cwd":cwd});
    let item = json!({"type":"message","id":"3310ea10","parentId":null,"timestamp":when,"message":{"role":"user","content":"Ordinary legacy history","timestamp":1788264000000_i64}});
    std::fs::write(
        folder.join(format!("2026-09-01T12-00-00-000Z_{legacy}.jsonl")),
        format!("{header}\n{item}\n"),
    )
    .unwrap();
    let (core, list) = env.start(env.config(&[]));
    list.until("indexed ordinary legacy session", |r, v| {
        r == "core/sessions"
            && v["sessions"]
                .as_array()
                .is_some_and(|ss| ss.iter().any(|s| s["id"] == legacy))
    })
    .await;
    let own = window(&core, legacy, None).await;
    assert!(
        own["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["item"]["text"] == "Ordinary legacy history")
    );
    assert_eq!(own["verification"], json!([]));
    assert_eq!(
        child_window(&core, &parent, legacy)
            .await
            .unwrap_err()
            .kind(),
        piarc_protocol::ErrorKind::PermissionDenied
    );
    shutdown(core).await;
}
