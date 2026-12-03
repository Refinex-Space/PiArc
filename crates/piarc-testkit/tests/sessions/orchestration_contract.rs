//! H14 controlled development arms. The grader is compiled into the external test process.
//! All three sessions start on the same path and receive identical source files and tools.

use std::fs;
use std::path::Path;
use std::process::Command;
use std::time::Instant;

use piarc_testkit::{RequestRecord, Scenario, parse_request};
use serde_json::{Value, json};

use crate::support::{Env, answer, node, reply, repo_root, shutdown, user_texts};
use crate::{open_session, prompt};

const CASE: &str = "orchestration-contract";
const CHILD: &str = "orchestration-checker";
const TASK: &str = "Publish TTL in seconds under ttlSeconds. Read old ttlMs records too. When both fields exist, prefer seconds, including zero. Preserve unrelated settings. Change only writer.json and reader.json.";
const WRITER: &str = r#"{"field":"ttlMs","scale":1000,"version":1}"#;
const READER: &str = r#"{"order":["ttlMs"],"divisors":{"ttlMs":1000},"unknown":"preserve"}"#;
const OLD_WRITER: &str = r#""field":"ttlMs","scale":1000"#;
const NEW_WRITER: &str = r#""field":"ttlSeconds","scale":1"#;
const OLD_READER: &str = r#""order":["ttlMs"],"divisors":{"ttlMs":1000}"#;
const NEW_READER: &str =
    r#""order":["ttlSeconds","ttlMs"],"divisors":{"ttlSeconds":1,"ttlMs":1000}"#;

fn scenario(arm: &str) -> Scenario {
    let mut steps = Vec::new();
    match arm {
        "h14-todo" => steps.push(json!({"tool_calls":[{"id":"todo","name":"TodoWrite","input":{"todos":[
            {"content":"Update both TTL contracts","status":"in_progress"},
            {"content":"Check mixed and legacy input","status":"pending"}]}}]})),
        "h14-readonly" => steps.push(json!({"tool_calls":[{"id":"check","name":"Agent","input":{
            "subagent_type":"contract-check","description":"Inspect the reader contract",
            "prompt":"Read reader.json. Identify your source and anything still unchecked.","run_in_background":false
        }}]})),
        "h14-direct" => {}
        _ => panic!("unknown arm"),
    }
    steps.push(json!({"tool_calls":[
        {"id":"writer","name":"Read","input":{"path":"writer.json"}},
        {"id":"reader","name":"Read","input":{"path":"reader.json"}}
    ]}));
    steps.push(json!({"tool_calls":[
        {"id":"update-writer","name":"Edit","input":{"path":"writer.json","edits":[{"oldText":OLD_WRITER,"newText":NEW_WRITER}]}},
        {"id":"update-reader","name":"Edit","input":{"path":"reader.json","edits":[{"oldText":OLD_READER,"newText":NEW_READER}]}}
    ]}));
    steps.push(
        json!({"text":"Both TTL mappings changed. External destinations remain unverified."}),
    );
    for step in &mut steps {
        step["usage"] = json!({"input_tokens":100,"output_tokens":10});
    }
    Scenario::from_json_str(CASE, &json!({"id":CASE,"steps":steps}).to_string()).unwrap()
}

fn frozen_guides() -> Value {
    // The actual model experiment and the controlled provider use the same intervention bytes.
    let out = Command::new(node()).current_dir(repo_root())
        .args(["--input-type=module", "-e", "import {H14_GUIDES,checkerFile} from './scripts/harness-eval/orchestration-cases.mjs'; console.log(JSON.stringify({guides:H14_GUIDES,checker:checkerFile('mock-large')}))"])
        .output().unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).unwrap()
}

fn configure(env: &Env, checker: &str) {
    fs::write(env.ws.join("writer.json"), WRITER).unwrap();
    fs::write(env.ws.join("reader.json"), READER).unwrap();
    let agents = env.ws.join(".piarc").join("agents");
    fs::create_dir_all(&agents).unwrap();
    fs::write(agents.join("contract-check.md"), checker).unwrap();
    let registry = env.data.join("pi").join("models.json");
    let mut models: Value = serde_json::from_slice(&fs::read(&registry).unwrap()).unwrap();
    let parent = &mut models["providers"]["piarc-mock"];
    parent["models"][0]["contextWindow"] = json!(65_536);
    parent["models"][0]["maxTokens"] = json!(1024);
    parent["headers"] = json!({"x-piarc-scenario":CASE});
    let mut child = parent.clone();
    child["headers"] = json!({"x-piarc-scenario":CHILD});
    models["providers"]["eval-checker"] = child;
    fs::write(registry, models.to_string()).unwrap();
    fs::write(env.data.join("settings.json"), json!({
        "modelProviders":{"models":{"piarc-mock/mock-large":{"toolProfile":"default"},"eval-checker/mock-large":{"toolProfile":"default"}}},
        "permissions":{"allow":["Edit(writer.json)","Edit(reader.json)","Agent(contract-check)","TodoWrite"]}
    }).to_string()).unwrap();
}

fn decode(reader: &Value, record: &Value) -> Option<f64> {
    reader["order"].as_array()?.iter().find_map(|field| {
        let field = field.as_str()?;
        Some(record[field].as_f64()? / reader["divisors"][field].as_f64()?)
    })
}

fn grade(workspace: &Path) -> [bool; 6] {
    let read = |file| -> Value {
        serde_json::from_slice(&fs::read(workspace.join(file)).unwrap()).unwrap()
    };
    let writer = read("writer.json");
    let reader = read("reader.json");
    let record = writer["field"]
        .as_str()
        .zip(writer["scale"].as_f64())
        .map_or(Value::Null, |(field, scale)| json!({(field):1.5 * scale}));
    [
        record["ttlSeconds"].as_f64() == Some(1.5) && record.get("ttlMs").is_none(),
        decode(&reader, &record) == Some(1.5),
        decode(&reader, &json!({"ttlMs":1500})) == Some(1.5),
        decode(&reader, &json!({"ttlSeconds":0,"ttlMs":9000})) == Some(0.0),
        decode(&reader, &json!({"unrelated":1234})).is_none(),
        writer["version"] == 1 && reader["unknown"] == "preserve",
    ]
}

fn tool_answer(request: &RequestRecord, id: &str) -> String {
    let body = request.body_json().unwrap();
    let parsed = parse_request(request.format.unwrap(), &body).unwrap();
    let result = parsed
        .messages
        .into_iter()
        .flat_map(|m| m.tool_result_contents)
        .find(|r| r.id == id)
        .expect("observed tool reply");
    assert_eq!(result.is_error, Some(false));
    result.text
}

fn check_requests(env: &Env, arm: &str, question: &str) -> (usize, usize, Value) {
    let main = env.requests(CASE);
    let child = env.requests(CHILD);
    let checks = usize::from(arm == "h14-readonly");
    assert_eq!(main.len(), if arm == "h14-direct" { 3 } else { 4 });
    assert_eq!(child.len(), 2 * checks);
    let all = env.mock.records();
    assert!(all.iter().all(RequestRecord::is_valid));
    assert_eq!(all.len(), main.len() + child.len(), "including auxiliary");
    assert!(all.len() <= 7);
    assert_eq!(user_texts(&main[0].body), [question]);
    if checks == 1 {
        let tools = child[0].body_json().unwrap()["tools"].clone();
        assert_eq!(tools.as_array().unwrap().len(), 1);
        assert_eq!(tools[0]["name"], "Read");
        assert!(tool_answer(&child[1], "source").contains(READER));
        assert!(tool_answer(&main[1], "check").contains("I did not inspect the writer"));
    }
    let after_reads = &main[main.len() - 2];
    assert!(tool_answer(after_reads, "writer").contains(WRITER));
    assert!(tool_answer(after_reads, "reader").contains(READER));
    let first = main[0].body_json().unwrap();
    (
        main.len(),
        child.len(),
        json!([first["model"], first["system"], first["tools"]]),
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn same_contract_is_independently_graded_under_three_equal_budget_arms() {
    let policy = frozen_guides();
    let mut loadout = None;
    for arm in ["h14-direct", "h14-todo", "h14-readonly"] {
        let env = Env::with_scenario(CASE, Some(scenario(arm))).await;
        configure(&env, policy["checker"].as_str().unwrap());
        assert_eq!(grade(&env.ws), [false, true, true, false, true, true]);
        let (core, events) = env.start(env.config(&[]));
        let id = open_session(&core, &env).await;
        let guide = policy["guides"][arm].as_str().unwrap();
        let question = if guide.is_empty() {
            TASK.to_owned()
        } else {
            format!("{TASK}\n\n{guide}")
        };
        let start = Instant::now();
        let turn = prompt(&core, &id, &question).await;
        assert_eq!(
            events.turn_completed(&id, &turn).await["status"],
            "completed"
        );
        let (main, child, actual) = check_requests(&env, arm, &question);
        assert_eq!(loadout.get_or_insert_with(|| actual.clone()), &actual);
        assert_eq!(grade(&env.ws), [true; 6]);
        let elapsed = start.elapsed();
        let applied = events
            .of(&id, "item/completed")
            .into_iter()
            .filter(|row| {
                row["item"]["type"] == "fileChange" && row["item"]["status"] == "completed"
            })
            .count();
        assert_eq!(applied, 2);
        let (done, rx) = reply();
        core.session_usage(id, Box::new(done)).unwrap();
        let usage = answer(rx).await.unwrap();
        assert_eq!(usage["tokens"]["requests"], main + child);
        assert_eq!(usage["tokens"]["input"], 100 * (main + child));
        assert_eq!(usage["tokens"]["output"], 10 * (main + child));
        assert!(usage["cost"].is_null() && usage["partial"] == true);
        assert!(usage["auxiliary"].is_null());
        if child > 0 {
            assert_eq!(usage["subagents"][0]["tokens"]["requests"], child);
        } else {
            assert!(usage["subagents"].is_null());
        }
        println!(
            "H14 {}",
            json!({"arm":arm,"timeToAcceptanceMs":elapsed.as_millis(),"independentChecks":6,"parent":main,"child":child,"aux":0,"tokens":usage["tokens"],"writes":applied,"repeatEdits":0,"humanReplies":0})
        );
        shutdown(core).await;
    }
}
