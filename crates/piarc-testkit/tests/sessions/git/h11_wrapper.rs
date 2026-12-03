//! Official Apache Wrapper, a real compiler, and a failing or passing project process.
use super::{config, open, trust};
use crate::support::{Env, prompt_text, shutdown};
use piarc_core::tool_io::CommandEnv;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

const SCENARIO: &str = "h11-official-maven";
const WRAPPER_SHA: &str = "cae96cef89ebea3531221f4ae17c23cf8edf67d00eae8306d4186ae1bbed4d02";
const DISTRIBUTION_SHA: &str = "305773a68d6ddfd413df58c82b3f8050e89778e777f3a745c8e5b8cbea4018ef";
const DISTRIBUTION: &str = "https://repo.maven.apache.org/maven2/org/apache/maven/apache-maven/3.9.12/apache-maven-3.9.12-bin.zip";
const BUILD: &str = r#"MAVEN_SKIP_RC=1 MAVEN_USER_HOME="$PWD/.wrapper-home" ./mvnw -o -B --no-transfer-progress -gs public-settings.xml -s public-settings.xml -Dmaven.repo.local="$PWD/.offline-repo" test"#;

fn copy_tree(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).expect("fixture directory");
    for entry in std::fs::read_dir(from).expect("public fixture inputs") {
        let entry = entry.expect("fixture entry");
        let target = to.join(entry.file_name());
        let kind = entry.file_type().unwrap();
        if kind.is_dir() {
            copy_tree(&entry.path(), &target);
        } else {
            assert!(kind.is_file(), "unexpected link in prepared Maven inputs");
            std::fs::copy(entry.path(), target).expect("copy public fixture file");
        }
    }
}

fn workspace(project: &Path, inputs: &Path) {
    for (name, expected) in [
        ("mvnw", WRAPPER_SHA),
        ("apache-maven-3.9.12-bin.zip", DISTRIBUTION_SHA),
    ] {
        let actual = Sha256::digest(std::fs::read(inputs.join(name)).unwrap());
        for (i, byte) in actual.iter().enumerate() {
            let offset = i * 2;
            assert_eq!(
                *byte,
                u8::from_str_radix(&expected[offset..offset + 2], 16).unwrap()
            );
        }
    }
    copy_tree(&inputs.join("wrapper-home"), &project.join(".wrapper-home"));
    copy_tree(&inputs.join("repository"), &project.join(".offline-repo"));
    std::fs::copy(
        inputs.join("public-settings.xml"),
        project.join("public-settings.xml"),
    )
    .unwrap();
    std::fs::copy(inputs.join("mvnw"), project.join("mvnw")).unwrap();
    std::fs::create_dir_all(project.join(".mvn/wrapper")).unwrap();
    std::fs::write(
        project.join(".mvn/wrapper/maven-wrapper.properties"),
        format!("distributionUrl={DISTRIBUTION}\ndistributionSha256Sum={DISTRIBUTION_SHA}\n"),
    )
    .unwrap();
    std::fs::create_dir_all(project.join("src")).unwrap();
    std::fs::write(
        project.join("src/ProjectCheck.java"),
        include_str!("h11-maven/src/ProjectCheck.java"),
    )
    .unwrap();
    std::fs::write(project.join("pom.xml"), include_str!("h11-maven/pom.xml")).unwrap();
    std::fs::write(project.join(".java-version"), "17\n").unwrap();
    std::fs::write(project.join("units.txt"), "4\n").unwrap();
}

const AMBIENT: &str = r#"printf '%s' "$JAVA_HOME" > final-java-home.txt"#;
fn scoped_build(jdk: &Path) -> String {
    let home = jdk
        .to_str()
        .expect("UTF-8 fixture JDK path")
        .replace('\'', "'\\''");
    format!("JAVA_HOME='{home}' {BUILD}")
}

fn scenario(jdk: &Path) -> piarc_testkit::Scenario {
    let script = json!({"id":SCENARIO,"steps":[
        {"tool_calls":[{"id":"original-jdk","name":"Bash","input":{"command":BUILD}}]},
        {"tool_calls":[{"id":"jdk-facts","name":"WorkspaceCapabilities",
            "input":{"capability":"java","relevance":"required","purpose":"Select JDK 17 for the failed original Maven test"}}]},
        {"tool_calls":[{"id":"scoped-jdk","name":"Bash","input":{"command":scoped_build(jdk)}}]},
        {"tool_calls":[{"id":"ambient","name":"Bash","input":{"command":AMBIENT}}]},
        {"text":"The project check returned its own result."}
    ]});
    piarc_testkit::Scenario::from_json_str(SCENARIO, &script.to_string())
        .expect("strict model scenario")
}

fn facts(requests: &[piarc_testkit::RequestRecord]) -> Value {
    for request in requests {
        let body: Value = serde_json::from_str(&request.body).unwrap();
        for turn in body["messages"].as_array().into_iter().flatten() {
            for block in turn["content"].as_array().into_iter().flatten() {
                if block["tool_use_id"] == "jdk-facts" {
                    let content = &block["content"];
                    let text = content
                        .as_str()
                        .or_else(|| content[0]["text"].as_str())
                        .unwrap();
                    return serde_json::from_str(text).expect("Core capability evidence");
                }
            }
        }
    }
    panic!("missing Java capability result");
}

async fn approve_command(
    core: &piarc_core::CoreRuntime,
    events: &crate::support::Events,
    id: &str,
    command: &str,
) {
    fn matching<'a>(v: &'a Value, id: &str, command: &str) -> Option<&'a Value> {
        v["sessions"].as_array()?.iter().find(|s| s["id"] == id)?["approvals"]
            .as_array()?
            .iter()
            .find(|card| card["tool"] == "Bash" && card["command"] == command)
    }
    // The previous step is a real Maven build; a cold JVM on Windows can use most of the default.
    let snap = events
        .until_within(
            "Maven command approval",
            std::time::Duration::from_secs(120),
            |route, v| route == "core/sessions" && matching(v, id, command).is_some(),
        )
        .await;
    let card = serde_json::from_value(matching(&snap, id, command).unwrap().clone()).unwrap();
    let (done, rx) = crate::support::reply();
    core.answer_approval(crate::permissions::allow(&card), done)
        .unwrap();
    assert_eq!(
        crate::support::answer(rx).await.unwrap()["status"],
        "applied"
    );
}

fn java(home: &Path) -> PathBuf {
    home.join("bin")
        .join(if cfg!(windows) { "java.exe" } else { "java" })
}

/// Whether Core can list this JDK as a machine installation. macOS runs require one; Windows
/// only searches the vendor directories under Program Files.
fn machine_jdk(jdk: &Path) -> bool {
    if !cfg!(windows) {
        return true;
    }
    let Ok(jdk) = jdk.canonicalize() else {
        return false;
    };
    ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"]
        .into_iter()
        .filter_map(std::env::var_os)
        .flat_map(|dir| {
            ["Java", "Eclipse Adoptium", "Zulu", "Microsoft"].map(|v| Path::new(&dir).join(v))
        })
        .filter_map(|root| root.canonicalize().ok())
        .any(|root| jdk.starts_with(root))
}

fn check_jvms(ws: &Path, jdk: &Path, other: &Path) -> String {
    let evidence = std::fs::read_to_string(ws.join("target/project-check.txt"))
        .expect("two actual Maven test JVMs");
    let rows: Vec<_> = evidence
        .lines()
        .map(|l| l.split('\t').collect::<Vec<_>>())
        .collect();
    assert_eq!(rows.len(), 2, "{evidence}");
    assert_ne!(rows[0][0], "17");
    assert_eq!(
        Path::new(rows[0][1]).canonicalize().unwrap(),
        other.canonicalize().unwrap()
    );
    assert_eq!(rows[0][2], "false");
    assert_eq!(rows[1][0], "17");
    assert_eq!(
        Path::new(rows[1][1]).canonicalize().unwrap(),
        jdk.canonicalize().unwrap()
    );
    assert_eq!(rows[1][2], "true");
    assert!(ws.join("target/classes/ProjectCheck.class").is_file());
    assert_eq!(
        PathBuf::from(std::fs::read_to_string(ws.join("final-java-home.txt")).unwrap())
            .canonicalize()
            .unwrap(),
        other.canonicalize().unwrap()
    );
    rows[0][0].to_owned()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_official_wrapper_reuses_the_selected_jdk_for_the_original_offline_test() {
    let (Some(inputs), Some(jdk), Some(other)) = (
        std::env::var_os("PIARC_H11_MAVEN_ASSETS"),
        std::env::var_os("PIARC_H11_JDK17"),
        std::env::var_os("PIARC_H11_OTHER_JDK"),
    ) else {
        eprintln!("NOT RUN: supply the official Maven inputs and two installed JDKs (H11)");
        return;
    };
    let (inputs, jdk, other) = (
        PathBuf::from(inputs),
        PathBuf::from(jdk),
        PathBuf::from(other),
    );
    let env = Env::with_scenario("official Maven wrapper", Some(scenario(&jdk))).await;
    workspace(&env.ws, &inputs);
    std::fs::write(env.data.join("settings.json"), r#"{}"#).unwrap();
    let mut cfg = config(&env);
    let Some(CommandEnv::Fixed(values)) = &mut cfg.command_env else {
        panic!("fixture command environment")
    };
    values.retain(|(k, _)| !k.eq_ignore_ascii_case("JAVA_HOME") && !k.eq_ignore_ascii_case("PATH"));
    values.push(("JAVA_HOME".into(), other.as_os_str().to_owned()));
    values.push((
        "PATH".into(),
        std::env::join_paths([
            other.join("bin"),
            PathBuf::from("/usr/bin"),
            PathBuf::from("/bin"),
        ])
        .unwrap(),
    ));
    let (core, events) = env.start(cfg);
    let id = open(&core, &env).await;
    trust(&core, &env.ws).await;
    let turn = crate::prompt(
        &core,
        &id,
        &prompt_text("Run the project test on its declared JDK.", SCENARIO),
    )
    .await;
    approve_command(&core, &events, &id, BUILD).await;
    approve_command(&core, &events, &id, &scoped_build(&jdk)).await;
    approve_command(&core, &events, &id, AMBIENT).await;
    events.turn_completed(&id, &turn).await;
    let previous_feature = check_jvms(&env.ws, &jdk, &other);
    let discovery = check_discovery(&facts(&env.requests(SCENARIO)), &jdk, &other);
    let history = crate::window(&core, &id, None).await;
    let commands = history["verification"].as_array().unwrap();
    assert!(commands.iter().any(|r| r["exitCode"] == 1), "{commands:?}");
    assert!(commands.iter().any(|r| r["exitCode"] == 0), "{commands:?}");
    if let Some(out) = std::env::var_os("PIARC_H11_EVIDENCE") {
        std::fs::write(Path::new(&out).join("official-maven-wrapper.json"),serde_json::to_vec_pretty(&json!({
            "wrapper":"3.3.4","maven":"3.9.12","offline":true,"projectChecks":[
                {"jdkFeature":previous_feature,"passed":false},{"jdkFeature":"17","passed":true}],
            "discovery":discovery,"selectedPathMatchesJvm":true,"ambientJavaHomePreserved":true,"generatedClass":true,"productionSteps":env.requests(SCENARIO).len()
        })).unwrap()).unwrap();
    }
    shutdown(core).await;
}

/// The Java facts Core gave the model before the scoped build.
fn check_discovery(observed: &Value, jdk: &Path, other: &Path) -> &'static str {
    let candidate = &observed["java"]["program"];
    if machine_jdk(jdk) {
        assert_eq!(candidate["availability"], "unknown", "{observed}");
        assert_eq!(candidate["source"], "installedJdk");
        assert_eq!(candidate["limit"], "unverifiedProgram");
        assert_eq!(candidate["declaredCompatibility"], "available");
        assert!(
            candidate["declaredVersion"]
                .as_str()
                .unwrap()
                .starts_with("17.")
        );
        assert!(candidate.get("checkedAtMs").is_none() && candidate.get("version").is_none());
        assert_eq!(
            Path::new(candidate["path"].as_str().unwrap())
                .canonicalize()
                .unwrap(),
            java(jdk).canonicalize().unwrap()
        );
        "releaseMetadataOnly"
    } else {
        // Core only lists machine JDKs from fixed installation roots. A user-selected JDK
        // elsewhere still runs through the scoped command, but is never offered as discovered.
        eprintln!("NOT RUN installed-JDK discovery: the JDK 17 is outside the machine JDK roots");
        assert_eq!(candidate["source"], "javaHome", "{observed}");
        assert_ne!(
            candidate["declaredCompatibility"], "available",
            "{observed}"
        );
        assert_eq!(
            Path::new(candidate["path"].as_str().unwrap())
                .canonicalize()
                .unwrap(),
            java(other).canonicalize().unwrap()
        );
        "notRun"
    }
}
