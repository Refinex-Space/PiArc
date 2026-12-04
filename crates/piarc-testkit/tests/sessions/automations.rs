//! Durable wall-clock scheduling through a real session actor, host and strict local provider.
use super::support::{Env, answer, prompt_text, reply, shutdown};
use super::{open_session, prompt, window};
use piarc_core::CoreRuntime;
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicI64, Ordering},
};
async fn request(core: &CoreRuntime, command: Value) -> Value {
    let (done, rx) = reply();
    core.automation_request(command.to_string(), done).unwrap();
    answer(rx).await.unwrap()
}
async fn settled(core: &CoreRuntime) -> Value {
    let wait = async {
        loop {
            let runs = request(core, json!({"action":"runs"})).await;
            if runs
                .as_array()
                .is_some_and(|r| r.first().is_some_and(|v| v["finishedAt"].is_i64()))
            {
                break runs;
            }
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(40), wait)
        .await
        .expect("run settles")
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scheduled_thread_survives_a_restart_and_wakes_once_without_synthetic_user_input() {
    let env = Env::new("automatic-thread").await;
    std::fs::write(env.ws.join("project.txt"), "fixture").unwrap();
    let wall = Arc::new(AtomicI64::new(1_735_689_600_000)); // 2025-01-01T00:00Z
    let clock = piarc_core::clock::ManualClock::new();
    let mut config = env.config(&[]);
    let time = wall.clone();
    config.automation_now = Arc::new(move || time.load(Ordering::SeqCst));
    config.sessions.clock = clock.clone();
    let (core, events) = env.start(config.clone());
    let id = open_session(&core, &env).await;
    let trust = core.trust().unwrap();
    let view = trust.view(&env.ws).await.unwrap();
    trust.decide(&env.ws, true, &view.version).await.unwrap();
    let initial = prompt(
        &core,
        &id,
        &prompt_text("Read when scheduled.", "automation-clock"),
    )
    .await;
    events.turn_completed(&id, &initial).await;
    let (wd, wr) = reply();
    core.open_workspace(env.ws.clone(), wd).unwrap();
    let workspace = answer(wr).await.unwrap()["path"].clone();
    let spec = json!({"title":"Timed fixture","prompt":"Read project.txt and report the result.","workspace":workspace,"target":{"kind":"thread","sessionId":id},"schedule":{"start":"2025-01-01T00:05","timezone":"UTC","trigger":{"kind":"once"}},"end":{},"permission":"readOnly","notify":"silent","misfire":"skip","overlap":"skip","budget":{"requests":4,"toolCalls":5,"timeoutMinutes":1}});
    let record = request(
        &core,
        json!({"action":"create","spec":spec,"requestId":"clock-test-create"}),
    )
    .await;
    assert_eq!(record["nextAt"], 1_735_689_900_000_i64);
    shutdown(core).await;
    let (core, events) = env.start(config);
    wall.store(1_735_689_900_000, Ordering::SeqCst);
    request(&core, json!({"action":"wake"})).await;
    let runs = settled(&core).await;
    assert_eq!(runs.as_array().unwrap().len(), 1);
    let r = &runs[0];
    assert_eq!(r["status"], "succeeded", "{r}");
    assert_eq!(r["sessionId"], id);
    assert_eq!(r["trigger"], "schedule");
    assert_eq!(r["requests"], 3);
    assert_eq!(r["outcome"], "noChange");
    let transcript = window(&core, &id, None).await.to_string();
    assert!(transcript.contains("automation"));
    assert_eq!(env.requests("automation-clock").len(), 4);
    assert!(
        request(&core, json!({"action":"runs","inbox":true}))
            .await
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        request(&core, json!({"action":"get","id":record["id"]})).await["status"],
        "completed"
    );
    wall.fetch_sub(120000, Ordering::SeqCst);
    request(&core, json!({"action":"wake"})).await;
    assert_eq!(
        request(&core, json!({"action":"runs"}))
            .await
            .as_array()
            .unwrap()
            .len(),
        1
    );
    drop(events);
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scheduled_edits_and_selected_skill_are_isolated_from_the_dirty_checkout() {
    let env = Env::new("automatic-worktree").await;
    super::git::repository(&env);
    let original = std::fs::read(env.ws.join("login.ts")).unwrap();
    let skill = env.ws.join(".piarc/skills/scheduled-guide");
    std::fs::create_dir_all(&skill).unwrap();
    std::fs::write(
        skill.join("SKILL.md"),
        "---\ndescription: Local fixture guide\n---\nSCHEDULED-STATIC-GUIDE\n",
    )
    .unwrap();
    let (core, _events) = env.start(super::git::config(&env));
    let (tx, rx) = reply();
    core.open_workspace(env.ws.clone(), tx).unwrap();
    let workspace = answer(rx).await.unwrap()["path"].clone();
    let trust = core.trust().unwrap();
    let view = trust.view(&env.ws).await.unwrap();
    trust.decide(&env.ws, true, &view.version).await.unwrap();
    let available = request(&core, json!({"action":"resources","workspace":workspace})).await;
    assert!(
        available["skills"]
            .as_array()
            .unwrap()
            .contains(&json!("scheduled-guide"))
    );
    let spec = json!({"title":"Write fixture","prompt":prompt_text("Write the fixture in the isolated tree.","automation-worktree"),"workspace":workspace,
       "target":{"kind":"standalone","worktree":true,"model":super::support::mock_model()},
       "resources":{"skills":["scheduled-guide"]},"schedule":{"start":"2099-01-05T09:00","timezone":"UTC","trigger":{"kind":"once"}},
       "end":{},"permission":"worktreeEdits","notify":"findings","misfire":"skip","overlap":"skip","budget":{"requests":5,"toolCalls":6,"timeoutMinutes":1}});
    let created = request(
        &core,
        json!({"action":"create","requestId":"fixture-create-tree","spec":spec}),
    )
    .await;
    request(
        &core,
        json!({"action":"runNow","requestId":"fixture-run-tree","id":created["id"],"revision":1}),
    )
    .await;
    let runs = settled(&core).await;
    assert_eq!(runs[0]["status"], "succeeded", "{runs}");
    assert_eq!(std::fs::read(env.ws.join("login.ts")).unwrap(), original);
    assert!(!env.ws.join("files/out.txt").exists());
    let trees: Vec<_> = std::fs::read_dir(env.ws.join(".piarc/worktrees"))
        .unwrap()
        .flatten()
        .collect();
    assert_eq!(trees.len(), 1);
    assert_eq!(
        std::fs::read_to_string(trees[0].path().join("files/out.txt")).unwrap(),
        "isolated output"
    );
    let calls = env.requests("automation-worktree");
    assert!(calls[0].body.contains("SCHEDULED-STATIC-GUIDE"));
    let input: Value = serde_json::from_str(&calls[0].body).unwrap();
    let tools = input["tools"].as_array().unwrap();
    assert!(tools.iter().any(|t| t["name"] == "Write"));
    assert!(tools.iter().all(|t| !matches!(
        t["name"].as_str(),
        Some("Bash" | "AutomationCreate" | "Agent")
    )));
    shutdown(core).await;
}
