//! ADR-0082: the Agent Hosts' proxy. A new proxy restarts the idle Agent Host with it, the
//! loopback stays direct, and the same proxy again changes nothing.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{Value, json};
use std::sync::{Arc, atomic::Ordering};
use tokio::io::AsyncWriteExt as _;
use tokio::net::TcpStream;

use crate::permissions::{allow, pending};
use crate::support::{Env, answer, prompt_text, reply, shutdown};
use crate::{open_session, prompt};

/// Starts the Agent Host through a wrapper that appends its pid and proxy variables to the
/// returned file at every start (in the Agent Host's own directory, which its Seatbelt profile
/// lets it write).
fn record_host_env(env: &Env, config: &mut piarc_core::CoreConfig) -> PathBuf {
    let Some(piarc_core::agent_host::AgentHostLaunch::Custom { bundle, .. }) =
        &mut config.sessions.launch
    else {
        panic!("expected development host")
    };
    let wrapper = env.root.join("proxy-host.mjs");
    let starts = env.data.join("agent-host").join("starts.jsonl");
    std::fs::write(
        &wrapper,
        format!(
            "import {{appendFileSync}} from 'node:fs';\nimport {{pathToFileURL}} from 'node:url';\n\
             appendFileSync({}, JSON.stringify({{pid: process.pid, https: process.env.HTTPS_PROXY ?? null, http: process.env.HTTP_PROXY ?? null, noProxy: process.env.NO_PROXY ?? null, useEnv: process.env.NODE_USE_ENV_PROXY ?? null}}) + '\\n');\n\
             await import(pathToFileURL({}).href);",
            serde_json::to_string(&starts).expect("path"),
            serde_json::to_string(bundle).expect("bundle"),
        ),
    )
    .expect("wrapper");
    *bundle = wrapper;
    starts
}

fn read_starts(file: &Path) -> Vec<Value> {
    std::fs::read_to_string(file)
        .unwrap_or_default()
        .lines()
        .map(|line| serde_json::from_str(line).expect("a start record"))
        .collect()
}

/// Waits (30 s at most) until `file` lists `count` starts.
async fn starts(file: &Path, count: usize) -> Vec<Value> {
    for _ in 0..300 {
        let seen = read_starts(file);
        if seen.len() >= count {
            return seen;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!(
        "no Agent Host start {count} within 30 s: {:?}",
        read_starts(file)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_new_proxy_restarts_the_idle_host_with_it_and_the_loopback_stays_direct() {
    let env = Env::new("proxy 代理").await;
    let mut config = env.config(&[]);
    let file = record_host_env(&env, &mut config);
    let (core, events) = env.start(config);
    let id = open_session(&core, &env).await;
    let first = starts(&file, 1).await;
    assert!(first[0]["https"].is_null(), "{first:?}");

    // The system's proxy as the main process resolves it (the choice is `auto` by default).
    core.set_system_proxy(Some("HTTP://127.0.0.1:9/".into()))
        .expect("set the system proxy");
    let second = starts(&file, 2).await;
    assert_ne!(second[1]["pid"], second[0]["pid"]);
    assert_eq!(second[1]["https"], "http://127.0.0.1:9");
    assert_eq!(second[1]["http"], "http://127.0.0.1:9");
    assert_eq!(second[1]["noProxy"], "localhost,127.0.0.1,::1,[::1]");
    assert_eq!(second[1]["useEnv"], "1");

    // The session reopened on the new process and reaches the loopback model directly: the
    // proxy at port 9 would refuse.
    let turn = prompt(&core, &id, &prompt_text("Through no proxy", "chat")).await;
    assert_eq!(
        events.turn_completed(&id, &turn).await["status"],
        "completed"
    );

    // The same proxy again: nothing restarts.
    core.set_system_proxy(Some("http://127.0.0.1:9".into()))
        .expect("set it again");
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(read_starts(&file).len(), 2);
    shutdown(core).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_running_turn_finishes_on_the_old_host_and_the_proxy_applies_after_it() {
    let env = Env::new("proxy busy 代理").await;
    let mut config = env.config(&[]);
    let file = record_host_env(&env, &mut config);
    let (core, events) = env.start(config);
    let id = open_session(&core, &env).await;
    starts(&file, 1).await;
    // The turn waits for an approval: the session is busy.
    let turn = prompt(&core, &id, &prompt_text("Write.", "pending-approval")).await;
    let (card, _) = pending(&events, &id).await;
    core.set_system_proxy(Some("http://127.0.0.1:9".into()))
        .expect("set the system proxy");
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(read_starts(&file).len(), 1, "no restart while a turn runs");
    let (done, rx) = reply();
    core.answer_approval(allow(&card), done).expect("queued");
    answer(rx).await.expect("answered");
    assert_eq!(
        events.turn_completed(&id, &turn).await["status"],
        "completed"
    );
    // Once idle, the Agent Host restarts with the proxy.
    let after = starts(&file, 2).await;
    assert_eq!(after[1]["https"], "http://127.0.0.1:9");
    shutdown(core).await;
}

#[path = "../../../piarc-core/tests/harness_network_routes/loopback.rs"]
mod loopback;

/// A normal mock-provider turn reaches the policy gate, the production exec path and the
/// actual background process; an already running browser partition cannot use its listener.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn granted_background_command_uses_its_route_until_exit_and_the_browser_cannot_borrow_it() {
    let origin = loopback::Origin::start().await;
    let relay = loopback::Relay::start(origin.port, 200).await;
    let scenario = "h08-granted-route";
    let env = command_environment(scenario, origin.port, &relay.url).await;
    let settings = env.data.join("settings.json");
    let mut config = env.config(&[]);
    config.sandbox.network = Arc::new(piarc_core::tool_io::SandboxTestNetwork::new(vec![(
        "route.test".into(),
        origin.port,
    )]));
    let (core, events) = env.start(config);
    let (done, rx) = reply();
    core.browser_proxy(
        json!({"partition":"piarc-browser-h08","localNames":[],"deniedPorts":[]}).to_string(),
        done,
    )
    .unwrap();
    let browser = answer(rx).await.unwrap()["port"]
        .as_u64()
        .and_then(|v| u16::try_from(v).ok())
        .unwrap();
    let id = open_session(&core, &env).await;
    let turn = prompt(
        &core,
        &id,
        &prompt_text("Run the authorized network fixture.", scenario),
    )
    .await;
    let (card, _) = pending(&events, &id).await;
    assert!(!env.ws.join("route-port").exists());
    assert!(relay.targets.lock().unwrap().is_empty());
    let (done, rx) = reply();
    core.answer_approval(allow(&card), done).unwrap();
    answer(rx).await.unwrap();
    assert_eq!(
        events.turn_completed(&id, &turn).await["status"],
        "completed"
    );
    let port = wait_file(&env.ws.join("route-port"))
        .await
        .parse::<u16>()
        .unwrap();
    let mut guest = TcpStream::connect(("127.0.0.1", browser)).await.unwrap();
    guest
        .write_all(
            format!("CONNECT 127.0.0.1:{port} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n")
                .as_bytes(),
        )
        .await
        .unwrap();
    let denied = loopback::head(&mut guest).await;
    assert!(denied.starts_with("HTTP/1.1 403"));
    assert!(denied.contains("blocked-address"));
    // An in-flight command keeps its route across a user setting change.
    let refuse = loopback::Relay::start(origin.port, 407).await;
    std::fs::write(
        &settings,
        json!({"sandbox":{"enabled":false},"proxy":{"mode":"manual","url":refuse.url}}).to_string(),
    )
    .unwrap();
    std::fs::write(env.ws.join("continue-route"), "").unwrap();
    assert_eq!(wait_file(&env.ws.join("network-result")).await, "200");
    tokio::time::timeout(Duration::from_secs(6), async {
        while TcpStream::connect(("127.0.0.1", port)).await.is_ok() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("adapter closed after exit");
    assert_eq!(relay.targets.lock().unwrap().len(), 1);
    assert!(refuse.targets.lock().unwrap().is_empty());
    assert_eq!(origin.hits.load(Ordering::SeqCst), 1);
    println!(
        "approved background: before grant 0, browser 403, in-flight CONNECT=1 replacement=0 GET=1, listener closed"
    );
    check_browser_routes(&core, &settings, browser, &origin, &relay, &refuse).await;
    shutdown(core).await;
}

async fn command_environment(scenario: &str, origin_port: u16, upstream: &str) -> Env {
    let name = if cfg!(windows) { "PowerShell" } else { "Bash" };
    let script = json!({"id":scenario,"steps":[{"tool_calls":[{"id":"read-route","name":name,"input":{"command":"node client.cjs background","run_in_background":true}}]},{"text":"The process is running."}]});
    let env = Env::with_scenario(
        scenario,
        Some(piarc_testkit::Scenario::from_json_str(scenario, &script.to_string()).unwrap()),
    )
    .await;
    let settings = env.data.join("settings.json");
    std::fs::write(
        &settings,
        json!({"sandbox":{"enabled":false},"proxy":{"mode":"manual","url":upstream}}).to_string(),
    )
    .unwrap();
    std::fs::write(
        env.ws.join("client.cjs"),
        include_str!("../../../piarc-core/tests/harness_network_routes/client.cjs"),
    )
    .unwrap();
    std::fs::write(
        env.ws.join("route-target.json"),
        json!({"host":"route.test", "port":origin_port}).to_string(),
    )
    .unwrap();
    env
}

async fn check_browser_routes(
    core: &piarc_core::CoreRuntime,
    settings: &Path,
    browser: u16,
    origin: &loopback::Origin,
    relay: &loopback::Relay,
    refuse: &loopback::Relay,
) {
    std::fs::write(settings, json!({"proxy":{"mode":"auto"}}).to_string()).unwrap();
    let selected = relay.url.clone();
    let refusal = refuse.url.clone();
    let limited = loopback::Relay::start(origin.port, 429).await;
    let limited_url = limited.url.clone();
    let gateway = loopback::Relay::start(origin.port, 502).await;
    let gateway_url = gateway.url.clone();
    let (socks_url, socks_refused) = refusing_socks().await;
    // An invalid TLS handshake at the chosen upstream must also be terminal.
    let bad_tls = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let tls_address = format!("https://{}", bad_tls.local_addr().unwrap());
    let failed_tls = tokio::spawn(async move {
        let (mut client, _) = bad_tls.accept().await.unwrap();
        let _ = client.write_all(b"HTTP/1.1 400 TLS fixture\r\n\r\n").await;
    });
    core.set_browser_proxy_resolver(Arc::new(move |url| {
        let routes = if url.ends_with("/first") {
            vec![selected.clone(), "UNSUPPORTED".into()]
        } else if url.ends_with("/direct") {
            vec!["UNSUPPORTED".into(), "DIRECT".into()]
        } else if url.ends_with("/gateway") {
            vec![gateway_url.clone(), "DIRECT".into()]
        } else if url.ends_with("/rate") {
            vec![limited_url.clone(), "DIRECT".into()]
        } else if url.ends_with("/socks") {
            vec![socks_url.clone(), "DIRECT".into()]
        } else if url.ends_with("/tls") {
            vec![tls_address.clone(), "DIRECT".into()]
        } else {
            vec![refusal.clone(), "DIRECT".into()]
        };
        Box::pin(async move { Ok(routes) })
    }))
    .unwrap();
    for (path, code) in [
        ("first", 200),
        ("direct", 200),
        ("refused", 502),
        ("tls", 502),
        ("rate", 502),
        ("gateway", 502),
        ("socks", 502),
    ] {
        let mut client = TcpStream::connect(("127.0.0.1", browser)).await.unwrap();
        client.write_all(format!("GET http://route.test:{}/{path} HTTP/1.1\r\nHost: route.test\r\nConnection: close\r\n\r\n",origin.port).as_bytes()).await.unwrap();
        let response = loopback::head(&mut client).await;
        assert!(response.starts_with(&format!("HTTP/1.1 {code}")), "{path}");
    }
    failed_tls.await.unwrap();
    socks_refused.await.unwrap();
    assert_eq!(limited.targets.lock().unwrap().len(), 1);
    assert_eq!(origin.hits.load(Ordering::SeqCst), 3);
    assert_eq!(relay.targets.lock().unwrap().len(), 2);
    assert_eq!(refuse.targets.lock().unwrap().len(), 1);
    println!(
        "existing browser partition: valid+unknown and unknown+DIRECT each GET=1, 407/429/SOCKS refusal/TLS+DIRECT each GET=0"
    );
}

async fn refusing_socks() -> (String, tokio::task::JoinHandle<()>) {
    let socks = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let socks_url = format!("socks5://{}", socks.local_addr().unwrap());
    let socks_refused = tokio::spawn(async move {
        use tokio::io::AsyncReadExt as _;
        let (mut client, _) = socks.accept().await.unwrap();
        let mut hello = [0u8; 3];
        client.read_exact(&mut hello).await.unwrap();
        assert_eq!(hello, [5, 1, 0]);
        client.write_all(&[5, 0]).await.unwrap();
        let mut request = [0u8; 10];
        client.read_exact(&mut request).await.unwrap();
        assert_eq!(request[..4], [5, 1, 0, 1]);
        client
            .write_all(&[5, 2, 0, 1, 0, 0, 0, 0, 0, 0])
            .await
            .unwrap();
    });
    (socks_url, socks_refused)
}

async fn wait_file(file: &Path) -> String {
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            if let Ok(text) = std::fs::read_to_string(file)
                && !text.is_empty()
            {
                return text;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("fixture file")
}
