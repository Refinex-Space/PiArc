//! H13: measure only structure and sizes from real, synthetic main-session requests.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use piarc_core::sessions::Op;
use piarc_testkit::{RequestRecord, parse_request};
use serde_json::{Value, json};

use crate::support::{Env, answer, prompt_text, reply, shutdown};
use crate::{open_session, prompt};

const SCENARIO: &str = "profile-context";
const ROOT_RULE: &str = "Treat the synthetic report as provisional.";
const UNUSED_RULE: &str = "UNSELECTED-FALLBACK-INSTRUCTIONS";
const SKILL_BODY: &str = "SYNTHETIC-ROUTING-BODY";

fn configure(env: &Env, profile: &str, window: u32) {
    let path = env.data.join("pi").join("models.json");
    let mut models: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    models["providers"]["piarc-mock"]["models"][0]["contextWindow"] = json!(window);
    fs::write(path, models.to_string()).unwrap();
    let settings =
        json!({"modelProviders":{"models":{"piarc-mock/mock-large":{"toolProfile":profile}}}});
    fs::write(env.data.join("settings.json"), settings.to_string()).unwrap();
    fs::write(env.ws.join("CLAUDE.md"), ROOT_RULE).unwrap();
    fs::write(env.ws.join("AGENTS.md"), UNUSED_RULE.repeat(200)).unwrap();
    let skill = env.ws.join(".piarc").join("skills").join("queue-routing");
    fs::create_dir_all(&skill).unwrap();
    fs::write(
        skill.join("SKILL.md"),
        format!("---\ndescription: Inspect queue routing when requested\n---\n{SKILL_BODY}\n"),
    )
    .unwrap();
    fs::write(env.ws.join("facts.txt"), "queue observation\n".repeat(100)).unwrap();
    fs::write(
        env.ws.join("rows.txt"),
        format!("match {}\n", "z".repeat(600)).repeat(100),
    )
    .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn paired_profile_and_window_requests_preserve_project_rules_and_bound_tool_results() {
    for window in [32_000, 200_000] {
        for profile in ["default", "conservative"] {
            // Reuse the same path spelling in each independently recreated environment.
            let env = Env::new(SCENARIO).await;
            configure(&env, profile, window);
            let (core, events) = env.start(env.config(&[]));
            let id = open_session(&core, &env).await;
            let turn = prompt(
                &core,
                &id,
                &prompt_text("Inspect the report twice and search the rows.", SCENARIO),
            )
            .await;
            assert_eq!(
                events.turn_completed(&id, &turn).await["status"],
                "completed"
            );
            let (done, rx) = reply();
            core.session_op(id, Op::ContextUsage, done)
                .expect("context usage queued");
            let usage = answer(rx).await.expect("context usage");
            assert_eq!(usage["contextWindow"], window);
            measure(&env, &env.requests(SCENARIO), profile, window);
            shutdown(core).await;
        }
    }
}

fn measure(env: &Env, requests: &[RequestRecord], profile: &str, window: u32) {
    assert_eq!(requests.len(), 4);
    assert!(requests.iter().all(RequestRecord::is_valid));
    let first = requests[0].body_json().unwrap();
    let last = requests[3].body_json().unwrap();
    assert_eq!(first["system"], last["system"]);
    assert_eq!(first["tools"], last["tools"]);
    let wire = parse_request(requests[3].format.unwrap(), &last).expect("parsed request");
    let system = wire.system_texts.concat();
    assert_eq!(system.matches(ROOT_RULE).count(), 1);
    assert!(!system.contains(UNUSED_RULE));
    let indexed = system.matches("- queue-routing:").count();
    assert!(indexed <= 1);
    if profile == "default" {
        assert_eq!(indexed, 1);
    }
    assert!(!requests.iter().any(|r| r.body.contains(SKILL_BODY)));
    let offers_skill = wire
        .tools
        .iter()
        .any(|tool| tool.name.as_deref() == Some("Skill"));
    assert_eq!(offers_skill, profile == "default");
    let results = wire
        .messages
        .iter()
        .flat_map(|m| &m.tool_result_contents)
        .map(|r| (r.id.as_str(), r.text.as_str()))
        .collect::<BTreeMap<_, _>>();
    let read = results["first"];
    let stub = results["same"];
    let preview = results["search"];
    assert!(read.contains("queue observation"));
    assert!(stub.contains("unchanged since your last Read"));
    assert!(!stub.contains("queue observation"));
    let path = preview
        .split_once("The whole result is saved in ")
        .unwrap()
        .1
        .split_once(": read it in parts")
        .unwrap()
        .0;
    let spill_path = Path::new(path).canonicalize().unwrap();
    assert!(spill_path.starts_with(env.data.canonicalize().unwrap()));
    let spilled = fs::read_to_string(spill_path).unwrap();
    assert!(spilled.contains("rows.txt:50: match"));
    assert!(!preview.contains("rows.txt:50: match"));
    let units = |text: &str| text.encode_utf16().count();
    let sections = [
        "identity",
        "tool_guidance",
        "project_context",
        "skills",
        "environment",
    ]
    .map(|tag| {
        let body = system.split_once(&format!("<{tag}>\n")).map(|(_, tail)| {
            tail.split_once(&format!("\n</{tag}>"))
                .expect("closed section")
                .0
        });
        (tag, body.map_or(0, units))
    });
    let counts = json!({
        "profile": profile,
        "window": window,
        "requests": requests.len(),
        "system": units(&system),
        "sections": sections,
        "tools": wire.tools.len(),
        "toolsJson": units(&first["tools"].to_string()),
        "skillTool": offers_skill,
        "skillIndexEntries": indexed,
        "rootRuleBytes": ROOT_RULE.len(),
        "read": units(read),
        "repeat": units(stub),
        "spill": units(&spilled),
        "preview": units(preview),
        "finalReminderMarkers": requests[3].body.matches("[PiArc reminder]").count()
    });
    println!("H13 request units {counts}");
}
