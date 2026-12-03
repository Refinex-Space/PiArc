//! Recovery through the real Host, the Core execution path and two callers of the session API.
use piarc_core::composer::UserInput;
use piarc_core::sessions::Op;
use piarc_core::tool_io::ToolIoObserver;
use piarc_ports::BoxFuture;
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::sync::Notify;

use super::support::{Env, WAIT, answer, kill_host, prompt_text, record_host_pid, reply, shutdown};
use super::{open_session, prompt, window};

#[derive(Default)]
struct Fault {
    probes: AtomicUsize,
    failures: usize,
    saved: Notify,
    release: Arc<Notify>,
}
impl ToolIoObserver for Fault {
    fn before(&self, _: &str, _: &str, _: Option<&str>) -> BoxFuture<'static, ()> {
        Box::pin(std::future::ready(()))
    }
    fn stat_error(&self, call: &str) -> Option<std::io::ErrorKind> {
        if !call.starts_with("sample-") {
            return None;
        }
        let n = self.probes.fetch_add(1, Ordering::SeqCst);
        (n < self.failures).then_some(std::io::ErrorKind::ResourceBusy)
    }
    fn before_exec_reply(&self, call: &str) -> BoxFuture<'static, ()> {
        if call != "counted-write" {
            return Box::pin(std::future::ready(()));
        }
        self.saved.notify_one();
        let release = self.release.clone();
        Box::pin(async move { release.notified().await })
    }
}

fn observation(case: &str, result: Value) {
    println!("H06 {}", json!({"case":case,"result":result}));
}

async fn keyed(core: &piarc_core::CoreRuntime, id: &str, text: &str) -> piarc_core::Result<Value> {
    let mut input = UserInput::text(text);
    input.request_id = Some("original-user-operation".into());
    let (send, rx) = reply();
    core.session_op(id.into(), Op::Prompt(input), send)
        .expect("send");
    answer(rx).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_transient_read_recovers_without_another_model_round() {
    let env = Env::new("recovery-read").await;
    std::fs::write(env.ws.join("sample.txt"), "actual-file-observation").unwrap();
    let fault = Arc::new(Fault {
        failures: 1,
        ..Fault::default()
    });
    let mut config = env.config(&[]);
    config.tool_observer = Some(fault.clone());
    let (core, events) = env.start(config);
    let id = open_session(&core, &env).await;
    let turn = prompt(
        &core,
        &id,
        &prompt_text("Read the sample.", "recovery-read"),
    )
    .await;
    events.turn_completed(&id, &turn).await;
    let requests = env.requests("recovery-read");
    assert_eq!(requests.len(), 2);
    assert_eq!(
        fault.probes.load(Ordering::SeqCst),
        2,
        "one transient failure, then an actual stat"
    );
    assert!(requests[1].body.contains("actual-file-observation"));
    assert!(
        requests[1].body.contains("recovered"),
        "model sees the recovery"
    );
    observation(
        "transientRead",
        json!({"attempts":fault.probes.load(Ordering::SeqCst),"modelRequests":requests.len(),"fileReachedModel":requests[1].body.contains("actual-file-observation")}),
    );
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn saved_write_with_lost_reply_reconciles_after_host_and_core_restart() {
    let env = Env::new("recovery-write").await;
    std::fs::write(
        env.data.join("settings.json"),
        r#"{"permissions":{"allow":["Bash"]}}"#,
    )
    .unwrap();
    std::fs::write(
        env.ws.join("count.cjs"),
        "require('node:fs').appendFileSync('counter.txt', 'applied\\n')",
    )
    .unwrap();
    let fault = Arc::new(Fault::default());
    let mut config = env.config(&[]);
    config.tool_observer = Some(fault.clone());
    let pid = record_host_pid(&env, &mut config);
    let (core, events) = env.start(config);
    let id = open_session(&core, &env).await;
    let text = prompt_text("Apply the counted change once.", "recovery-write");
    let original = keyed(&core, &id, &text).await.unwrap();
    tokio::time::timeout(WAIT, fault.saved.notified())
        .await
        .unwrap_or_else(|_| panic!("command not saved: {:?}", events.of(&id, "item/completed")));
    let count = || {
        std::fs::read_to_string(env.ws.join("counter.txt"))
            .unwrap()
            .lines()
            .count()
    };
    assert_eq!(count(), 1);
    kill_host(&pid);
    events
        .until("uncertain prompt", |r, v| {
            r == format!("session/{id}") && v["method"] == "session/uncertain"
        })
        .await;
    fault.release.notify_one();
    let (left, right) = tokio::join!(keyed(&core, &id, &text), keyed(&core, &id, &text));
    for answer in [left, right] {
        let error = answer.expect_err("both windows receive the original uncertainty");
        assert_eq!(error.kind(), piarc_protocol::ErrorKind::Uncertain);
        assert_eq!(
            error.to_error_object().data.details.unwrap()["turnId"],
            original["turnId"]
        );
    }
    assert_eq!(
        count(),
        1,
        "resuming either window queries the original delivery"
    );
    let history = window(&core, &id, None).await;
    let rows = history["verification"]
        .as_array()
        .expect("known Core receipt despite missing Host result");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["status"], "succeeded");
    assert_eq!(rows[0]["exitCode"], 0);
    shutdown(core).await;
    let (core, _) = env.start(env.config(&[]));
    let (send, rx) = reply();
    core.resume_session(id.clone(), send).unwrap();
    answer(rx).await.unwrap();
    let duplicate = keyed(&core, &id, &text)
        .await
        .expect_err("old input remains uncertain");
    assert_eq!(
        duplicate.to_error_object().data.details.unwrap()["turnId"],
        original["turnId"]
    );
    assert_eq!(count(), 1);
    assert_eq!(env.requests("recovery-write").len(), 1);
    assert_eq!(window(&core, &id, None).await["verification"], json!(rows));
    observation(
        "lostWrite",
        json!({"effects":count(),"modelRequests":env.requests("recovery-write").len(),"receiptStatus":rows[0]["status"],"reentered":duplicate.kind(),"exitCode":rows[0]["exitCode"]}),
    );
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bounded_read_stops_rephrased_calls_and_accepts_changed_user_input() {
    let env = Env::new("recovery-read-stop").await;
    std::fs::write(env.ws.join("sample.txt"), "before").unwrap();
    let fault = Arc::new(Fault {
        failures: 3,
        ..Fault::default()
    });
    let mut config = env.config(&[]);
    config.tool_observer = Some(fault.clone());
    let (core, events) = env.start(config);
    let id = open_session(&core, &env).await;
    let t = prompt(
        &core,
        &id,
        &prompt_text("Inspect sample once.", "recovery-read-stop"),
    )
    .await;
    assert_eq!(
        events.turn_completed(&id, &t).await["status"],
        "interrupted"
    );
    let requests = env.requests("recovery-read-stop");
    assert_eq!(requests.len(), 2);
    for request in &requests[1..] {
        assert!(request.body.contains("noProgress"), "model gets the stop");
    }
    assert_eq!(
        fault.probes.load(Ordering::SeqCst),
        3,
        "the second call did not restart the budget"
    );
    std::fs::write(env.ws.join("sample.txt"), "changed-file-state").unwrap();
    let next = prompt(&core, &id, "The target changed. Inspect it now.").await;
    events.turn_completed(&id, &next).await;
    assert_eq!(fault.probes.load(Ordering::SeqCst), 4);
    assert!(
        env.requests("recovery-read-stop")
            .last()
            .unwrap()
            .body
            .contains("changed-file-state")
    );
    observation(
        "readStopAndChange",
        json!({"stoppedModelRequests":requests.len(),"totalAttemptsAfterNewUserInput":fault.probes.load(Ordering::SeqCst),"totalModelRequests":env.requests("recovery-read-stop").len()}),
    );
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unchanged_red_tests_require_changed_evidence_then_may_run_in_the_same_turn() {
    let env = Env::new("recovery-red-change").await;
    std::fs::write(
        env.data.join("settings.json"),
        r#"{"permissions":{"allow":["Bash"]}}"#,
    )
    .unwrap();
    assert!(
        std::process::Command::new("git")
            .arg("init")
            .current_dir(&env.ws)
            .status()
            .unwrap()
            .success()
    );
    std::fs::write(env.ws.join("flag.txt"), "red").unwrap();
    std::fs::write(
        env.ws.join("fix.cjs"),
        "require('node:fs').writeFileSync('flag.txt','green')",
    )
    .unwrap();
    std::fs::write(env.ws.join("sample.test.cjs"),r"const fs=require('node:fs'); fs.appendFileSync('runs','run\n'); require('node:test')('selected case',()=>require('node:assert/strict').equal(fs.readFileSync('flag.txt','utf8'),'green'));").unwrap();
    let (core, events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    let t = prompt(
        &core,
        &id,
        &prompt_text("Check, fix, then recheck.", "recovery-red-change"),
    )
    .await;
    events.turn_completed(&id, &t).await;
    assert_eq!(
        std::fs::read_to_string(env.ws.join("runs"))
            .unwrap()
            .lines()
            .count(),
        2
    );
    let facts = window(&core, &id, None).await;
    let tests: Vec<_> = facts["verification"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|f| f["testStatus"].as_str())
        .collect();
    assert_eq!(tests, ["failed", "passed"]);
    assert!(
        env.requests("recovery-red-change")[2]
            .body
            .contains("noProgress")
    );
    observation(
        "changedTestInput",
        json!({"actualTestProcesses":std::fs::read_to_string(env.ws.join("runs")).unwrap().lines().count(),"outcomes":tests,"modelRequests":env.requests("recovery-red-change").len()}),
    );
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refusal_stops_renamed_calls_until_a_new_user_turn_and_new_approval() {
    use super::permissions::{allow, pending};
    use piarc_protocol::policy::ApprovalDecision;
    let env = Env::new("recovery-denial").await;
    std::fs::write(
        env.ws.join("count.cjs"),
        "require('node:fs').appendFileSync('counter','yes\\n')",
    )
    .unwrap();
    let (core, events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    let first = prompt(
        &core,
        &id,
        &prompt_text("Run the local counter.", "recovery-denial"),
    )
    .await;
    let (prior, _) = pending(&events, &id).await;
    let mut no = allow(&prior);
    no.decision = ApprovalDecision::Deny;
    let (send, rx) = reply();
    core.answer_approval(no, send).unwrap();
    answer(rx).await.unwrap();
    assert_eq!(
        events.turn_completed(&id, &first).await["status"],
        "interrupted"
    );
    assert!(!env.ws.join("counter").exists());
    assert_eq!(env.requests("recovery-denial").len(), 2);
    let next = prompt(&core, &id, "I now want to run the counter. Ask me again.").await;
    let card = events
        .until("a fresh approval", |r, v| {
            r == "core/sessions"
                && v["sessions"].as_array().is_some_and(|ss| {
                    ss.iter().any(|s| {
                        s["id"] == id
                            && s["approvals"].as_array().is_some_and(|aa| {
                                aa.iter().any(|a| {
                                    a["requestId"]
                                        .as_str()
                                        .is_some_and(|k| k != prior.request_id)
                                })
                            })
                    })
                })
        })
        .await;
    let card = card["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == id)
        .unwrap()["approvals"][0]
        .clone();
    let (send, rx) = reply();
    core.answer_approval(allow(&serde_json::from_value(card).unwrap()), send)
        .unwrap();
    answer(rx).await.unwrap();
    events.turn_completed(&id, &next).await;
    assert_eq!(
        std::fs::read_to_string(env.ws.join("counter"))
            .unwrap()
            .lines()
            .count(),
        1
    );
    observation(
        "denialAndNewApproval",
        json!({"modelRequests":env.requests("recovery-denial").len(),"effectsAfterFreshApproval":std::fs::read_to_string(env.ws.join("counter")).unwrap().lines().count()}),
    );
    shutdown(core).await;
}

struct ProbeClock {
    manual: Arc<piarc_core::clock::ManualClock>,
    retry: Notify,
}
impl piarc_ports::Clock for ProbeClock {
    fn now(&self) -> std::time::Instant {
        self.manual.now()
    }
    fn sleep(&self, delay: std::time::Duration) -> BoxFuture<'static, ()> {
        let waiting = self.manual.sleep(delay);
        if delay == std::time::Duration::from_millis(25) {
            self.retry.notify_one();
        }
        waiting
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancelling_or_expiring_the_read_budget_during_backoff_prevents_another_probe() {
    use std::time::Duration;
    for cancel in [true, false] {
        let env = Env::new(if cancel {
            "recovery-cancel"
        } else {
            "recovery-deadline"
        })
        .await;
        std::fs::write(env.ws.join("sample.txt"), "unchanged").unwrap();
        let fault = Arc::new(Fault {
            failures: usize::MAX,
            ..Fault::default()
        });
        let clock = Arc::new(ProbeClock {
            manual: piarc_core::clock::ManualClock::new(),
            retry: Notify::new(),
        });
        let mut config = env.config(&[]);
        config.sessions.clock = clock.clone();
        config.tool_observer = Some(fault.clone());
        let (core, events) = env.start(config);
        let id = open_session(&core, &env).await;
        let t = prompt(
            &core,
            &id,
            &prompt_text("Probe the sample.", "recovery-read"),
        )
        .await;
        tokio::time::timeout(WAIT, clock.retry.notified())
            .await
            .expect("registered backoff");
        if cancel {
            let (send, rx) = reply();
            core.session_op(id.clone(), Op::Abort, send).unwrap();
            answer(rx).await.unwrap();
        }
        clock.manual.advance(Duration::from_millis(251));
        let result = events.turn_completed(&id, &t).await;
        if cancel {
            assert_eq!(result["status"], "interrupted");
            assert_eq!(env.requests("recovery-read").len(), 1);
        } else {
            assert_eq!(result["status"], "completed");
            assert!(env.requests("recovery-read")[1].body.contains("noProgress"));
        }
        assert_eq!(fault.probes.load(Ordering::SeqCst), 1);
        observation(
            if cancel {
                "cancelledProbe"
            } else {
                "expiredProbe"
            },
            json!({"turnStatus":result["status"],"attempts":fault.probes.load(Ordering::SeqCst),"modelRequests":env.requests("recovery-read").len()}),
        );
        shutdown(core).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn lost_background_receipt_queries_the_live_core_task_before_and_after_completion() {
    let env = Env::new("recovery-background").await;
    std::fs::write(
        env.data.join("settings.json"),
        r#"{"permissions":{"allow":["Bash"]}}"#,
    )
    .unwrap();
    std::fs::write(env.ws.join("background.cjs"),r"const fs=require('node:fs');fs.appendFileSync('runs','run\n');const t=setInterval(()=>{if(fs.existsSync('release'))clearInterval(t)},20);").unwrap();
    let fault = Arc::new(Fault::default());
    let mut config = env.config(&[]);
    config.tool_observer = Some(fault.clone());
    let host = record_host_pid(&env, &mut config);
    let (core, events) = env.start(config);
    let id = open_session(&core, &env).await;
    keyed(
        &core,
        &id,
        &prompt_text("Start the counted task.", "recovery-background"),
    )
    .await
    .unwrap();
    tokio::time::timeout(WAIT, fault.saved.notified())
        .await
        .unwrap();
    kill_host(&host);
    events
        .until("lost input", |r, v| {
            r == format!("session/{id}") && v["method"] == "session/uncertain"
        })
        .await;
    fault.release.notify_one();
    let before = window(&core, &id, None).await;
    let rows = before["verification"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    let reference = &rows[0]["attemptId"];
    let task = &rows[0]["taskId"];
    assert_eq!(rows[0]["status"], "running");
    let next = prompt(&core, &id, "What does Core know?").await;
    events.turn_completed(&id, &next).await;
    let req = env.requests("recovery-background");
    assert_eq!(req.len(), 2);
    assert!(req[1].body.contains("queryTask"));
    assert!(req[1].body.contains(task.as_str().unwrap()));
    std::fs::write(env.ws.join("release"), "").unwrap();
    events
        .until("existing background termination", |r, v| {
            r == "core/tasks"
                && v["tasks"].as_array().is_some_and(|ts| {
                    ts.iter()
                        .any(|t| t["taskId"] == *task && t["status"] == "completed")
                })
        })
        .await;
    let after = window(&core, &id, None).await;
    assert_eq!(after["verification"][0]["attemptId"], *reference);
    assert_eq!(after["verification"][0]["status"], "succeeded");
    assert_eq!(
        std::fs::read_to_string(env.ws.join("runs"))
            .unwrap()
            .lines()
            .count(),
        1
    );
    observation(
        "backgroundReceipt",
        json!({"before":rows[0]["status"],"after":after["verification"][0]["status"],"sameAttempt":after["verification"][0]["attemptId"]==*reference,"modelRequests":req.len(),"effects":std::fs::read_to_string(env.ws.join("runs")).unwrap().lines().count()}),
    );
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_missing_project_program_requests_an_environment_check_without_running_again() {
    let env = Env::new("recovery-missing").await;
    std::fs::write(
        env.data.join("settings.json"),
        r#"{"permissions":{"allow":["Bash"]}}"#,
    )
    .unwrap();
    let (core, events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    let t = prompt(
        &core,
        &id,
        &prompt_text("Run the local project program.", "recovery-missing-command"),
    )
    .await;
    events.turn_completed(&id, &t).await;
    let req = env.requests("recovery-missing-command");
    assert_eq!(req.len(), 2);
    assert!(req[1].body.contains("programLookupRequired"));
    let history = window(&core, &id, None).await;
    let rows = history["verification"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["exitCode"], 127);
    observation(
        "missingProgram",
        json!({"exitCode":rows[0]["exitCode"],"dispatches":rows.len(),"modelRequests":req.len()}),
    );
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_terminal_dispatch_receives_a_queryable_task_without_certifying_test_cases() {
    let env = Env::new("recovery-terminal").await;
    std::fs::write(
        env.data.join("settings.json"),
        r#"{"permissions":{"allow":["Bash"]}}"#,
    )
    .unwrap();
    let (core, events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    let t = prompt(
        &core,
        &id,
        &prompt_text("Open a probe terminal.", "recovery-terminal"),
    )
    .await;
    events.turn_completed(&id, &t).await;
    let history = window(&core, &id, None).await;
    let rows = history["verification"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["status"], "running");
    assert!(rows[0]["taskId"].as_str().unwrap().starts_with("bg-"));
    assert!(rows[0]["tests"].is_null());
    observation(
        "terminalTask",
        json!({"status":rows[0]["status"],"dispatches":rows.len(),"modelRequests":env.requests("recovery-terminal").len()}),
    );
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_foreground_write_which_loses_its_owner_before_process_exit_requires_inspection() {
    let env = Env::new("recovery-inflight").await;
    std::fs::write(
        env.data.join("settings.json"),
        r#"{"permissions":{"allow":["Bash"]}}"#,
    )
    .unwrap();
    std::fs::write(env.ws.join("inflight.cjs"),r"require('node:fs').appendFileSync('counter','once\n');console.log('effect already applied');setInterval(()=>{},1000);").unwrap();
    let mut config = env.config(&[]);
    let host = record_host_pid(&env, &mut config);
    let (core, events) = env.start(config);
    let id = open_session(&core, &env).await;
    let input = prompt_text("Apply the local effect once.", "recovery-inflight");
    keyed(&core, &id, &input).await.unwrap();
    events
        .until("effect before process exit", |r, v| {
            r == format!("session/{id}")
                && v["method"] == "item/updated"
                && v["params"]["item"]["output"]
                    .as_str()
                    .is_some_and(|s| s.contains("effect already applied"))
        })
        .await;
    kill_host(&host);
    events
        .until("lost acknowledged input", |r, v| {
            r == format!("session/{id}") && v["method"] == "session/uncertain"
        })
        .await;
    assert_eq!(
        keyed(&core, &id, &input).await.unwrap_err().kind(),
        piarc_protocol::ErrorKind::Uncertain
    );
    let next = prompt(&core, &id, "Read the prior observation.").await;
    events.turn_completed(&id, &next).await;
    let req = env.requests("recovery-inflight");
    assert_eq!(req.len(), 2);
    assert!(req[1].body.contains("verifyWithUser"));
    let history = window(&core, &id, None).await;
    let row = &history["verification"][0];
    assert_eq!(row["status"], "interrupted");
    let effects = std::fs::read_to_string(env.ws.join("counter"))
        .unwrap()
        .lines()
        .count();
    assert_eq!(effects, 1);
    observation(
        "lostBeforeProcessExit",
        json!({"effects":effects,"modelRequests":req.len(),"status":row["status"],"requiresInspection":req[1].body.contains("verifyWithUser")}),
    );
    shutdown(core).await;
}
