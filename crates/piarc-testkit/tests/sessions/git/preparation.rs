//! Scoped preparation with the real Host, UI-equivalent decision channel and Git.
use super::{config, git, open, run_git, trust};
use crate::support::{Env, Events, prompt_text, shutdown};
use piarc_core::CoreRuntime;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;

/// Export real observations without temporary roots, account paths or opaque identifiers.
fn receipt_sample(name: &str, value: &Value) {
    let Some(directory) = std::env::var_os("PIARC_H09_EVIDENCE") else {
        return;
    };
    let facts = json!({"action":value["action"],"status":value["status"],"attemptRecorded":value["attemptId"].is_string(),
        "sameTopLevel":value["topLevel"].is_string() && value["topLevel"]==value["directory"],
        "dirty":value["dirty"],"call":value["toolCallId"],"fingerprintBytes":value["fingerprint"].as_str().map(|s|s.len()/2)});
    std::fs::write(
        std::path::PathBuf::from(directory).join(format!("receipt-{name}.json")),
        serde_json::to_vec_pretty(&facts).unwrap(),
    )
    .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn h09_proposal_only_writes_after_idle_consent_and_wakes_the_original_session() {
    let env = Env::new("h09-native-consent").await;
    std::fs::write(env.ws.join("draft.txt"), "my untracked draft").unwrap();
    let home = env.root.join("home");
    let template = home.join("repository template");
    std::fs::create_dir_all(&template).unwrap();
    std::fs::write(template.join("would-have-been-installed"), "fixture").unwrap();
    let settings = format!(
        "[init]\n    templateDir = {}\n[core]\n    hooksPath = project-hooks\n",
        template.to_string_lossy().replace('\\', "/")
    );
    std::fs::write(home.join(".gitconfig"), &settings).unwrap();
    let (core, events) = env.start(config(&env));
    let id = open(&core, &env).await;
    trust(&core, &env.ws).await;
    let turn = crate::prompt(&core, &id, &prompt_text("Track this draft.", "h09-prepare")).await;
    events.turn_completed(&id, &turn).await;
    assert!(!env.ws.join(".git").exists());
    let card = git(&core, &id, json!({"op":"preparation"})).await;
    let plan = &card["result"];
    assert_eq!(plan["status"], "pending", "{card}");
    let answer = json!({"op":"decidePreparation","id":plan["id"],"fingerprint":plan["fingerprint"],"decision":"approve"});
    let created = git(&core, &id, answer.clone()).await;
    assert_eq!(created["result"]["status"], "succeeded", "{created}");
    receipt_sample("success", &created["result"]);
    assert_eq!(
        std::fs::canonicalize(created["result"]["topLevel"].as_str().unwrap()).unwrap(),
        std::fs::canonicalize(&env.ws).unwrap()
    );
    assert_eq!(created["result"]["dirty"], true);
    assert_eq!(
        std::fs::read_to_string(env.ws.join("draft.txt")).unwrap(),
        "my untracked draft"
    );
    assert!(env.ws.join(".git/HEAD").is_file());
    assert!(!env.ws.join(".git/would-have-been-installed").exists());
    assert_eq!(
        std::fs::read_to_string(home.join(".gitconfig")).unwrap(),
        settings
    );
    let again = git(&core, &id, answer).await;
    assert_eq!(
        again["result"]["attemptId"], created["result"]["attemptId"],
        "{again}"
    );
    events
        .wait("a receipt reaches the original model", |_| {
            env.requests("h09-prepare")
                .iter()
                .any(|r| r.body.to_string().contains("preparationResult"))
        })
        .await;
    let page = crate::window(&core, &id, None).await;
    assert!(page["verification"].as_array().unwrap().iter().any(|e|e["attemptId"]==created["result"]["attemptId"] && e["kind"]=="preparation"),"{page}");
    shutdown(core).await;
}

async fn proposal(env: &Env, core: &CoreRuntime, events: &Events) -> (String, Value) {
    let id = open(core, env).await;
    trust(core, &env.ws).await;
    let turn = crate::prompt(core, &id, &prompt_text("Track the draft.", "h09-prepare")).await;
    events.turn_completed(&id, &turn).await;
    let card = git(core, &id, json!({"op":"preparation"})).await;
    assert_eq!(card["result"]["status"], "pending", "{card}");
    (id, card["result"].clone())
}

fn answer(plan: &Value, decision: &str) -> Value {
    json!({"op":"decidePreparation","id":plan["id"],"fingerprint":plan["fingerprint"],"decision":decision})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn parent_repository_and_external_metadata_are_preserved() {
    for marker in ["parent", "existing", "empty", "file"] {
        let env = Env::new(&format!("h09-{marker}")).await;
        let (core, events) = env.start(config(&env));
        let (id, p) = proposal(&env, &core, &events).await;
        let metadata = env.ws.join(".git");
        match marker {
            "parent" => run_git(&env.root, &env.root, &["init", "-q"]),
            "existing" => {
                run_git(&env.ws, &env.root, &["init", "-q", "-b", "external"]);
                std::fs::write(metadata.join("external"), "keep").unwrap();
            }
            "empty" => std::fs::create_dir(&metadata).unwrap(),
            _ => std::fs::write(&metadata, "user metadata").unwrap(),
        }
        let result = git(&core, &id, answer(&p, "approve")).await;
        assert_eq!(result["result"]["status"], "changed", "{marker}: {result}");
        match marker {
            "parent" => assert!(!metadata.exists()),
            "existing" => {
                assert_eq!(
                    std::fs::read_to_string(metadata.join("external")).unwrap(),
                    "keep"
                );
                assert_eq!(
                    std::fs::read_to_string(metadata.join("HEAD")).unwrap(),
                    "ref: refs/heads/external\n"
                );
            }
            "empty" => assert_eq!(std::fs::read_dir(metadata).unwrap().count(), 0),
            _ => assert_eq!(std::fs::read_to_string(metadata).unwrap(), "user metadata"),
        }
        shutdown(core).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn expiry_and_new_policy_disallow_publication() {
    for test in ["expired", "policy", "trust"] {
        let env = Env::new(&format!("h09-{test}")).await;
        let clock = piarc_core::clock::ManualClock::new();
        let mut cfg = config(&env);
        cfg.sessions.clock = Arc::clone(&clock) as _;
        let (core, events) = env.start(cfg);
        let (id, p) = proposal(&env, &core, &events).await;
        match test {
            "expired" => clock.advance(Duration::from_secs(601)),
            "policy" => std::fs::write(
                env.data.join("settings.json"),
                r#"{"permissions":{"deny":["Bash(git init *)"]}}"#,
            )
            .unwrap(),
            _ => std::fs::write(
                env.ws.join(".mcp.json"),
                r#"{"mcpServers":{"new":{"command":"unused"}}}"#,
            )
            .unwrap(),
        }
        let result = git(&core, &id, answer(&p, "approve")).await;
        assert_eq!(
            result["result"]["status"],
            if test == "expired" {
                "expired"
            } else {
                "blocked"
            },
            "{test}: {result}"
        );
        assert!(!env.ws.join(".git").exists());
        shutdown(core).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn another_session_cannot_decide_or_start_a_write_while_the_target_is_busy() {
    let env = Env::new("h09-other-owner").await;
    let (core, events) = env.start(config(&env));
    let (owner, p) = proposal(&env, &core, &events).await;
    let other = open(&core, &env).await;
    let (done, rx) = crate::support::reply();
    core.git_request(
        other.clone(),
        json!({"request":answer(&p,"approve")}).to_string(),
        done,
    )
    .unwrap();
    assert!(crate::support::answer(rx).await.is_err());
    let writing = crate::prompt(&core, &other, &prompt_text("Wait.", "git-wait")).await;
    events
        .until("other session is executing", |r, v| {
            r == format!("session/{other}") && v.to_string().contains("toolu_git_wait")
        })
        .await;
    let held = git(&core, &owner, answer(&p, "approve")).await;
    assert_eq!(held["result"]["status"], "pending");
    assert_eq!(held["result"]["ready"], false);
    assert!(!env.ws.join(".git").exists());
    std::fs::write(env.ws.join("go"), "").unwrap();
    events.turn_completed(&other, &writing).await;
    let (a, b) = tokio::join!(
        git(&core, &owner, answer(&p, "approve")),
        git(&core, &owner, answer(&p, "approve"))
    );
    assert_eq!(a["result"]["status"], "succeeded");
    assert_eq!(a["result"]["attemptId"], b["result"]["attemptId"]);
    shutdown(core).await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_replacement_directory_cannot_inherit_a_proposal() {
    let env = Env::new("h09-moved-root").await;
    let (core, events) = env.start(config(&env));
    let (id, p) = proposal(&env, &core, &events).await;
    let original = env.root.join("original");
    std::fs::rename(&env.ws, &original).unwrap();
    std::fs::create_dir(&env.ws).unwrap();
    let result = git(&core, &id, answer(&p, "approve")).await;
    assert_eq!(result["result"]["status"], "changed", "{result}");
    assert!(!env.ws.join(".git").exists());
    assert!(!original.join(".git").exists());
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn interrupted_delivery_recovers_observed_topology_without_replaying_it() {
    use piarc_protocol::preparation::{PreparationPlan, PreparationStatus};
    let env = Env::new("h09-crash-reconciliation").await;
    let (core, events) = env.start(config(&env));
    let (id, p) = proposal(&env, &core, &events).await;
    // Exact durable state at the crash boundary, before any terminal receipt. No live permission.
    let mut entered: PreparationPlan = serde_json::from_value(p.clone()).unwrap();
    entered.status = PreparationStatus::Dispatching;
    assert!(
        core.storage()
            .unwrap()
            .run(move |store| store.save_preparation(&entered, Some("pending")))
            .await
            .unwrap()
            .unwrap()
    );
    shutdown(core).await;
    let (core, _) = env.start(config(&env));
    let unknown = git(&core, &id, answer(&p, "approve")).await;
    assert_eq!(unknown["result"]["status"], "unknown", "{unknown}");
    assert!(!env.ws.join(".git").exists());
    // An outside process creates a repository while Core was unable to prove the delivery.
    run_git(&env.ws, &env.root, &["init", "-q", "-b", "outside"]);
    let (done, rx) = crate::support::reply();
    core.resume_session(id.clone(), done).unwrap();
    crate::support::answer(rx).await.unwrap();
    let observed = git(&core, &id, json!({"op":"preparation"})).await;
    assert_eq!(observed["result"]["status"], "unknown", "{observed}");
    assert_eq!(observed["result"]["topLevel"], p["directory"]);
    assert_eq!(
        std::fs::read_to_string(env.ws.join(".git/HEAD")).unwrap(),
        "ref: refs/heads/outside\n"
    );
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn duplicate_proposals_share_one_plan_and_a_decline_survives_automatic_wake() {
    let env = Env::new("h09-refusal-wake").await;
    let (core, events) = env.start(config(&env));
    let id = open(&core, &env).await;
    trust(&core, &env.ws).await;
    let turn = crate::prompt(
        &core,
        &id,
        &prompt_text("Prepare Git if needed.", "h09-refusal"),
    )
    .await;
    events.turn_completed(&id, &turn).await;
    let page = crate::window(&core, &id, None).await;
    let proposals: Vec<_> = page["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|entry| {
            let item = &entry["item"];
            (item["tool"] == "PrepareWorkspace").then(|| {
                serde_json::from_str::<Value>(item["output"].as_str().unwrap()).unwrap()["id"]
                    .clone()
            })
        })
        .collect();
    assert_eq!(proposals.len(), 2, "{page}");
    assert_eq!(proposals[0], proposals[1]);
    let p = git(&core, &id, json!({"op":"preparation"})).await["result"].clone();
    let declined = git(&core, &id, answer(&p, "decline")).await;
    assert_eq!(declined["result"]["status"], "declined");
    receipt_sample("decline", &declined["result"]);
    events
        .wait("independent edit completes after declining", |_| {
            env.ws.join("files/out.txt").is_file()
        })
        .await;
    assert!(!env.ws.join(".git").exists());
    assert_eq!(
        std::fs::read_to_string(env.ws.join("files/out.txt")).unwrap(),
        "continued"
    );
    let requests = env.requests("h09-refusal");
    assert!(
        requests
            .iter()
            .any(|r| r.body.to_string().contains("after-decline")
                && r.body.to_string().contains("declined"))
    );
    let old = git(&core, &id, json!({"op":"preparation"})).await;
    assert_eq!(old["result"]["id"], p["id"]);
    assert_eq!(old["result"]["status"], "declined");
    let revised = git(&core, &id, answer(&p, "reconsider")).await;
    assert_eq!(revised["result"]["status"], "reconsidered");
    events
        .wait("the fresh user intention produces a new proposal", |_| {
            events.on(&format!("session/{id}")).iter().any(|v| {
                v["method"] == "item/completed" && v["params"]["item"]["itemId"] == "changed-mind"
            })
        })
        .await;
    let fresh = git(&core, &id, json!({"op":"preparation"})).await;
    assert_ne!(fresh["result"]["id"], p["id"]);
    assert_eq!(fresh["result"]["fingerprint"], p["fingerprint"]);
    assert!(!env.ws.join(".git").exists());
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn own_turn_must_end_before_consent_can_initialize() {
    let env = Env::new("h09-own-turn").await;
    let (core, events) = env.start(config(&env));
    let id = open(&core, &env).await;
    trust(&core, &env.ws).await;
    let turn = crate::prompt(
        &core,
        &id,
        &prompt_text("Track this after work.", "h09-own-turn"),
    )
    .await;
    events
        .until("the proposal reached the transcript", |r, v| {
            r == format!("session/{id}")
                && v["method"] == "item/completed"
                && v["params"]["item"]["itemId"] == "offer-while-working"
        })
        .await;
    let p = git(&core, &id, json!({"op":"preparation"})).await["result"].clone();
    let held = git(&core, &id, answer(&p, "approve")).await;
    assert_eq!(held["result"]["ready"], false);
    assert_eq!(held["result"]["status"], "pending");
    assert!(!env.ws.join(".git").exists());
    std::fs::write(env.ws.join("go"), "").unwrap();
    events.turn_completed(&id, &turn).await;
    let done = git(&core, &id, answer(&p, "approve")).await;
    assert_eq!(done["result"]["status"], "succeeded", "{done}");
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn changing_conversation_branch_invalidates_the_prior_plan() {
    use piarc_core::sessions::{CheckpointOp, Op};
    use piarc_protocol::checkpoint::{RewindRequest, RewindScope};
    use piarc_protocol::turn::TurnId;
    let env = Env::new("h09-conversation-branch").await;
    let (core, events) = env.start(config(&env));
    let (id, p) = proposal(&env, &core, &events).await;
    let (done, rx) = crate::support::reply();
    core.session_op(
        id.clone(),
        Op::Checkpoint(CheckpointOp::Rewind(RewindRequest {
            turn_id: TurnId(p["turnId"].as_str().unwrap().to_owned()),
            scope: RewindScope::Conversation,
            choices: vec![],
        })),
        done,
    )
    .unwrap();
    crate::support::answer(rx).await.unwrap();
    let result = git(&core, &id, answer(&p, "approve")).await;
    assert_eq!(result["result"]["status"], "expired", "{result}");
    assert!(!env.ws.join(".git").exists());
    shutdown(core).await;
}

#[derive(Default)]
struct Publication {
    entered: tokio::sync::Notify,
    proceed: tokio::sync::Notify,
}
impl piarc_core::tool_io::ToolIoObserver for Publication {
    fn before(
        &self,
        _session: &str,
        _method: &str,
        _call: Option<&str>,
    ) -> piarc_ports::BoxFuture<'static, ()> {
        Box::pin(std::future::ready(()))
    }
    fn before_preparation_publish(&self) -> piarc_ports::BoxFuture<'_, ()> {
        self.entered.notify_one();
        Box::pin(self.proceed.notified())
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn disconnect_after_consent_produces_an_unknown_receipt_and_never_replays() {
    let env = Env::new("h09-dispatch-disconnect").await;
    let barrier = Arc::new(Publication::default());
    let mut cfg = config(&env);
    cfg.tool_observer = Some(Arc::clone(&barrier) as _);
    let pid = crate::support::record_host_pid(&env, &mut cfg);
    let (core, events) = env.start(cfg);
    let (id, p) = proposal(&env, &core, &events).await;
    let (mutated, ()) = tokio::join!(git(&core, &id, answer(&p, "approve")), async {
        barrier.entered.notified().await;
        assert!(!env.ws.join(".git").exists());
        crate::support::kill_host(&pid);
        events
            .until("the original Host connection was lost", |r, v| {
                r == "core/workspaces" && v.to_string().contains("restarting")
            })
            .await;
        barrier.proceed.notify_one();
    });
    assert_eq!(mutated["result"]["status"], "unknown", "{mutated}");
    receipt_sample("unknown", &mutated["result"]);
    let replay = git(&core, &id, answer(&p, "approve")).await;
    assert_eq!(
        replay["result"]["attemptId"],
        mutated["result"]["attemptId"]
    );
    assert!(!env.ws.join(".git").exists());
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn foreign_entries_in_git_staging_never_move_into_the_checkout_or_get_deleted() {
    for (case, relative) in [
        ("top", "added-by-user.txt"),
        ("nested", "objects/info/notes.txt"),
    ] {
        let env = Env::new(&format!("h09-foreign-stage-{case}")).await;
        let barrier = Arc::new(Publication::default());
        let mut cfg = config(&env);
        cfg.tool_observer = Some(Arc::clone(&barrier) as _);
        let (core, events) = env.start(cfg);
        let (id, p) = proposal(&env, &core, &events).await;
        let staged = env
            .data
            .join("preparation-staging")
            .join(p["id"].as_str().unwrap())
            .join(".git")
            .join(relative);
        let (decided, ()) = tokio::join!(git(&core, &id, answer(&p, "approve")), async {
            barrier.entered.notified().await;
            std::fs::write(&staged, "keep my external note").unwrap();
            barrier.proceed.notify_one();
        });
        assert!(
            !env.ws.join(".git").exists(),
            "foreign {relative} published: {decided}"
        );
        assert_eq!(
            std::fs::read_to_string(staged).unwrap(),
            "keep my external note"
        );
        assert_ne!(decided["result"]["status"], "succeeded");
        shutdown(core).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_linked_worktree_cannot_consume_another_checkouts_plan() {
    let env = Env::new("h09-sibling-worktree").await;
    let (core, events) = env.start(config(&env));
    let (id, p) = proposal(&env, &core, &events).await;
    let base = env.root.join("another repository");
    std::fs::create_dir(&base).unwrap();
    run_git(&base, &env.root, &["init", "-q", "-b", "main"]);
    run_git(
        &base,
        &env.root,
        &["commit", "--allow-empty", "-qm", "fixture"],
    );
    let sibling = env.root.join("linked checkout");
    run_git(
        &base,
        &env.root,
        &["worktree", "add", "--detach", sibling.to_str().unwrap()],
    );
    let (done, rx) = crate::support::reply();
    core.open_workspace(sibling.clone(), done).unwrap();
    crate::support::answer(rx).await.unwrap();
    let (done, rx) = crate::support::reply();
    core.create_session(sibling.clone(), None, crate::support::mock_model(), done)
        .unwrap();
    let other = crate::support::answer(rx).await.unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    let git_file = std::fs::read(sibling.join(".git")).unwrap();
    let (done, rx) = crate::support::reply();
    core.git_request(
        other,
        json!({"request":answer(&p,"approve")}).to_string(),
        done,
    )
    .unwrap();
    assert!(crate::support::answer(rx).await.is_err());
    assert_eq!(std::fs::read(sibling.join(".git")).unwrap(), git_file);
    assert_eq!(
        git(&core, &id, json!({"op":"preparation"})).await["result"]["status"],
        "pending"
    );
    assert!(!env.ws.join(".git").exists());
    shutdown(core).await;
}
