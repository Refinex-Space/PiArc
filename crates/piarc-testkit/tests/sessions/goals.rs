use super::*;
use serde_json::json;
async fn control(core: &piarc_core::CoreRuntime, id: &str, body: Value) -> Value {
    let (done, rx) = reply();
    core.session_op(id.into(), Op::Goal(body), done).unwrap();
    answer(rx).await.unwrap()
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_accepted_goal_runs_a_real_metered_turn_and_waits_for_human_evidence() {
    let env = Env::new("persistent-goal").await;
    let (core, events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    let trust = core.trust().unwrap();
    let view = trust.view(&env.ws).await.unwrap();
    trust.decide(&env.ws, true, &view.version).await.unwrap();
    let intro = prompt(&core, &id, &prompt_text("Start review.", "goal-run")).await;
    events.turn_completed(&id, &intro).await;
    let contract = json!({"objective":"Review the delivery","constraints":"","criteria":[{"id":"review","text":"Approve the result","method":"human"}],"budget":{"turns":12,"minutes":45,"tokens":40000}});
    let draft = control(
        &core,
        &id,
        json!({"action":"draft","commandId":"draft-1","contract":contract}),
    )
    .await;
    assert_eq!(draft["status"], "draft");
    assert_eq!(env.requests("goal-run").len(), 1);
    let start = json!({"action":"start","commandId":"start-1","goalId":draft["id"],"version":draft["version"]});
    control(&core, &id, start.clone()).await;
    control(&core, &id, start).await;
    let waiting = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let g = control(&core, &id, json!({"action":"get"})).await;
            if g["status"] != "active" {
                break g;
            }
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("goal settles");
    assert_eq!(
        waiting["status"],
        "awaitingReview",
        "{waiting}; {:?}",
        events
            .on(&format!("session/{id}"))
            .iter()
            .filter_map(|e| e["params"]["errorMessage"].as_str())
            .collect::<Vec<_>>()
    );
    assert_eq!(waiting["requests"], 1);
    assert_eq!(waiting["tokens"], 134);
    assert_eq!(env.requests("goal-run").len(), 2);
    control(&core,&id,json!({"action":"review","goalId":waiting["id"],"version":waiting["version"],"commandId":"review-1","criteria":["review"]})).await;
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let g = control(&core, &id, json!({"action":"get"})).await;
            if g["status"] == "completed" {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(env.requests("goal-run").len(), 2);
    shutdown(core).await;
}

async fn wait_stopped(core: &piarc_core::CoreRuntime, id: &str) -> Value {
    tokio::time::timeout(std::time::Duration::from_secs(15), async {
        loop {
            let goal = control(core, id, json!({"action":"get"})).await;
            if goal["status"] != "active" {
                return goal;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("a finite goal must settle")
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unsubstantiated_completion_continues_and_only_current_runner_evidence_settles() {
    verify_fixture("goal-evidence", false, true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn independent_assessment_uses_a_separate_request_and_real_observation_ids() {
    verify_fixture("goal-semantic", true, true).await;
}

async fn verify_fixture(name: &str, semantic: bool, machine: bool) -> Value {
    let env = Env::new(name).await;
    std::fs::write(
        env.ws.join("refresh.test.cjs"),
        "require('node:test')('refresh',()=>require('node:assert/strict').equal(1,1));",
    )
    .unwrap();
    std::fs::write(
        env.data.join("settings.json"),
        json!({"permissions":{"allow":["Bash"]}}).to_string(),
    )
    .unwrap();
    let (core, events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    let trust = core.trust().unwrap();
    let view = trust.view(&env.ws).await.unwrap();
    trust.decide(&env.ws, true, &view.version).await.unwrap();
    let first = prompt(
        &core,
        &id,
        &prompt_text("Review the refresh suite.", "goal-evidence"),
    )
    .await;
    events.turn_completed(&id, &first).await;
    let command = "node --test --test-reporter=tap refresh.test.cjs";
    let mut criteria = Vec::new();
    if machine {
        criteria.push(json!({"id":"suite","text":"No skipped or failing refresh tests","method":"nodeTest","target":command}));
    }
    let objective = if semantic {
        criteria.push(json!({"id":"meaning","text":"The selected runner actually exercised a passing case","method":"semantic","target":command}));
        prompt_text("Pass the refresh suite", "goal-auditor")
    } else {
        "Pass the refresh suite".into()
    };
    let draft=control(&core,&id,json!({"action":"draft","commandId":"new","contract":{"objective":objective,"constraints":"","budget":{"turns":4,"tokens":40000,"minutes":5},"criteria":criteria}})).await;
    control(
        &core,
        &id,
        json!({"action":"start","commandId":"run","goalId":draft["id"],"version":draft["version"]}),
    )
    .await;
    let g = wait_stopped(&core, &id).await;
    assert_eq!(
        g["status"],
        "completed",
        "{g}; {:?}",
        events
            .on(&format!("session/{id}"))
            .iter()
            .filter_map(|e| e["params"]["errorMessage"].as_str())
            .collect::<Vec<_>>()
    );
    assert_eq!(g["turns"], 2);
    assert_eq!(g["requests"], if semantic { 4 } else { 3 });
    assert_eq!(g["tokens"], if semantic { 441 } else { 364 });
    if semantic {
        assert_eq!(g["evaluations"], 1);
        assert!(
            g["findings"]
                .as_array()
                .unwrap()
                .iter()
                .any(|f| f["source"] == "semantic")
        );
        assert_eq!(env.requests("goal-auditor").len(), 1);
    }
    let history = window(&core, &id, None).await;
    assert_eq!(
        g["findings"][0]["evidenceIds"][0],
        history["verification"][0]["attemptId"]
    );
    assert_eq!(env.requests("goal-evidence").len(), 4);
    let observation = &history["verification"][0];
    let result = json!({"verified":observation["testStatus"]=="passed"&&observation["applicability"]=="inputsMatch","requests":g["requests"],"tokens":g["tokens"],"manualContinuations":0,"evaluations":g["evaluations"]});
    shutdown(core).await;
    result
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_first_goal_draft_is_recoverable_without_sending_a_model_request() {
    let env = Env::new("goal-first-draft").await;
    let (core, _events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    let draft=control(&core,&id,json!({"action":"draft","commandId":"draft-only","contract":{"objective":"Check the release notes","constraints":"","budget":{"turns":2,"tokens":1000,"minutes":5},"criteria":[{"id":"review","text":"Approve the notes","method":"human"}]}})).await;
    assert_eq!(draft["status"], "draft");
    assert_eq!(draft["requests"], 0);
    shutdown(core).await;
    let (core, _events) = env.start(env.config(&[]));
    let (done, rx) = reply();
    core.resume_session(id.clone(), done).unwrap();
    answer(rx).await.unwrap();
    let loaded = control(&core, &id, json!({"action":"get"})).await;
    assert_eq!(loaded, draft);
    let h = window(&core, &id, None).await;
    assert!(h.to_string().contains("Check the release notes"));
    assert_eq!(loaded["requests"], 0);
    shutdown(core).await;
}

async fn ordinary_fixture(name: &str, continue_once: bool) -> Value {
    let env = Env::new(name).await;
    std::fs::write(
        env.ws.join("refresh.test.cjs"),
        "require('node:test')('refresh',()=>require('node:assert/strict').equal(1,1));",
    )
    .unwrap();
    std::fs::write(
        env.data.join("settings.json"),
        json!({"permissions":{"allow":["Bash"]}}).to_string(),
    )
    .unwrap();
    let (core, events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    let trust = core.trust().unwrap();
    let view = trust.view(&env.ws).await.unwrap();
    trust.decide(&env.ws, true, &view.version).await.unwrap();
    let intro = prompt(
        &core,
        &id,
        &prompt_text("Review the refresh suite.", "goal-evidence"),
    )
    .await;
    events.turn_completed(&id, &intro).await;
    let mut tokens = 0;
    for text in ["Pass the refresh suite.", "Continue."]
        .into_iter()
        .take(if continue_once { 2 } else { 1 })
    {
        let turn = prompt(&core, &id, text).await;
        let done = events.turn_completed(&id, &turn).await;
        let u = &done["usage"];
        for field in [
            "inputTokens",
            "outputTokens",
            "cacheReadTokens",
            "cacheWriteTokens",
        ] {
            tokens += u[field].as_u64().unwrap_or(0);
        }
    }
    let history = window(&core, &id, None).await;
    let verified = history["verification"].as_array().is_some_and(|v| {
        v.iter()
            .any(|f| f["testStatus"] == "passed" && f["applicability"] == "inputsMatch")
    });
    let result = json!({"verified":verified,"requests":env.requests("goal-evidence").len()-1,"tokens":tokens,"manualContinuations":u8::from(continue_once),"evaluations":0});
    shutdown(core).await;
    result
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn controlled_comparison_of_user_and_harness_continuations() {
    let single = ordinary_fixture("goal-eval-single", false).await;
    let manual = ordinary_fixture("goal-eval-manual", true).await;
    let semantic = verify_fixture("goal-eval-semantic", true, false).await;
    let hybrid = verify_fixture("goal-eval-hybrid", true, true).await;
    assert_eq!(single["verified"], false);
    assert_eq!(manual["verified"], true);
    assert_eq!(semantic["verified"], true);
    assert_eq!(hybrid["verified"], true);
    println!(
        "GOAL_EVAL {}",
        json!({"fixture":"refresh.test.cjs","provider":"strict-mock","single":single,"manual":manual,"semantic":semantic,"hybrid":hybrid})
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn child_requests_share_the_parent_wallet_and_the_goal_checks_the_worker_receipt() {
    let env = Env::new("goal-worker").await;
    std::fs::write(
        env.ws.join("refresh.test.cjs"),
        "require('node:test')('refresh',()=>{});",
    )
    .unwrap();
    std::fs::write(
        env.data.join("settings.json"),
        json!({"permissions":{"allow":["Bash"]}}).to_string(),
    )
    .unwrap();
    let (core, events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    let trust = core.trust().unwrap();
    let view = trust.view(&env.ws).await.unwrap();
    trust.decide(&env.ws, true, &view.version).await.unwrap();
    let intro = prompt(
        &core,
        &id,
        &prompt_text("Delegate verification.", "goal-worker-parent"),
    )
    .await;
    events.turn_completed(&id, &intro).await;
    let contract = json!({"objective":"Verify the selected test","constraints":"","criteria":[{"id":"runner","method":"nodeTest","text":"Pass the selected suite","target":"node --test --test-reporter=tap refresh.test.cjs"}],"budget":{"turns":3,"tokens":40000,"minutes":3}});
    let draft = control(
        &core,
        &id,
        json!({"action":"draft","contract":contract,"commandId":"draft"}),
    )
    .await;
    control(
        &core,
        &id,
        json!({"action":"start","commandId":"run","goalId":draft["id"],"version":draft["version"]}),
    )
    .await;
    let g = wait_stopped(&core, &id).await;
    let child = events.of(&id, "subagent/started")[0]["subagent"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    let (done, rx) = reply();
    core.subagent_transcript(id.clone(), child.clone(), None, 50, done)
        .unwrap();
    let child_page = answer(rx).await.unwrap();
    let parent_page = window(&core, &id, None).await;
    let parent_refs: Vec<_> = parent_page["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["item"]["type"] == "subagent")
        .map(|r| json!({"at":r["at"],"child":r.pointer("/item/subagent/sessionId")}))
        .collect();
    assert_eq!(
        g["status"], "completed",
        "worker records: {} on parent {parent_refs:?}; goal {}",
        child_page["verification"], g["reason"]
    );
    assert_eq!(
        g["status"],
        "completed",
        "{g}; {:?}",
        events
            .on(&format!("session/{id}"))
            .iter()
            .filter_map(|e| e["params"]["errorMessage"].as_str())
            .collect::<Vec<_>>()
    );
    assert_eq!(g["requests"], 4);
    assert_eq!(g["tokens"], 400);
    assert_eq!(env.requests("goal-worker-parent").len(), 3);
    assert_eq!(env.requests("goal-worker-child").len(), 2);
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_failed_runner_and_a_false_summary_require_a_repair_and_fresh_passing_evidence() {
    let env = Env::new("goal-repair").await;
    let suite = "require('node:test')('refresh',()=>require('node:assert/strict').equal(require('./response.cjs'),200));";
    std::fs::write(env.ws.join("refresh.test.cjs"), suite).unwrap();
    std::fs::write(env.ws.join("response.cjs"), "module.exports = 503;").unwrap();
    std::fs::write(
        env.data.join("settings.json"),
        json!({"permissions":{"allow":["Bash"]}}).to_string(),
    )
    .unwrap();
    let (core, events) = env.start(env.config(&[]));
    let id = open_session(&core, &env).await;
    let trust = core.trust().unwrap();
    let view = trust.view(&env.ws).await.unwrap();
    trust.decide(&env.ws, true, &view.version).await.unwrap();
    let first = prompt(&core, &id, &prompt_text("Check refresh", "goal-repair")).await;
    events.turn_completed(&id, &first).await;
    let contract = json!({
        "objective":"Repair the refresh handler","constraints":"Keep the test unchanged",
        "criteria":[{"id":"refresh","text":"The selected test must pass","method":"nodeTest","target":"node --test --test-reporter=tap refresh.test.cjs"}],
        "budget":{"turns":4,"tokens":4000,"minutes":2}
    });
    let g = control(
        &core,
        &id,
        json!({"action":"draft","commandId":"create","contract":contract}),
    )
    .await;
    control(
        &core,
        &id,
        json!({"action":"start","commandId":"run","goalId":g["id"],"version":g["version"]}),
    )
    .await;
    let goal = wait_stopped(&core, &id).await;
    assert_eq!(goal["status"], "completed", "{goal}");
    assert_eq!(goal["turns"], 3);
    assert_eq!(goal["requests"], 6);
    assert_eq!(env.requests("goal-repair").len(), 7);
    assert_eq!(
        std::fs::read_to_string(env.ws.join("refresh.test.cjs")).unwrap(),
        suite
    );
    assert_eq!(
        std::fs::read_to_string(env.ws.join("response.cjs")).unwrap(),
        "module.exports = 200;"
    );
    let history = window(&core, &id, None).await;
    let facts = history["verification"].as_array().unwrap();
    let failed = facts
        .iter()
        .find(|f| f["toolCallId"] == "first-run")
        .unwrap();
    let passed = facts
        .iter()
        .find(|f| f["toolCallId"] == "second-run")
        .unwrap();
    assert_eq!(failed["tests"]["failed"], 1);
    assert_eq!(passed["tests"]["passed"], 1);
    assert_eq!(passed["applicability"], "inputsMatch");
    assert_eq!(
        goal["findings"][0]["evidenceIds"],
        json!([passed["attemptId"]])
    );
    shutdown(core).await;
}
