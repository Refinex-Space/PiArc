//! Environments through Core's normal settings API, a real workspace Host, and an isolated vault.
use crate::support::{Env, answer, reply, shutdown};
use piarc_core::CoreRuntime;
use serde_json::{Value, json};

/// Queue a native Core API operation and wait for its structured result.
macro_rules! request { ($core:ident, $method:ident $(,$arg:expr)* $(,)?)=>{{
    let (done,rx)=reply();$core.$method($($arg,)*done).expect("queue");answer(rx).await
}}; }

async fn create(env: &Env, core: &CoreRuntime, config: Value) -> (String, String) {
    create_typed(env, core, "mysql", config).await
}
async fn create_typed(
    env: &Env,
    core: &CoreRuntime,
    kind: &str,
    config: Value,
) -> (String, String) {
    create_in(env, core, kind, config, "development").await
}

async fn create_in(
    env: &Env,
    core: &CoreRuntime,
    kind: &str,
    config: Value,
    environment: &str,
) -> (String, String) {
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
    let fields = json!({"name":"Dev","description":"","kind":environment,"enabled":true,"isDefault":environment=="development","position":0});
    request!(core,edit_environment,path.clone(),&json!({"fingerprint":blank["fingerprint"],"owner":null,"edit":{"op":"create","fields":fields}}).to_string()).unwrap();
    let current = request!(core, environment_catalog, path.clone()).unwrap();
    let scope=json!({"workspace":path,"owner":current["catalog"]["owner"],"fingerprint":current["fingerprint"],
        "environment":current["catalog"]["environments"][0]["id"],"environmentRevision":1}).to_string();
    let resource = json!({"op":"create","kind":kind,"fields":{"name":"Business","alias":"business","description":"synthetic records","enabled":true,"agentAccess":false},"config":config});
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

fn assert_private_resource_hidden(first: &Value, id: &str) {
    assert!(
        !first["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "Environment")
    );
    let messages = first["messages"].to_string();
    assert!(
        messages.contains("No resources are available to this session"),
        "missing selected-environment notice"
    );
    assert!(messages.contains("Dev") && messages.contains("Docker"));
    for private in [
        "business",
        "private-host.invalid",
        "private_schema",
        "private_user",
        "fixture-private-password",
        id,
    ] {
        assert!(!messages.contains(private));
    }
}

fn assert_enabled_resource_disclosure(mock: &piarc_testkit::MockProvider, id: &str) {
    let calls = mock.records();
    let visible = calls[1].body_json().unwrap();
    assert!(
        visible["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "Environment")
    );
    assert!(
        visible["messages"]
            .to_string()
            .contains("start with Environment list")
    );
    assert!(
        !visible["messages"]
            .to_string()
            .contains("No resources are available to this session")
    );
    let result = calls[2].body_json().unwrap();
    let catalog = tool_result(&result["messages"], "discover");
    assert!(catalog.contains("business") && catalog.contains(id));
    for private in [
        "private-host.invalid",
        "private_schema",
        "private_user",
        "fixture-private-password",
    ] {
        assert!(!result["messages"].to_string().contains(private));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn selected_environment_reaches_first_request_without_revealing_private_resources() {
    let env = Env::new("env-selection-context").await;
    let (core, _) = env.start(env.config(&[]));
    let (scope, id) = create(&env, &core, json!({"host":"private-host.invalid","port":3306,"database":"private_schema","user":"private_user","developmentPlaintext":false})).await;
    request!(
        core,
        replace_resource_secret,
        &scope,
        id.clone(),
        1,
        Some("fixture-private-password".into())
    )
    .unwrap();
    shutdown(core).await;
    let script = json!({"id":"env-native","steps":[{"text":"Checked."},{"tool_calls":[{"name":"Environment","id":"discover","input":{"op":"list"}}]},{"text":"Found it."},{"text":"Done."}]});
    let (core, mock, events, session) = start_script(&env, &script).await;
    let turn = crate::prompt(
        &core,
        &session,
        &crate::support::prompt_text("What is in my development database?", "env-native"),
    )
    .await;
    assert_eq!(
        events.turn_completed(&session, &turn).await["status"],
        "completed"
    );
    assert_private_resource_hidden(&mock.records()[0].body_json().unwrap(), &id);
    let rows = request!(core, environment_resources, &scope).unwrap();
    let row = &rows[0];
    let mut fields = row["fields"].clone();
    fields["agentAccess"] = json!(true);
    let edit = json!({"op":"update","kind":"mysql","id":id,"revision":row["revision"],"fields":fields,"config":row["config"]});
    request!(core, edit_environment_resource, &scope, &edit.to_string()).unwrap();
    let turn = crate::prompt(
        &core,
        &session,
        &crate::support::prompt_text("What services can I use now?", "env-native"),
    )
    .await;
    assert_eq!(
        events.turn_completed(&session, &turn).await["status"],
        "completed"
    );
    assert_enabled_resource_disclosure(&mock, &id);

    let target: Value = serde_json::from_str(&scope).unwrap();
    let path = std::path::PathBuf::from(target["workspace"].as_str().unwrap());
    let choices = request!(core, environment_choices, path, Some(session.clone()), None).unwrap();
    let deselect = json!({"environment":null,"owner":target["owner"],"fingerprint":target["fingerprint"],"revision":choices["revision"]});
    request!(
        core,
        select_environment,
        session.clone(),
        &deselect.to_string()
    )
    .unwrap();
    let turn = crate::prompt(
        &core,
        &session,
        &crate::support::prompt_text("And now?", "env-native"),
    )
    .await;
    assert_eq!(
        events.turn_completed(&session, &turn).await["status"],
        "completed"
    );
    let cleared = mock.records().last().unwrap().body_json().unwrap();
    assert!(
        !cleared["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "Environment")
    );
    assert!(
        !cleared["messages"]
            .to_string()
            .contains("Selected PiArc environment (label)")
    );
    shutdown(core).await;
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
    enable_agent_writes(&core, &scope, &id, "mysql", "env_checks").await;
    shutdown(core).await;
    sql_agent_round_trip(&env, &id, "env_checks", "id").await;
    production_revocation(&fixture).await;
}

async fn enable_agent_writes(core: &CoreRuntime, scope: &str, id: &str, engine: &str, table: &str) {
    let settings = request!(core, environment_resources, scope).unwrap();
    let mut cfg = settings[0]["config"].clone();
    cfg["tables"] = json!([table]);
    cfg["allowWrites"] = json!(true);
    let mut fields = settings[0]["fields"].clone();
    fields["agentAccess"] = json!(true);
    request!(
        core,
        edit_environment_resource,
        scope,
        &json!({"op":"update","kind":engine,"id":id,"revision":settings[0]["revision"],"fields":fields,"config":cfg}).to_string()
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

async fn review_writes(
    core: &CoreRuntime,
    events: &crate::support::Events,
    session: &str,
    decisions: &[(&str, bool)],
) {
    for &(kind, accepted) in decisions {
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
async fn sql_agent_round_trip(env: &Env, id: &str, table: &str, column: &str) {
    let tool = |call: &str, input: Value| json!({"tool_calls":[{"name":"Environment","id":call,"input":input}]});
    let op = |kind: &str| json!({"op":"execute","resourceId":id,"operation":{"kind":kind,"table":table}});
    let script = json!({"id":"env-native","steps":[
        tool("discover",json!({"op":"list"})),
        tool("structure",json!({"op":"inspect","kind":"columns","table":table,"resourceId":id})),
        tool("before",op("count")),
        tool("insert",json!({"op":"execute","resourceId":id,"operation":{"kind":"insert","table":table,"fields":if column=="ID"{json!(["ID","V"])}else{json!([column])},"values":if column=="ID"{json!([7,8])}else{json!([7])}}})),
        tool("after",op("count")),
        tool("declined",json!({"op":"execute","resourceId":id,"operation":{"kind":"delete","table":table,"matchColumn":column,"matchValue":7}})),
        tool("verify",op("count")), {"text":"Verified the fixture."}]});
    let (core, mock, _, _) =
        agent_script(env, &script, &[("insert", true), ("delete", false)]).await;
    check_model_results(&mock, id);
    shutdown(core).await;
}
async fn agent_script(
    env: &Env,
    script: &Value,
    decisions: &[(&str, bool)],
) -> (
    CoreRuntime,
    piarc_testkit::MockProvider,
    std::sync::Arc<crate::support::Events>,
    String,
) {
    let (core, mock, events, session) = start_script(env, script).await;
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
    review_writes(&core, &events, &session, decisions).await;
    assert_eq!(
        events.turn_completed(&session, &turn).await["status"],
        "completed"
    );
    (core, mock, events, session)
}

async fn start_script(
    env: &Env,
    script: &Value,
) -> (
    CoreRuntime,
    piarc_testkit::MockProvider,
    std::sync::Arc<crate::support::Events>,
    String,
) {
    use piarc_testkit::{MockProvider, Scenario, ScenarioLibrary};
    let mut library = ScenarioLibrary::new();
    library
        .insert(Scenario::from_json_str("environment scenario", &script.to_string()).unwrap())
        .unwrap();
    let mock = MockProvider::start(library).await.unwrap();
    let models = env.data.join("pi/models.json");
    let config = std::fs::read_to_string(&models)
        .unwrap()
        .replace(&env.mock.anthropic_base_url(), &mock.anthropic_base_url());
    let mut config: Value = serde_json::from_str(&config).unwrap();
    // The next turn can replace the scripted loopback server at the same port.
    config["providers"]["piarc-mock"]["headers"] = json!({"Connection":"close"});
    std::fs::write(&models, serde_json::to_vec(&config).unwrap()).unwrap();
    let (core, events) = env.start(env.config(&[]));
    let session = crate::open_session(&core, env).await;
    (core, mock, events, session)
}

fn tool_result<'a>(messages: &'a Value, call: &str) -> &'a str {
    let block = messages
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["content"].as_array())
        .flatten()
        .find(|b| b["tool_use_id"] == call)
        .expect("tool receipt");
    block["content"]
        .as_str()
        .or_else(|| block["content"][0]["text"].as_str())
        .expect("text receipt")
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
        let observed: Value =
            serde_json::from_str(tool_result(&final_request["messages"], call)).unwrap();
        let count = &observed["data"]["result"]["count"];
        assert!(
            count.as_u64() == Some(value) || count.as_str() == Some(value.to_string().as_str())
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "disposable service; scripts/environments/service-integration.py --core"]
async fn object_service_approves_one_write_and_withholds_read_content() {
    use std::io::Read;
    let mut input = String::new();
    std::io::stdin()
        .take(128 * 1024)
        .read_to_string(&mut input)
        .unwrap();
    let fixture: Value = serde_json::from_str(&input).unwrap();
    let kind = fixture["kind"].as_str().unwrap();
    let env = Env::new("env-resource-service").await;
    if kind == "redis" {
        let file = env.data.join("settings.json");
        let mut settings: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        settings["modelProviders"] =
            json!({"auxiliary":{"provider":"piarc-mock","id":"mock-large"}});
        std::fs::write(file, serde_json::to_vec(&settings).unwrap()).unwrap();
    }

    let (scope, id) = open_object_service(&env, kind, &fixture).await;
    let password = fixture["password"].as_str().unwrap();
    let object = fixture["object"].as_str().unwrap();
    let execute = |call: &str, op: &str, scope: &str| {
        let verb = match op {
            "putObject" => "PUT",
            "removeObject" => "DELETE",
            _ => "GET",
        };
        let mut operation = json!({"kind":op,"object":if kind=="http"{format!("{verb} {scope}")}else{scope.into()}});
        if kind == "elasticsearch" {
            operation["document"] = json!("sample");
        }
        if op == "putObject" {
            operation["content"] = fixture["content"].clone();
        }
        json!({"tool_calls":[{"name":"Environment","id":call,"input":{"op":"execute","resourceId":id,"operation":operation}}]})
    };
    let script = json!({"id":"env-native","steps":[
        execute("outside","readObject","outside"),
        execute("write","putObject",object),execute("read","readObject",object),execute("refuse","removeObject",object),
        execute("verify","readObject",object),{"text":"Verified the scoped resource."}
    ]});
    let (core, mock, events, session) = agent_script(
        &env,
        &script,
        &[("putObject", true), ("removeObject", false)],
    )
    .await;
    check_object_results(&mock, password);
    let rows = request!(core, environment_resources, &scope).unwrap();
    let evidence = rows[0]["localResult"].as_str().unwrap();
    let view = request!(
        core,
        edit_environment_resource,
        &scope,
        &json!({"op":"localResult","id":id,"revision":rows[0]["revision"],"operation":evidence})
            .to_string()
    )
    .unwrap();
    assert!(
        view["content"]
            .as_str()
            .is_some_and(|s| !s.is_empty() && s != "null")
    );
    if kind == "redis" {
        let dest = copy_destination(&core, &scope, &fixture).await;
        disclosure_and_copy(
            &core,
            &events,
            &session,
            &scope,
            (&id, evidence),
            &dest,
            mock,
        )
        .await;
    }
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "disposable Oracle service; scripts/environments/oracle-integration.py --core"]
async fn oracle_uses_native_core_approval_and_scoped_metadata() {
    use std::io::Read;
    let mut input = String::new();
    std::io::stdin()
        .take(32768)
        .read_to_string(&mut input)
        .unwrap();
    let fixture: Value = serde_json::from_str(&input).unwrap();
    let env = Env::new("env-oracle").await;
    let (core, _) = env.start(env.config(&[]));
    let(scope,id)=create_typed(&env,&core,"oracle",json!({"host":fixture["host"].as_str().unwrap_or("127.0.0.1"),"port":fixture["port"],"user":"PIARC_FIXTURE","database":"FREEPDB1","developmentPlaintext":fixture["ca"].is_null(),"ca":fixture["ca"]})).await;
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
    assert_eq!(
        request!(
            core,
            check_environment_resource,
            &scope,
            id.clone(),
            2,
            &pins.to_string()
        )
        .unwrap()["status"],
        "authenticated"
    );
    enable_agent_writes(&core, &scope, &id, "oracle", "ENV_CHECKS").await;
    shutdown(core).await;
    sql_agent_round_trip(&env, &id, "ENV_CHECKS", "ID").await;
}

async fn disclosure_and_copy(
    core: &CoreRuntime,
    events: &crate::support::Events,
    session: &str,
    scope: &str,
    source: (&str, &str),
    dest: &str,
    mock: piarc_testkit::MockProvider,
) {
    use piarc_testkit::{MockProvider, Scenario, ScenarioLibrary};
    let (source, evidence) = source;
    let port = mock.port();
    mock.shutdown().await;
    let tool = |call: &str, input: Value| json!({"tool_calls":[{"name":"Environment","id":call,"input":input}]});
    let steps = json!({"id":"env-native","steps":[
        tool("copy",json!({"op":"copy","resourceId":dest,"source":{"resourceId":source,"operationId":evidence},"destination":{"kind":"putObject","object":"fixture:copy"}})),
        tool("confirm-copy",json!({"op":"execute","resourceId":dest,"operation":{"kind":"readObject","object":"fixture:copy"}})),
        tool("analysis",json!({"op":"analyze","resourceId":source,"operationId":evidence,"fields":["value"],"limit":1,"purpose":"Does a value exist? [[piarc-scenario:env-verdict]]"})),
        {"text":"Finished."}]});
    let mut library = ScenarioLibrary::new();
    library
        .insert(Scenario::from_json_str("resource transfer", &steps.to_string()).unwrap())
        .unwrap();
    library
        .insert(
            Scenario::from_json_str(
                "isolated verdict",
                r#"{"id":"env-verdict","steps":[{"text":"PASS"}]}"#,
            )
            .unwrap(),
        )
        .unwrap();
    let next = MockProvider::start_on(library, port).await.unwrap();
    let turn = crate::prompt(
        core,
        session,
        &crate::support::prompt_text("Check the transferred value", "env-native"),
    )
    .await;
    review_writes(
        core,
        events,
        session,
        &[("fixture:copy", true), ("Disclose selected fields", true)],
    )
    .await;
    assert_eq!(
        events.turn_completed(session, &turn).await["status"],
        "completed"
    );
    check_transfer_receipts(&next);
    compare_local_results(core, scope, source, dest).await;
    let journal = request!(
        core,
        edit_environment_resource,
        scope,
        &json!({"op":"history","id":source,"revision":4}).to_string()
    )
    .unwrap();
    assert!(
        journal
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["operation"] == "analyze"
                && r["decision"] == "approved"
                && r["status"] == "success")
    );
}

async fn open_object_service(env: &Env, kind: &str, fixture: &Value) -> (String, String) {
    let (core, _) = env.start(env.config(&[]));
    let (scope, id) = create_typed(env, &core, kind, fixture["config"].clone()).await;
    let password = fixture["password"].as_str().unwrap().to_owned();
    request!(
        core,
        replace_resource_secret,
        &scope,
        id.clone(),
        1,
        Some(password.clone())
    )
    .unwrap();
    let pins = request!(core, resolve_environment_resource, &scope, id.clone(), 2).unwrap();
    let receipt = request!(
        core,
        check_environment_resource,
        &scope,
        id.clone(),
        2,
        &pins.to_string()
    )
    .unwrap();
    assert_eq!(
        receipt["status"],
        if kind == "http" {
            "reachable"
        } else {
            "authenticated"
        }
    );
    let list = request!(core, environment_resources, &scope).unwrap();
    let mut fields = list[0]["fields"].clone();
    fields["agentAccess"] = json!(true);
    request!(core,edit_environment_resource,&scope,&json!({"op":"update","kind":kind,"id":id,"revision":list[0]["revision"],"fields":fields,"config":fixture["config"]}).to_string()).unwrap();
    shutdown(core).await;
    (scope, id)
}

fn check_object_results(mock: &piarc_testkit::MockProvider, password: &str) {
    let records = mock.records();
    let last = records.last().unwrap().body_json().unwrap();
    assert!(!last.to_string().contains(password));
    let blocks: Vec<_> = last["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|x| x["content"].as_array())
        .flatten()
        .collect();
    let result = |id: &str| {
        let value = blocks.iter().find(|v| v["tool_use_id"] == id).unwrap();
        let content = &value["content"];
        content
            .as_str()
            .or_else(|| content[0]["text"].as_str())
            .unwrap()
            .to_string()
    };
    assert!(result("outside").contains("ScopeDenied"));
    assert!(result("refuse").contains("ApprovalDenied"));
    assert_eq!(
        serde_json::from_str::<Value>(&result("write")).unwrap()["data"]["result"]["acknowledged"],
        true
    );
    for step in ["read", "verify"] {
        let reply: Value = serde_json::from_str(&result(step)).unwrap();
        assert_eq!(reply["data"]["result"]["found"], true);
        assert_eq!(reply["data"]["result"]["visibility"], "summary");
        assert!(reply["data"]["result"].get("localValue").is_none());
    }
}

async fn copy_destination(core: &CoreRuntime, scope: &str, fixture: &Value) -> String {
    let mut config = fixture["config"].clone();
    config["objects"] = json!(["fixture:copy"]);
    let mut fields = json!({"name":"Destination","alias":"destination","description":"","enabled":true,"agentAccess":false});
    request!(
        core,
        edit_environment_resource,
        scope,
        &json!({"op":"create","kind":"redis","config":config,"fields":fields}).to_string()
    )
    .unwrap();
    let rows = request!(core, environment_resources, scope).unwrap();
    let dest = rows
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["fields"]["alias"] == "destination")
        .unwrap()["id"]
        .as_str()
        .unwrap();
    request!(
        core,
        replace_resource_secret,
        scope,
        dest.into(),
        1,
        Some(fixture["password"].as_str().unwrap().to_owned())
    )
    .unwrap();
    let pins = request!(core, resolve_environment_resource, scope, dest.into(), 2).unwrap();
    request!(
        core,
        check_environment_resource,
        scope,
        dest.into(),
        2,
        &pins.to_string()
    )
    .unwrap();
    fields["agentAccess"] = json!(true);
    request!(core,edit_environment_resource,scope,&json!({"op":"update","id":dest,"revision":3,"kind":"redis","config":config,"fields":fields}).to_string()).unwrap();
    dest.to_owned()
}

fn check_transfer_receipts(next: &piarc_testkit::MockProvider) {
    let records = next.records();
    let body = records.last().unwrap().body_json().unwrap();
    let results: Vec<_> = body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["content"].as_array())
        .flatten()
        .filter(|part| {
            ["copy", "confirm-copy", "analysis"]
                .contains(&part["tool_use_id"].as_str().unwrap_or(""))
        })
        .collect();
    assert_eq!(results.len(), 3);
    for (record, expected) in results.iter().zip(["acknowledged", "found", "PASS"]) {
        assert!(
            record.to_string().contains(expected),
            "expected {expected}, tool receipt {record}, mock outcomes {:?}",
            records
                .iter()
                .map(|r| (&r.outcome, &r.violations))
                .collect::<Vec<_>>()
        );
    }
}

async fn production_revocation(fixture: &Value) {
    let env = Env::new("env-production-window").await;
    let (scope, id) = production_resource(&env, fixture).await;
    let tool = |call: &str, operation: Value| json!({"tool_calls":[{"name":"Environment","id":call,"input":{"op":"execute","resourceId":id,"operation":operation}}]});
    let steps = json!({"id":"env-native","steps":[tool("append",json!({"kind":"insert","table":"env_checks","fields":["id"],"values":[8]})),
        tool("remove",json!({"kind":"delete","table":"env_checks","matchColumn":"id","matchValue":8})),tool("verify",json!({"kind":"count","table":"env_checks"})),{"text":"Done."}]});
    let (core, mock, events, session) = start_script(&env, &steps).await;
    let t: Value = serde_json::from_str(&scope).unwrap();
    let choices = request!(
        core,
        environment_choices,
        std::path::PathBuf::from(t["workspace"].as_str().unwrap()),
        Some(session.clone()),
        None
    )
    .unwrap();
    assert!(choices["selected"].is_null());
    let bind = json!({"environment":t["environment"],"owner":t["owner"],"fingerprint":t["fingerprint"],"revision":choices["revision"]});
    request!(core, select_environment, session.clone(), &bind.to_string()).unwrap();
    let grant =
        |open| json!({"op":"productionWindow","id":id,"revision":4,"open":open}).to_string();
    request!(core, edit_environment_resource, &scope, &grant(true)).unwrap();
    assert_eq!(
        request!(core, environment_resources, &scope).unwrap()[0]["productionWindowOpen"],
        true
    );
    let turn = crate::prompt(
        &core,
        &session,
        &crate::support::prompt_text("Exercise the production fixture", "env-native"),
    )
    .await;
    review_writes(&core, &events, &session, &[("insert", true)]).await;
    events
        .until("second production write at approval", |route, v| {
            route == "core/sessions"
                && v["sessions"].as_array().is_some_and(|rows| {
                    rows.iter().any(|r| {
                        r["id"] == session
                            && r["approvals"].as_array().is_some_and(|cs| {
                                cs.iter().any(|c| {
                                    c["tool"] == "EnvironmentChange"
                                        && c["command"]
                                            .as_str()
                                            .is_some_and(|s| s.contains("delete"))
                                })
                            })
                    })
                })
        })
        .await;
    request!(core, edit_environment_resource, &scope, &grant(false)).unwrap();
    review_writes(&core, &events, &session, &[("delete", true)]).await;
    assert_eq!(
        events.turn_completed(&session, &turn).await["status"],
        "completed"
    );
    let records = mock.records();
    let last = records.last().unwrap().body_json().unwrap();
    let messages = &last["messages"];
    assert!(
        messages
            .to_string()
            .contains("ProductionWriteGrantRequired")
    );
    let reply: Value = serde_json::from_str(tool_result(messages, "verify")).unwrap();
    assert!(reply["data"]["result"]["count"] == 2 || reply["data"]["result"]["count"] == "2");
    shutdown(core).await;
}

async fn compare_local_results(core: &CoreRuntime, scope: &str, source: &str, destination: &str) {
    let rows = request!(core, environment_resources, scope).unwrap();
    let mut values = Vec::new();
    for id in [source, destination] {
        let r = rows
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == id)
            .unwrap();
        let v=request!(core,edit_environment_resource,scope,&json!({"op":"localResult","id":id,"revision":r["revision"],"operation":r["localResult"]}).to_string()).unwrap();
        values.push(v["content"].as_str().unwrap().to_owned());
    }
    assert!(
        values[0] == values[1],
        "the destination must contain the exact approved source value"
    );
}

async fn production_resource(env: &Env, fixture: &Value) -> (String, String) {
    let (core, _) = env.start(env.config(&[]));
    let (scope,id)=create_in(env,&core,"mysql",json!({"host":"127.0.0.1","port":fixture["port"],"ca":fixture["ca"],"database":"fixture","user":"piarc_fixture","developmentPlaintext":false}),"production").await;
    request!(
        core,
        replace_resource_secret,
        &scope,
        id.clone(),
        1,
        Some(fixture["password"].as_str().unwrap().into())
    )
    .unwrap();
    let pins = request!(core, resolve_environment_resource, &scope, id.clone(), 2).unwrap();
    assert_eq!(
        request!(
            core,
            check_environment_resource,
            &scope,
            id.clone(),
            2,
            &pins.to_string()
        )
        .unwrap()["status"],
        "authenticated"
    );
    enable_agent_writes(&core, &scope, &id, "mysql", "env_checks").await;
    shutdown(core).await;
    (scope, id)
}
