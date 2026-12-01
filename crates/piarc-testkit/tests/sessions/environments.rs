//! Environments through Core's normal settings API, a real workspace Host, and an isolated vault.
use crate::support::{Env, answer, reply, shutdown};
use piarc_core::CoreRuntime;
use serde_json::{Value, json};

/// Queue a native Core API operation and wait for its structured result.
macro_rules! request { ($core:ident, $method:ident $(,$arg:expr)* $(,)?)=>{{
    let (done,rx)=reply();$core.$method($($arg,)*done).expect("queue");answer(rx).await
}}; }

async fn create(env: &Env, core: &CoreRuntime, config: Value) -> (String, String) {
    let opened = request!(core, open_workspace, env.ws.clone()).unwrap();
    let path = std::path::PathBuf::from(opened["path"].as_str().unwrap());
    let status = core.trust().unwrap().view(&env.ws).await.unwrap();
    assert!(
        core.trust()
            .unwrap()
            .decide(&env.ws, true, &status.version)
            .await
            .unwrap()
            .applied
    );
    let blank = request!(core, environment_catalog, path.clone()).unwrap();
    let fields = json!({"name":"Dev","description":"","kind":"development","enabled":true,"isDefault":true,"position":0});
    request!(core,edit_environment,path.clone(),&json!({"fingerprint":blank["fingerprint"],"owner":null,"edit":{"op":"create","fields":fields}}).to_string()).unwrap();
    let current = request!(core, environment_catalog, path.clone()).unwrap();
    let scope=json!({"workspace":path,"owner":current["catalog"]["owner"],"fingerprint":current["fingerprint"],
        "environment":current["catalog"]["environments"][0]["id"],"environmentRevision":1}).to_string();
    let resource = json!({"op":"create","fields":{"name":"Business","alias":"business","description":"synthetic records","enabled":true,"agentAccess":false},"config":config});
    request!(
        core,
        edit_environment_resource,
        &scope,
        &resource.to_string()
    )
    .unwrap();
    let list = request!(core, environment_resources, &scope).unwrap();
    (scope, list[0]["id"].as_str().unwrap().to_owned())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rotating_and_clearing_resource_credentials_never_returns_them_to_settings() {
    let env = Env::new("env-credentials").await;
    let (core, _) = env.start(env.config(&[]));
    let (scope,id)=create(&env,&core,json!({"host":"localhost","port":3306,"database":"fixture","user":"fixture","developmentPlaintext":false})).await;
    let first = "synthetic-env-first-credential";
    let second = "synthetic-env-replacement-credential";
    request!(
        core,
        replace_resource_secret,
        &scope,
        id.clone(),
        1,
        Some(first.into())
    )
    .unwrap();
    assert!(
        request!(
            core,
            replace_resource_secret,
            &scope,
            id.clone(),
            1,
            Some(second.into())
        )
        .is_err()
    );
    request!(
        core,
        replace_resource_secret,
        &scope,
        id.clone(),
        2,
        Some(second.into())
    )
    .unwrap();
    shutdown(core).await;
    let (core, _) = env.start(env.config(&[]));
    let list = request!(core, environment_resources, &scope).unwrap();
    assert_eq!(list[0]["hasSecret"], true);
    assert_eq!(list[0]["revision"], 3);
    assert!(!list.to_string().contains(first) && !list.to_string().contains(second));
    request!(core, replace_resource_secret, &scope, id, 3, None).unwrap();
    assert_eq!(
        request!(core, environment_resources, &scope).unwrap()[0]["hasSecret"],
        false
    );
    shutdown(core).await;
    let scan =
        piarc_testkit::plaintext::scan(&[&env.data], &[first.as_bytes(), second.as_bytes()], None);
    assert!(scan.findings.is_empty() && scan.unreadable.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "opt-in disposable MySQL service; run scripts/environments/mysql-integration.py"]
async fn real_mysql_authenticates_over_verified_tls_only_after_target_confirmation() {
    use std::io::Read;
    let mut input = String::new();
    std::io::stdin()
        .take(128 * 1024)
        .read_to_string(&mut input)
        .unwrap();
    let fixture: Value = serde_json::from_str(&input).expect("fixture on stdin");
    let env = Env::new("env-mysql-tls").await;
    let (core, _) = env.start(env.config(&[]));
    let (scope,id)=create(&env,&core,json!({"host":"127.0.0.1","port":fixture["port"],"user":"piarc_fixture","database":"fixture",
        "ca":fixture["ca"],"developmentPlaintext":false})).await;
    request!(
        core,
        replace_resource_secret,
        &scope,
        id.clone(),
        1,
        Some(fixture["password"].as_str().unwrap().to_owned())
    )
    .unwrap();
    let pins = request!(core, resolve_environment_resource, &scope, id.clone(), 2).unwrap();
    assert_eq!(pins, json!(["127.0.0.1"]));
    assert!(
        request!(
            core,
            check_environment_resource,
            &scope,
            id.clone(),
            2,
            "[]"
        )
        .is_err()
    );
    let result = request!(
        core,
        check_environment_resource,
        &scope,
        id.clone(),
        2,
        &pins.to_string()
    )
    .unwrap();
    assert_eq!(result["status"], "authenticated", "{}", result["status"]);
    assert_eq!(result["data"]["authenticated"], true);
    request!(
        core,
        replace_resource_secret,
        &scope,
        id.clone(),
        3,
        Some("synthetic-wrong-password".into())
    )
    .unwrap();
    let refused = request!(
        core,
        check_environment_resource,
        &scope,
        id.clone(),
        4,
        &pins.to_string()
    )
    .unwrap();
    assert_eq!(refused["status"], "AuthFailed");
    request!(
        core,
        replace_resource_secret,
        &scope,
        id.clone(),
        4,
        Some(fixture["password"].as_str().unwrap().to_owned())
    )
    .unwrap();
    enable_agent_writes(&core, &scope, &id).await;
    shutdown(core).await;
    mysql_agent_round_trip(&env, &id).await;
}

async fn enable_agent_writes(core: &CoreRuntime, scope: &str, id: &str) {
    let settings = request!(core, environment_resources, scope).unwrap();
    let mut cfg = settings[0]["config"].clone();
    cfg["tables"] = json!(["env_checks"]);
    cfg["allowWrites"] = json!(true);
    let mut fields = settings[0]["fields"].clone();
    fields["agentAccess"] = json!(true);
    request!(
        core,
        edit_environment_resource,
        scope,
        &json!({"op":"update","id":id,"revision":5,"fields":fields,"config":cfg}).to_string()
    )
    .unwrap();
    assert_eq!(
        request!(core, environment_resources, scope).unwrap()[0]["hasSecret"],
        true
    );
    assert_eq!(
        request!(core, environment_resources, scope).unwrap()[0]["fields"]["agentAccess"],
        true
    );
}

async fn review_writes(core: &CoreRuntime, events: &crate::support::Events, session: &str) {
    for (kind, accepted) in [("insert", true), ("delete", false)] {
        let event = events
            .until("environment write approval", |route, v| {
                route == "core/sessions"
                    && v["sessions"].as_array().is_some_and(|ss| {
                        ss.iter().any(|s| {
                            s["id"] == session
                                && s["approvals"].as_array().is_some_and(|cards| {
                                    cards.iter().any(|c| {
                                        c["tool"] == "EnvironmentChange"
                                            && c["command"]
                                                .as_str()
                                                .is_some_and(|d| d.contains(kind))
                                    })
                                })
                        })
                    })
            })
            .await;
        let row = event["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == session)
            .unwrap();
        let card = serde_json::from_value(row["approvals"][0].clone()).unwrap();
        let mut response = crate::permissions::allow(&card);
        assert!(
            request!(core, answer_approval, response.clone()).is_err(),
            "renderer-only allow cannot authorize the driver"
        );
        let facts = request!(
            core,
            environment_approval,
            &serde_json::to_string(&response).unwrap(),
            false
        )
        .unwrap();
        assert!(facts["detail"].as_str().unwrap().contains(kind));
        if !accepted {
            response.decision = piarc_protocol::policy::ApprovalDecision::Deny;
        }
        let reply = serde_json::to_string(&response).unwrap();
        assert_eq!(
            request!(core, environment_approval, &reply, true).unwrap()["status"],
            "applied"
        );
        assert_eq!(
            request!(core, environment_approval, &reply, true).unwrap()["status"],
            "alreadyHandled"
        );
    }
}

/// Strict model scripts use the opaque id generated by the real resource editor. Query
/// results still come from the live database and must reach the subsequent model request.
async fn mysql_agent_round_trip(env: &Env, id: &str) {
    use piarc_testkit::{MockProvider, Scenario, ScenarioLibrary};
    let tool = |call: &str, input: Value| json!({"tool_calls":[{"name":"Environment","id":call,"input":input}]});
    let op = |kind: &str| json!({"op":"execute","resourceId":id,"operation":{"kind":kind,"table":"env_checks"}});
    let script = json!({"id":"env-native","steps":[
        tool("discover",json!({"op":"list"})),
        tool("structure",json!({"op":"inspect","kind":"columns","table":"env_checks","resourceId":id})),
        tool("before",op("count")),
        tool("insert",json!({"op":"execute","resourceId":id,"operation":{"kind":"insert","table":"env_checks","fields":["id"],"values":[7]}})),
        tool("after",op("count")),
        tool("declined",json!({"op":"execute","resourceId":id,"operation":{"kind":"delete","table":"env_checks","matchColumn":"id","matchValue":7}})),
        tool("verify",op("count")), {"text":"Verified the fixture."}]});
    let mut library = ScenarioLibrary::new();
    library
        .insert(Scenario::from_json_str("environment scenario", &script.to_string()).unwrap())
        .unwrap();
    let mock = MockProvider::start(library).await.unwrap();
    let models = env.data.join("pi/models.json");
    let config = std::fs::read_to_string(&models)
        .unwrap()
        .replace(&env.mock.anthropic_base_url(), &mock.anthropic_base_url());
    std::fs::write(&models, config).unwrap();
    let (core, events) = env.start(env.config(&[]));
    let session = crate::open_session(&core, env).await;
    let turn = crate::prompt(
        &core,
        &session,
        &crate::support::prompt_text("Verify the configured environment", "env-native"),
    )
    .await;
    let view = request!(core, open_workspace, env.ws.clone()).unwrap();
    let path = std::path::PathBuf::from(view["path"].as_str().unwrap());
    let choices = request!(core, environment_choices, path, Some(session.clone()), None).unwrap();
    assert!(
        choices["selected"].is_string(),
        "the default environment is bound"
    );
    let first = tokio::time::timeout(std::time::Duration::from_secs(15), async {
        loop {
            if let Some(first) = mock.records().first() {
                break first.body_json().unwrap();
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let names: Vec<_> = first["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(names.contains(&"Environment"), "published tools: {names:?}");
    review_writes(&core, &events, &session).await;
    assert_eq!(
        events.turn_completed(&session, &turn).await["status"],
        "completed"
    );
    check_model_results(&mock, id);
    shutdown(core).await;
}

fn check_model_results(mock: &piarc_testkit::MockProvider, id: &str) {
    let records = mock.records();
    let first = records.first().unwrap().body_json().unwrap();
    assert!(
        first["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "Environment")
    );
    let final_request = records.last().unwrap().body_json().unwrap();
    let messages = final_request["messages"].to_string();
    assert!(
        messages.contains(id)
            && messages.contains("COLUMN_NAME")
            && messages.contains("affectedRows")
    );
    for (call, value) in [("before", 0), ("after", 1), ("verify", 1)] {
        let result = final_request["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|m| m["content"].as_array())
            .flatten()
            .find(|b| b["tool_use_id"] == call)
            .unwrap();
        let content = result["content"]
            .as_str()
            .or_else(|| result["content"][0]["text"].as_str())
            .expect("text tool result");
        let observed: Value = serde_json::from_str(content).unwrap();
        let count = &observed["data"]["result"]["count"];
        assert!(
            count.as_u64() == Some(value) || count.as_str() == Some(value.to_string().as_str())
        );
    }
}
