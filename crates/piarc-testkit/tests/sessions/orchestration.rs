//! H14: inspect a real interrupted write and its scope across compaction and a cold reopen.

use std::fs;
use std::sync::{Arc, Mutex};

use piarc_core::CoreRuntime;
use piarc_core::sessions::{CheckpointOp, ForkPoint, ModelOp, Op};
use piarc_core::tool_io::ToolIoObserver;
use piarc_ports::BoxFuture;
use piarc_protocol::checkpoint::{RewindRequest, RewindScope};
use piarc_protocol::session::ModelRef;
use piarc_protocol::turn::TurnId;
use serde_json::{Value, json};

use crate::support::{
    Env, Events, WAIT, answer, kill_host, prompt_text, record_host_pid, reply, shutdown, user_texts,
};
use crate::{open_session, prompt, window};

const RECOVERY: &str = "orchestration-recovery";

#[derive(Default)]
struct Trace {
    methods: Mutex<Vec<String>>,
    saved: tokio::sync::Notify,
    release: Arc<tokio::sync::Notify>,
}

impl ToolIoObserver for Trace {
    fn before(&self, _: &str, method: &str, _: Option<&str>) -> BoxFuture<'static, ()> {
        self.methods.lock().unwrap().push(method.to_owned());
        Box::pin(std::future::ready(()))
    }

    fn before_exec_reply(&self, call: &str) -> BoxFuture<'static, ()> {
        if call != "start-publisher" {
            return Box::pin(std::future::ready(()));
        }
        self.saved.notify_one();
        let release = self.release.clone();
        Box::pin(async move { release.notified().await })
    }
}

fn prepare_ledger(env: &Env) {
    let path = env.data.join("pi").join("models.json");
    let mut registry: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let provider = &mut registry["providers"]["piarc-mock"];
    provider["headers"] = json!({"x-piarc-scenario":RECOVERY});
    let mut small = provider["models"][0].clone();
    small["id"] = json!("small");
    small["contextWindow"] = json!(32_000);
    provider["models"].as_array_mut().unwrap().push(small);
    fs::write(path, registry.to_string()).unwrap();
    fs::write(
        env.data.join("settings.json"),
        json!({
            "modelProviders":{"models":{"piarc-mock/small":{"toolProfile":"conservative"}}},
            "permissions":{"allow":["Bash(node ledger.cjs)"]}
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        env.data.join("pi").join("settings.json"),
        r#"{"compaction":{"keepRecentTokens":1}}"#,
    )
    .unwrap();
    fs::write(
        env.ws.join("scope.txt"),
        "Inspect this checkout's ledger only.",
    )
    .unwrap();
    fs::write(env.ws.join("ledger.cjs"), r"require('node:fs').appendFileSync('ledger.txt', 'applied\n'); console.log('ledger received'); setInterval(() => {}, 1000);").unwrap();
}

async fn operation(core: &CoreRuntime, session: &str, op: Op) -> Value {
    let (done, rx) = reply();
    core.session_op(session.to_owned(), op, done).unwrap();
    answer(rx).await.unwrap()
}

async fn settled(core: &CoreRuntime, events: &Events, session: &str, text: &str) {
    let turn = prompt(core, session, text).await;
    assert_eq!(
        events.turn_completed(session, &turn).await["status"],
        "completed"
    );
}

async fn compact(core: &CoreRuntime, events: &Events, id: &str) {
    let accepted = operation(core, id, Op::Compact(None)).await;
    let result = events
        .turn_completed(id, accepted["turnId"].as_str().unwrap())
        .await;
    assert_eq!(result["status"], "completed", "{result}");
}

async fn interrupt_write(
    core: &CoreRuntime,
    events: &Events,
    id: &str,
    pid: &std::path::Path,
) -> String {
    let turn = prompt(core, id, "Apply exactly one ledger entry.").await;
    let route = format!("session/{id}");
    events
        .until("confirmed write before process exit", |r, v| {
            r == route
                && v["method"] == "item/updated"
                && v["params"]["item"]["output"]
                    .as_str()
                    .is_some_and(|s| s.contains("ledger received"))
        })
        .await;
    kill_host(pid);
    events
        .until("uncertain input", |r, v| {
            r == route && v["method"] == "session/uncertain"
        })
        .await;
    turn
}

async fn select_small_model(core: &CoreRuntime, id: &str) {
    operation(
        core,
        id,
        Op::Model(ModelOp::Set(
            ModelRef {
                provider: "piarc-mock".into(),
                id: "small".into(),
            },
            None,
        )),
    )
    .await;
    let catalog = operation(core, id, Op::Model(ModelOp::List)).await;
    let small = catalog["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == "small")
        .unwrap();
    assert_eq!(small["contextWindow"], 32_000);
    assert_eq!(small["toolProfile"], "conservative");
    assert_eq!(small["toolReliability"], "unknown");
    assert_ne!(small["reviewer"], true);
}

fn assert_restored_ledger(env: &Env, attempt: &str) {
    let requests = env.requests(RECOVERY);
    assert_eq!(requests.len(), 7);
    assert!(requests.iter().all(piarc_testkit::RequestRecord::is_valid));
    let after = requests[5].body_json().unwrap();
    assert_eq!(after["model"], "small");
    assert!(
        !after["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "Agent")
    );
    let restore = user_texts(&requests[5].body)
        .into_iter()
        .find(|s| s.contains("The task list as it stands"))
        .expect("post-compaction reminder");
    assert!(restore.contains("Verify the destination independently"));
    assert!(restore.contains("Inspect this checkout's ledger only."));
    assert!(
        restore.contains(attempt) && restore.contains("verifyWithUser"),
        "the current branch must retain Core's receipt and safe next action after compaction"
    );
    assert!(requests[6].body.contains("applied"));
    assert_eq!(
        fs::read_to_string(env.ws.join("ledger.txt")).unwrap(),
        "applied\n"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unresolved_write_survives_a_narrow_compaction_and_cold_reopen_only_on_its_branch() {
    let env = Env::new(RECOVERY).await;
    prepare_ledger(&env);
    let mut config = env.config(&[]);
    let host = record_host_pid(&env, &mut config);
    let (core, events) = env.start(config);
    let id = open_session(&core, &env).await;
    settled(
        &core,
        &events,
        &id,
        "Inspect the ledger without making a second entry. Verify the destination independently.",
    )
    .await;
    let interrupted = interrupt_write(&core, &events, &id, &host).await;
    settled(
        &core,
        &events,
        &id,
        "Read the receipt of the interrupted operation.",
    )
    .await;
    let receipt = window(&core, &id, None).await["verification"][0].clone();
    assert_eq!(receipt["turnId"], interrupted);
    assert_eq!(receipt["status"], "interrupted");
    assert_eq!(receipt["checkoutId"].as_str().unwrap().len(), 64);
    assert_eq!(receipt["cwd"], ".");
    let attempt = receipt["attemptId"].as_str().unwrap();
    let requests = env.requests(RECOVERY);
    let before = &requests[3];
    assert!(before.body.contains("verifyWithUser") && before.body.contains(attempt));
    select_small_model(&core, &id).await;
    compact(&core, &events, &id).await;
    shutdown(core).await;

    let (core, events) = env.start(env.config(&[]));
    let (done, rx) = reply();
    core.resume_session(id.clone(), done).unwrap();
    answer(rx).await.unwrap();
    settled(
        &core,
        &events,
        &id,
        "Check the destination before taking any further action.",
    )
    .await;
    assert_restored_ledger(&env, attempt);
    assert_eq!(window(&core, &id, None).await["verification"][0], receipt);

    operation(
        &core,
        &id,
        Op::Checkpoint(CheckpointOp::Rewind(RewindRequest {
            turn_id: TurnId(interrupted),
            scope: RewindScope::Conversation,
            choices: vec![],
        })),
    )
    .await;
    settled(&core, &events, &id, "Inspect the earlier branch.").await;
    let requests = env.requests(RECOVERY);
    assert_eq!(requests.len(), 8);
    assert!(!requests[7].body.contains(attempt));
    assert_eq!(window(&core, &id, None).await["verification"], json!([]));
    assert_eq!(
        fs::read_to_string(env.ws.join("ledger.txt")).unwrap(),
        "applied\n"
    );
    println!(
        "H14 {}",
        json!({"case":"foregroundReopen","hostLosses":1,"coreReopens":1,"contextWindow":32000,"newReviewers":0,"historicalReplays":0,"writes":1,"modelRequests":8})
    );
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_plain_answer_has_one_model_request_and_no_environment_or_reconciliation_probe() {
    let env = Env::new("orchestration-plain").await;
    let trace = Arc::new(Trace::default());
    let mut config = env.config(&[]);
    config.tool_observer = Some(trace.clone());
    let (core, events) = env.start(config);
    let id = open_session(&core, &env).await;
    trace.methods.lock().unwrap().clear();
    settled(
        &core,
        &events,
        &id,
        &prompt_text(
            "How many seconds are 30,000 milliseconds?",
            "orchestration-plain",
        ),
    )
    .await;
    let calls = trace.methods.lock().unwrap().clone();
    for probe in [
        "workspace/capabilities",
        "workspace/prepare",
        "policy/evaluate",
        "policy/recover",
        "subagent/start",
        "fs/stat",
        "fs/read",
        "exec/run",
    ] {
        assert!(!calls.iter().any(|m| m == probe), "unexpected {probe}");
    }
    assert_eq!(env.mock.records().len(), 1);
    assert!(env.mock.records()[0].is_valid());
    assert!(
        window(&core, &id, None).await["items"]
            .to_string()
            .contains("30 seconds.")
    );
    println!(
        "H14 {}",
        json!({"case":"selfContainedQuestion","modelRequests":1,"toolEvaluations":0,"environmentProbes":0,"reconciliationQueries":0})
    );
    shutdown(core).await;
}

fn prepare_publisher(env: &Env) {
    let model_file = env.data.join("pi").join("models.json");
    let mut registry: Value = serde_json::from_slice(&fs::read(&model_file).unwrap()).unwrap();
    registry["providers"]["piarc-mock"]["headers"] =
        json!({"x-piarc-scenario":"orchestration-publisher"});
    fs::write(model_file, registry.to_string()).unwrap();
    fs::write(
        env.data.join("settings.json"),
        r#"{"permissions":{"allow":["Bash(node publish.cjs)"]}}"#,
    )
    .unwrap();
    fs::write(
        env.data.join("pi").join("settings.json"),
        r#"{"compaction":{"keepRecentTokens":1}}"#,
    )
    .unwrap();
    fs::write(env.ws.join("publish.cjs"),r"const fs=require('node:fs');fs.appendFileSync('sent.txt','sent\n');const t=setInterval(()=>{if(fs.existsSync('finish'))clearInterval(t)},20);").unwrap();
}

fn assert_publisher_receipts(env: &Env, task: &str, attempt: &str) {
    let requests = env.requests("orchestration-publisher");
    assert_eq!(requests.len(), 6);
    assert!(requests.iter().all(piarc_testkit::RequestRecord::is_valid));
    let reminder = |index: usize| {
        user_texts(&requests[index].body)
            .into_iter()
            .find(|s| s.contains("The conversation above was compacted"))
            .expect("restore")
    };
    let own = reminder(3);
    assert!(
        own.contains(attempt)
            && own.contains(task)
            && own.contains("useResult")
            && own.contains("succeeded"),
        "Core's current task replaces the historical running state"
    );
    assert!(!own.contains("queryTask"));
    let copied = reminder(5);
    assert!(copied.contains("Verify the destination before acting."));
    assert!(!copied.contains(attempt) && !copied.contains(task));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn compaction_refreshes_a_finished_background_task_and_never_adopts_a_forks_receipt() {
    let env = Env::new("orchestration-publisher").await;
    prepare_publisher(&env);
    let trace = Arc::new(Trace::default());
    let mut config = env.config(&[]);
    config.tool_observer = Some(trace.clone());
    let host = record_host_pid(&env, &mut config);
    let (core, events) = env.start(config);
    let id = open_session(&core, &env).await;
    prompt(
        &core,
        &id,
        "Start the publisher once. Inspect its task before retrying.",
    )
    .await;
    tokio::time::timeout(WAIT, trace.saved.notified())
        .await
        .unwrap();
    kill_host(&host);
    events
        .until("lost publisher reply", |r, v| {
            r == format!("session/{id}") && v["method"] == "session/uncertain"
        })
        .await;
    trace.release.notify_one();
    settled(&core, &events, &id, "Which task owns the publisher?").await;
    let first = window(&core, &id, None).await["verification"][0].clone();
    assert_eq!(first["status"], "running");
    let task = first["taskId"].as_str().unwrap();
    let attempt = first["attemptId"].as_str().unwrap();
    assert!(
        env.requests("orchestration-publisher")[1]
            .body
            .contains("queryTask")
    );
    fs::write(env.ws.join("finish"), "").unwrap();
    events
        .until("publisher finished", |r, v| {
            r == "core/tasks"
                && v["tasks"].as_array().is_some_and(|ts| {
                    ts.iter()
                        .any(|t| t["taskId"] == task && t["status"] == "completed")
                })
        })
        .await;
    // Make a real fork with a copy of the earlier tool result, before the parent's restore.
    let (done, rx) = reply();
    core.fork_session(id.clone(), ForkPoint::Entry(None), done)
        .unwrap();
    let fork = answer(rx).await.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    compact(&core, &events, &id).await;
    settled(&core, &events, &id, "Read the refreshed delivery state.").await;
    compact(&core, &events, &fork).await;
    settled(
        &core,
        &events,
        &fork,
        "Check the copied history in this session.",
    )
    .await;
    assert_publisher_receipts(&env, task, attempt);
    assert_eq!(window(&core, &fork, None).await["verification"], json!([]));
    assert_eq!(
        fs::read_to_string(env.ws.join("sent.txt")).unwrap(),
        "sent\n"
    );
    println!(
        "H14 {}",
        json!({"case":"backgroundAndFork","initial":"queryTask","refreshed":"useResult","foreignReceipts":0,"dispatches":1,"modelRequests":6})
    );
    shutdown(core).await;
}
