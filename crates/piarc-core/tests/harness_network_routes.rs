//! H08: real commands, a loopback origin and an independently counted upstream CONNECT proxy.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use piarc_core::agent_host::Peer;
use piarc_core::tool_io::{CommandEnv, SandboxConfig, SandboxSettings, ToolIo, ToolIoConfig};
use piarc_sandbox::proxy::MappedNetwork;
use serde_json::{Value, json};

const NAME: &str = "models.test";

#[path = "harness_network_routes/locked.rs"]
mod locked;
#[path = "harness_network_routes/loopback.rs"]
mod loopback;
#[path = "harness_network_routes/skill_installer.rs"]
mod skill_installer;
use loopback::{Origin, Relay};

struct Fixture {
    root: PathBuf,
    io: ToolIo,
}

fn staged_node() -> PathBuf {
    let platform = if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    };
    let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../target/agent-host-runtime")
        .join(format!("{platform}-{arch}"))
        .join("node");
    let bin = if cfg!(windows) { dir } else { dir.join("bin") };
    // Full workspace tests can also run before desktop packaging stages the distribution.
    // Prefer the project's exact binary, then use the development Node already on PATH.
    let path = std::env::var_os("PATH").unwrap_or_default();
    let exe = if cfg!(windows) { "node.exe" } else { "node" };
    std::iter::once(bin)
        .chain(std::env::split_paths(&path))
        .find(|dir| dir.is_absolute() && dir.join(exe).is_file())
        .map(|dir| piarc_git::strip_verbatim(dir.canonicalize().unwrap()))
        .expect("stage the pinned Node or install the development Node and npm")
}

impl Fixture {
    async fn new(name: &str, origin: &Origin, relay: &Relay, sandboxed: bool) -> Self {
        Self::configured(name, origin, relay, sandboxed, |_| {}).await
    }
    async fn configured(
        name: &str,
        origin: &Origin,
        relay: &Relay,
        sandboxed: bool,
        configure: impl FnOnce(&mut ToolIoConfig),
    ) -> Self {
        let root = std::env::temp_dir().join(format!("piarc H08 {name} {}", std::process::id()));
        let ws = root.join("project");
        let data = root.join("data");
        for dir in [&ws, &data] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(
            data.join("settings.json"),
            json!({"proxy":{"mode":"manual","url":relay.url}}).to_string(),
        )
        .unwrap();
        let mut env: Vec<_> = std::env::vars_os()
            .filter(|(k, _)| {
                !["PATH", "HOME", "USERPROFILE"]
                    .iter()
                    .any(|name| k.eq_ignore_ascii_case(OsString::from(name).as_os_str()))
            })
            .collect();
        let mut path = vec![staged_node()];
        path.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap()));
        env.push(("PATH".into(), std::env::join_paths(path).unwrap()));
        env.push(("HOME".into(), root.clone().into_os_string()));
        env.push(("USERPROFILE".into(), root.clone().into_os_string()));
        let mut config = ToolIoConfig {
            command_env: CommandEnv::Fixed(env),
            sandbox: SandboxConfig {
                network: Arc::new(MappedNetwork::new(vec![(NAME.to_owned(), origin.port)])),
                ..SandboxConfig::default()
            },
            ..ToolIoConfig::new(data)
        };
        configure(&mut config);
        let io = ToolIo::new(config);
        if sandboxed {
            io.open_sandboxed_session(
                "s",
                &ws,
                &ws,
                SandboxSettings {
                    allowed_domains: vec![NAME.to_owned()],
                    ..SandboxSettings::default()
                },
            )
            .await
            .unwrap();
        } else {
            io.open_session("s", &ws, &ws).unwrap();
        }
        for name in ["empty-user.npmrc", "empty-global.npmrc"] {
            std::fs::write(ws.join(name), "").unwrap();
        }
        std::fs::write(
            ws.join("client.mjs"),
            include_str!("harness_network_routes/client.mjs"),
        )
        .unwrap();
        let fixture = Self { root, io };
        fixture.target(NAME, origin.port);
        fixture
    }

    fn target(&self, host: &str, port: u16) {
        self.write(
            "route-target.json",
            &json!({"host":host,"port":port}).to_string(),
        );
    }
    fn setting(&self, proxy: Value) {
        std::fs::write(
            self.root.join("data/settings.json"),
            json!({"proxy":proxy}).to_string(),
        )
        .unwrap();
    }
    fn write(&self, name: &str, content: &str) {
        std::fs::write(self.root.join("project").join(name), content).unwrap();
    }
    async fn run(&self, command: &str) -> Value {
        self.exec(command, false).await
    }
    async fn exec(&self, command: &str, background: bool) -> Value {
        let (peer, mut frames) = Peer::channel(64);
        let drain = tokio::spawn(async move { while frames.recv().await.is_some() {} });
        let shell = if cfg!(windows) { "powershell" } else { "bash" };
        let p = json!({"sessionId":"s","requestId":"child","command":command,"shell":shell,"background":background});
        let result = self
            .io
            .dispatch("exec/run", p.as_object().unwrap().clone(), peer)
            .await
            .unwrap();
        drain.abort();
        result
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

async fn exercise(name: &str, sandboxed: bool) {
    let origin = Origin::start().await;
    let relay = Relay::start(origin.port, 200).await;
    let f = Fixture::new(name, &origin, &relay, sandboxed).await;
    let result = f.run("node client.mjs baseline").await;
    let output = result["output"]["head"].as_str().unwrap_or("");
    let connects = relay.targets.lock().unwrap().clone();
    let hits = origin.hits.load(Ordering::SeqCst);
    println!(
        "{name}: configured={} CONNECT={} origin={hits}",
        output.contains("configured=true"),
        connects.len()
    );
    assert_eq!(
        connects.len(),
        1,
        "the approved upstream must see the request"
    );
    assert_eq!(connects, [format!("203.0.113.1:{}", origin.port)]);
    assert_eq!(hits, 1);
    assert!(
        output.contains("configured=true") && output.contains("http=200"),
        "{output}"
    );
    assert_eq!(result["exitCode"], 0);
    if sandboxed {
        let port = f.io.sandbox_proxy_port("s");
        let replacement = Relay::start(origin.port, 407).await;
        f.setting(json!({"mode":"manual","url":replacement.url}));
        let refused = f.run("node client.mjs baseline").await;
        assert_eq!(refused["exitCode"], 1);
        assert_eq!(f.io.sandbox_proxy_port("s"), port);
        assert_eq!(replacement.targets.lock().unwrap().len(), 1);
        assert_eq!(relay.targets.lock().unwrap().len(), 1);
        assert_eq!(origin.hits.load(Ordering::SeqCst), 1);
    }
}

#[tokio::test]
async fn ordinary_node_actually_uses_the_selected_upstream() {
    exercise("ordinary", false).await;
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn seatbelt_node_uses_the_upstream_after_admission() {
    exercise("seatbelt", true).await;
}

#[tokio::test]
async fn npm_project_configuration_cannot_replace_the_command_adapter_and_tls_is_verified() {
    let origin = Origin::start().await;
    let trap = Relay::start(origin.port, 407).await;
    let f = Fixture::new("ordinary-npm", &origin, &trap, false).await;
    let tls = locked::TlsOrigin::start(&f.root).await;
    let relay = Relay::start(tls.port, 200).await;
    f.setting(json!({"mode":"manual","url":relay.url}));
    std::fs::copy(
        locked::certs().join("ca.test.crt"),
        f.root.join("project/fixture-ca.pem"),
    )
    .unwrap();
    f.write(
        "package.json",
        r#"{"name":"route-probe","version":"1.0.0","private":true}"#,
    );
    f.write(".npmrc",&format!("registry=https://{NAME}:{}/\nproxy={}\nhttps-proxy={}\nnoproxy={NAME}\ncafile=fixture-ca.pem\nfetch-retries=0\nupdate-notifier=false\n",tls.port,trap.url,trap.url));
    let npm = if cfg!(windows) { "npm.cmd" } else { "npm" };
    let result = f
        .run(&format!(
            "{npm} ping --userconfig=./empty-user.npmrc --globalconfig=./empty-global.npmrc"
        ))
        .await;
    let targets = relay.targets.lock().unwrap().clone();
    println!(
        "npm exit={} stages={}",
        result["exitCode"],
        std::fs::read_to_string(f.root.join("tls-events")).unwrap()
    );
    assert_eq!(targets, [format!("203.0.113.1:{}", tls.port)]);
    assert_eq!(tls.counts(), (1, 1));
    assert!(trap.targets.lock().unwrap().is_empty());
    assert_eq!(result["exitCode"], 0, "{result}");
    // Same origin and certificate, this time with only the platform roots.
    f.target(NAME, tls.port);
    let failed = f.run("node client.mjs https").await;
    assert_eq!(failed["exitCode"], 1);
    assert!(
        failed["output"]["head"]
            .as_str()
            .unwrap()
            .contains("failed=")
    );
    assert_eq!(relay.targets.lock().unwrap().len(), 2);
    assert_eq!(tls.counts(), (2, 1));
    println!(
        "npm project override: selected CONNECT=1 project proxy=0 TLS GET=1; Node untrusted CA CONNECT=1 TCP=1 GET=0"
    );
}

#[tokio::test]
async fn per_target_pac_direct_and_unknown_routes_do_not_turn_a_refusal_into_direct() {
    let origin = Origin::start().await;
    let yes = Relay::start(origin.port, 200).await;
    let refuse = Relay::start(origin.port, 407).await;
    let f = Fixture::new("pac-children", &origin, &yes, false).await;
    f.setting(json!({"mode":"auto"}));
    let observed = Arc::new(Mutex::new(Vec::new()));
    let state = Arc::new(Mutex::new(vec![yes.url.clone(), "UNSUPPORTED".into()]));
    let source = state.clone();
    let seen = observed.clone();
    assert!(
        f.io.network_routes()
            .install_system_resolver(Arc::new(move |url| {
                seen.lock().unwrap().push(url);
                let routes = source.lock().unwrap().clone();
                Box::pin(async move { Ok(routes) })
            }))
    );
    f.target(NAME, origin.port);
    assert_eq!(f.run("node client.mjs http").await["exitCode"], 0);
    assert_eq!(yes.targets.lock().unwrap().len(), 1);
    *state.lock().unwrap() = vec!["DIRECT".into()];
    assert_eq!(f.run("node client.mjs http").await["exitCode"], 0);
    assert_eq!(yes.targets.lock().unwrap().len(), 1);
    assert_eq!(origin.hits.load(Ordering::SeqCst), 2);
    *state.lock().unwrap() = vec![refuse.url.clone(), "DIRECT".into()];
    let failed = f.run("node client.mjs http").await;
    assert_eq!(failed["exitCode"], 1);
    assert!(
        failed["output"]["head"]
            .as_str()
            .unwrap()
            .contains("http=407 stage=proxy-authentication")
    );
    *state.lock().unwrap() = vec!["UNSUPPORTED".into(), "DIRECT".into()];
    let failed = f.run("node client.mjs http").await;
    assert_eq!(failed["exitCode"], 1);
    assert!(
        failed["output"]["head"]
            .as_str()
            .unwrap()
            .contains("stage=proxy-route")
    );
    assert_eq!(refuse.targets.lock().unwrap().len(), 1);
    assert_eq!(origin.hits.load(Ordering::SeqCst), 2);
    assert_eq!(
        *observed.lock().unwrap(),
        vec![format!("http://{NAME}:{}/artifact", origin.port); 4]
    );
    println!(
        "PAC: valid+unknown selected=1/1; DIRECT=0/1; 407+DIRECT=1/0; unknown+DIRECT=0/0 (CONNECT/GET)"
    );
}

#[tokio::test]
async fn native_node_fetch_bypasses_authorized_loopback_and_a_raw_socket_has_ordinary_os_access() {
    let origin = Origin::start().await;
    let relay = Relay::start(origin.port, 407).await;
    let f = Fixture::new("ordinary-socket", &origin, &relay, false).await;
    assert!(
        f.run("node client.mjs local").await["output"]["head"]
            .as_str()
            .unwrap()
            .contains("direct=200")
    );
    assert_eq!(f.run("node client.mjs socket").await["exitCode"], 0);
    assert_eq!(origin.hits.load(Ordering::SeqCst), 2);
    assert!(relay.targets.lock().unwrap().is_empty());
    println!("ordinary IPv4 loopback and raw socket: CONNECT=0 GET=2");
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn seatbelt_unlisted_domains_local_servers_and_raw_sockets_never_reach_the_upstream() {
    let origin = Origin::start().await;
    let relay = Relay::start(origin.port, 200).await;
    let f = Fixture::new("sandbox-denied", &origin, &relay, true).await;
    f.target("unlisted.test", origin.port);
    let denied = f.run("node client.mjs http").await;
    assert!(
        denied["output"]["head"]
            .as_str()
            .unwrap()
            .contains("http=403")
    );
    let raw = f.run("node client.mjs socket").await;
    assert_eq!(raw["exitCode"], 1);
    assert!(raw["output"]["head"].as_str().unwrap().contains("failed="));
    assert!(relay.targets.lock().unwrap().is_empty());
    assert_eq!(origin.hits.load(Ordering::SeqCst), 0);
}

/// The platform resolver and dialer are the unmodified production defaults. An outer
/// Seatbelt policy forbids any non-loopback network even if a future regression tries direct.
#[cfg(target_os = "macos")]
#[tokio::test]
async fn production_system_network_tunnels_checked_public_and_private_literals() {
    const CHILD: &str = "PIARC_H08_LOOPBACK_ONLY";
    if std::env::var_os(CHILD).is_none() {
        let status=tokio::process::Command::new("/usr/bin/sandbox-exec")
            .args(["-p",r#"(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))"#])
            .arg(std::env::current_exe().unwrap()).args(["--exact","production_system_network_tunnels_checked_public_and_private_literals","--nocapture"]).env(CHILD,"1").status().await.unwrap();
        assert!(status.success());
        return;
    }
    let origin = Origin::start().await;
    let upstream = Relay::start(origin.port, 200).await;
    let f = Fixture::configured("system-network", &origin, &upstream, false, |c| {
        c.sandbox = SandboxConfig::default()
    })
    .await;
    for host in ["192.0.2.88", "10.123.45.67"] {
        f.target(host, origin.port);
        let result = f.run("node client.mjs http").await;
        assert_eq!(result["exitCode"], 0, "{result}");
    }
    let seen = upstream.targets.lock().unwrap();
    assert_eq!(seen.len(), 2);
    assert_eq!(seen[0], format!("192.0.2.88:{}", origin.port));
    assert_eq!(seen[1], format!("10.123.45.67:{}", origin.port));
    assert_eq!(origin.hits.load(Ordering::SeqCst), 2);
    println!(
        "SystemNetwork in OS loopback-only fence: checked public/private literal CONNECT=2 local-origin GET=2"
    );
}

#[tokio::test]
async fn enterprise_proxy_wins_over_user_and_project_and_user_cannot_unlock_it() {
    use piarc_core::managed::{self, ManagedConfig, ManagedSettings};
    let origin = Origin::start().await;
    let admin = Relay::start(origin.port, 200).await;
    let trap = Relay::start(origin.port, 407).await;
    let f = Fixture::configured("managed", &origin, &trap, false, |config| {
        let root = config.data_dir.parent().unwrap().join("admin-root");
        let dir = managed::store::macos_files_dir(&root, piarc_ports::PolicyProduct::Piarc);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(managed::SETTINGS_FILE),
            json!({"proxy":{"mode":"manual","url":admin.url}}).to_string(),
        )
        .unwrap();
        config.managed = ManagedSettings::load(&ManagedConfig {
            store: Some(Arc::new(managed::store::FixedPolicy {
                layout: Some(managed::store::Layout::MacOs(root)),
                preferences: None,
                user: None,
                registry: None,
            })),
            poll: managed::DEFAULT_POLL,
        })
        .unwrap();
        let changed = piarc_core::client_settings::write(
            &config.data_dir,
            &config.managed,
            "/proxy/url",
            Some(json!(trap.url)),
        );
        assert!(changed.is_err());
    })
    .await;
    std::fs::create_dir_all(f.root.join("project/.piarc")).unwrap();
    f.write(
        ".piarc/settings.json",
        &json!({"proxy":{"mode":"manual","url":trap.url}}).to_string(),
    );
    f.target(NAME, origin.port);
    assert_eq!(f.run("node client.mjs http").await["exitCode"], 0);
    assert_eq!(admin.targets.lock().unwrap().len(), 1);
    assert!(trap.targets.lock().unwrap().is_empty());
    assert_eq!(origin.hits.load(Ordering::SeqCst), 1);
    println!("enterprise locked: managed CONNECT=1 user/project=0 GET=1");
}

#[tokio::test]
async fn an_invalid_manual_proxy_rejects_the_request_but_local_work_still_runs() {
    let origin = Origin::start().await;
    let relay = Relay::start(origin.port, 200).await;
    let f = Fixture::new("unusable-route", &origin, &relay, false).await;
    f.setting(json!({"mode":"manual","url":"invalid-scheme"}));
    assert_eq!(f.run("echo offline").await["exitCode"], 0);
    f.target(NAME, origin.port);
    let failed = f.run("node client.mjs http").await;
    assert_eq!(failed["exitCode"], 1);
    assert!(
        failed["output"]["head"]
            .as_str()
            .unwrap()
            .contains("stage=proxy-route")
    );
    assert!(relay.targets.lock().unwrap().is_empty());
    assert_eq!(origin.hits.load(Ordering::SeqCst), 0);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn sandbox_npm_project_bypass_list_cannot_prevent_an_admitted_request() {
    let origin = Origin::start().await;
    let relay = Relay::start(origin.port, 200).await;
    let f = Fixture::new("sandbox-npm", &origin, &relay, true).await;
    f.write(
        "package.json",
        r#"{"name":"route-probe","version":"1.0.0","private":true}"#,
    );
    f.write(
        ".npmrc",
        &format!(
            "registry=http://{NAME}:{}/\nnoproxy={NAME}\nfetch-retries=0\nupdate-notifier=false\n",
            origin.port
        ),
    );
    let result = f
        .run("npm ping --userconfig=./empty-user.npmrc --globalconfig=./empty-global.npmrc")
        .await;
    assert_eq!(result["exitCode"], 0);
    assert_eq!(relay.targets.lock().unwrap().len(), 1);
    assert_eq!(origin.hits.load(Ordering::SeqCst), 1);
}

async fn wait_port(path: &Path) -> u16 {
    tokio::time::timeout(std::time::Duration::from_secs(6), async {
        loop {
            if let Some(port) = std::fs::read_to_string(path)
                .ok()
                .and_then(|s| s.parse().ok())
            {
                return port;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("command adapter port")
}

async fn closed(port: u16) {
    tokio::time::timeout(std::time::Duration::from_secs(4), async {
        while tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_ok()
        {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("command adapter is no longer accessible");
}

#[tokio::test]
async fn cancelling_a_foreground_process_and_stopping_a_monitor_close_their_private_listeners() {
    let origin = Origin::start().await;
    let relay = Relay::start(origin.port, 200).await;
    let f = Fixture::new("lifetime", &origin, &relay, false).await;
    let listener = f.root.join("project/listener");
    let cancel = async {
        let port = wait_port(&listener).await;
        let (peer, _) = Peer::channel(16);
        let args = json!({"sessionId":"s","requestId":"child"});
        let stopped =
            f.io.dispatch("exec/kill", args.as_object().unwrap().clone(), peer)
                .await
                .unwrap();
        assert_eq!(stopped["killed"], true);
        port
    };
    let (_, port) = tokio::join!(f.run("node client.mjs hold"), cancel);
    closed(port).await;
    std::fs::remove_file(&listener).unwrap();
    let (peer, _) = Peer::channel(16);
    let params = json!({"sessionId":"s","requestId":"monitor","command":"node client.mjs hold","description":"Observe test source"});
    let task =
        f.io.dispatch("exec/monitor", params.as_object().unwrap().clone(), peer)
            .await
            .unwrap();
    let port = wait_port(&listener).await;
    let (peer, _) = Peer::channel(16);
    let params = json!({"sessionId":"s","taskId":task["taskId"]});
    f.io.dispatch(
        "exec/background/kill",
        params.as_object().unwrap().clone(),
        peer,
    )
    .await
    .unwrap();
    closed(port).await;
    assert_eq!(origin.hits.load(Ordering::SeqCst), 2);
    assert_eq!(relay.targets.lock().unwrap().len(), 2);
    println!("foreground cancel and Monitor stop: CONNECT=2 GET=2 closed adapters=2");
}
