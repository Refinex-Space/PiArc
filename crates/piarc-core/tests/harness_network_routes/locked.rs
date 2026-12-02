use super::*;
use piarc_web::download::{DownloadError, Downloader, LockedArtifact};
use piarc_web::{Allowlist, Resolve};
use std::net::IpAddr;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio_util::sync::CancellationToken;

struct LocalNames;
impl Resolve for LocalNames {
    fn resolve<'a>(
        &'a self,
        host: &'a str,
        _: u16,
    ) -> piarc_ports::BoxFuture<'a, std::io::Result<Vec<IpAddr>>> {
        Box::pin(async move {
            match host {
                "models.test" | "cdn.models.test" | "other.test" | "wrong.test" => {
                    Ok(vec![IpAddr::from([127, 0, 0, 1])])
                }
                "mixed.test" => Ok(vec![
                    IpAddr::from([93, 184, 216, 34]),
                    IpAddr::from([169, 254, 169, 254]),
                ]),
                _ => Err(std::io::Error::other("fixture DNS refusal")),
            }
        })
    }
}

pub(super) fn certs() -> PathBuf {
    piarc_git::strip_verbatim(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../piarc-web/tests/fixtures/tls")
            .canonicalize()
            .unwrap(),
    )
}

pub(super) struct TlsOrigin {
    pub port: u16,
    log: PathBuf,
    _process: tokio::process::Child,
}
impl TlsOrigin {
    pub async fn start(root: &Path) -> Self {
        let log = root.join("tls-events");
        std::fs::write(&log, "").unwrap();
        let server = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/harness_network_routes/tls-origin.cjs");
        let program = staged_node().join(if cfg!(windows) { "node.exe" } else { "node" });
        let mut process = tokio::process::Command::new(program)
            .arg(server)
            .arg(certs())
            .arg(&log)
            .env_clear()
            .envs(
                ["SystemRoot", "WINDIR", "TEMP", "TMP"]
                    .iter()
                    .filter_map(|name| std::env::var_os(name).map(|value| (name, value))),
            )
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let port = BufReader::new(process.stdout.take().unwrap())
            .lines()
            .next_line()
            .await
            .unwrap()
            .unwrap()
            .parse()
            .unwrap();
        Self {
            port,
            log,
            _process: process,
        }
    }
    pub fn counts(&self) -> (usize, usize) {
        let log = std::fs::read_to_string(&self.log).unwrap();
        (
            log.lines().filter(|l| *l == "tcp").count(),
            log.lines().filter(|l| *l == "request").count(),
        )
    }
}

fn client() -> Downloader {
    Downloader::trusting(
        include_bytes!("../../../piarc-web/tests/fixtures/tls/ca.test.crt"),
        Arc::new(LocalNames),
        Allowlist::new(&["127.0.0.1".into()]).unwrap(),
    )
    .unwrap()
}

struct Transfer<'a> {
    f: &'a Fixture,
    port: u16,
    dest: PathBuf,
    domains: Vec<String>,
    sha256: String,
}
impl<'a> Transfer<'a> {
    fn new(f: &'a Fixture, port: u16) -> Self {
        use sha2::{Digest, Sha256};
        Self {
            f,
            port,
            dest: f.root.join("cache/archive.part"),
            domains: [
                "models.test",
                "cdn.models.test",
                "wrong.test",
                "mixed.test",
                "unknown.test",
            ]
            .map(|n| format!("https://{n}:{port}"))
            .into(),
            sha256: Sha256::digest(b"{}")
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect(),
        }
    }
    async fn get(
        &self,
        host: &str,
        path: &str,
        size: u64,
        hash: &str,
        cancel: &CancellationToken,
    ) -> Result<(), DownloadError> {
        let url = format!("https://{host}:{}{path}", self.port);
        let record = LockedArtifact {
            url: &url,
            origins: &self.domains,
            size,
            sha256: hash,
        };
        self.f
            .io
            .network_routes()
            .download_toolchain(&client(), &record, &self.dest, cancel, &|_| {})
            .await
    }
}

#[tokio::test]
async fn each_artifact_hop_uses_checked_ips_original_tls_and_the_system_route_for_its_url() {
    let placeholder = Origin::start().await;
    let dummy = Relay::start(placeholder.port, 407).await;
    let f = Fixture::new("locked-routes", &placeholder, &dummy, false).await;
    let server = TlsOrigin::start(&f.root).await;
    let relay = Relay::start(server.port, 200).await;
    let routes = Arc::new(Mutex::new(Vec::new()));
    let observed = routes.clone();
    let url = relay.url.clone();
    assert!(
        f.io.network_routes()
            .install_system_resolver(Arc::new(move |target| {
                let route = if target.starts_with("https://cdn.") {
                    "DIRECT".into()
                } else {
                    url.clone()
                };
                observed.lock().unwrap().push(target);
                Box::pin(async move { Ok(vec![route]) })
            }))
    );
    f.setting(json!({"mode":"auto"}));
    let transfer = Transfer::new(&f, server.port);
    let cancel = CancellationToken::new();
    transfer
        .get(NAME, "/redirect", 2, &transfer.sha256, &cancel)
        .await
        .unwrap();
    assert_eq!(std::fs::read(&transfer.dest).unwrap(), b"{}");
    assert_eq!(server.counts(), (2, 2));
    assert_eq!(routes.lock().unwrap().len(), 2);
    assert_eq!(
        *relay.targets.lock().unwrap(),
        [format!("127.0.0.1:{}", server.port)]
    );
    println!("locked redirect: routes=2 CONNECT=1 authorized-DIRECT=1 sourceTCP=2 sourceGET=2");
    std::fs::remove_file(&transfer.dest).unwrap();
    for path in ["/foreign", "/wrong-port"] {
        assert!(matches!(
            transfer.get(NAME, path, 2, &transfer.sha256, &cancel).await,
            Err(DownloadError::Refused("artifact origin"))
        ));
    }
    assert_eq!(server.counts(), (4, 4));
    assert_eq!(routes.lock().unwrap().len(), 4);
    assert!(matches!(
        transfer
            .get("mixed.test", "/artifact", 2, &transfer.sha256, &cancel)
            .await,
        Err(DownloadError::Blocked)
    ));
    assert!(matches!(
        transfer
            .get("unknown.test", "/artifact", 2, &transfer.sha256, &cancel)
            .await,
        Err(DownloadError::Network(_))
    ));
    assert_eq!(routes.lock().unwrap().len(), 4);
    assert_eq!(relay.targets.lock().unwrap().len(), 3);
}

#[tokio::test]
async fn artifact_refusal_tls_cancel_and_integrity_have_distinct_outcomes() {
    let placeholder = Origin::start().await;
    let dummy = Relay::start(placeholder.port, 407).await;
    let f = Fixture::new("locked-errors", &placeholder, &dummy, false).await;
    let server = TlsOrigin::start(&f.root).await;
    let refuse = Relay::start(server.port, 407).await;
    let allow = Relay::start(server.port, 200).await;
    f.setting(json!({"mode":"manual","url":refuse.url}));
    let transfer = Transfer::new(&f, server.port);
    let cancel = CancellationToken::new();
    assert!(matches!(
        transfer
            .get(NAME, "/artifact", 2, &transfer.sha256, &cancel)
            .await,
        Err(DownloadError::Proxy(407))
    ));
    assert_eq!(refuse.targets.lock().unwrap().len(), 1);
    assert_eq!(server.counts(), (0, 0));
    f.setting(json!({"mode":"manual","url":allow.url}));
    assert!(matches!(
        transfer
            .get("wrong.test", "/artifact", 2, &transfer.sha256, &cancel)
            .await,
        Err(DownloadError::Tls(_))
    ));
    assert_eq!(server.counts(), (1, 0));
    assert_eq!(allow.targets.lock().unwrap().len(), 1);
    println!(
        "artifact: 407 CONNECT=1 sourceTCP=0 sourceGET=0; TLS name failure CONNECT=1 sourceTCP=1 sourceGET=0"
    );
    assert!(matches!(
        transfer
            .get(NAME, "/artifact", 1, &transfer.sha256, &cancel)
            .await,
        Err(DownloadError::TooLarge)
    ));
    assert!(matches!(
        transfer
            .get(NAME, "/artifact", 2, &"0".repeat(64), &cancel)
            .await,
        Err(DownloadError::Checksum)
    ));
    assert!(!transfer.dest.exists());
    assert_eq!(server.counts(), (3, 2));
    let cancel_task = async {
        tokio::time::timeout(Duration::from_secs(4), async {
            while server.counts().1 != 3 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        cancel.cancel();
    };
    let (result, ()) = tokio::join!(
        transfer.get(NAME, "/wait", 2, &transfer.sha256, &cancel),
        cancel_task
    );
    assert!(matches!(result, Err(DownloadError::Cancelled)));
    assert_eq!(allow.targets.lock().unwrap().len(), 4);
    assert!(!transfer.dest.exists());
    assert_eq!(server.counts(), (4, 3));
    assert!(matches!(
        transfer
            .get(NAME, "/artifact", 2, &transfer.sha256, &cancel)
            .await,
        Err(DownloadError::Cancelled)
    ));
    assert_eq!(server.counts(), (4, 3));
}

#[tokio::test]
async fn cancelled_partial_owned_file_resumes_and_a_complete_bad_cache_is_removed() {
    let placeholder = Origin::start().await;
    let dummy = Relay::start(placeholder.port, 407).await;
    let f = Fixture::new("locked-resume", &placeholder, &dummy, false).await;
    let server = TlsOrigin::start(&f.root).await;
    let relay = Relay::start(server.port, 200).await;
    f.setting(json!({"mode":"manual","url":relay.url}));
    let transfer = Transfer::new(&f, server.port);
    let cancel = CancellationToken::new();
    let cancellation = async {
        tokio::time::timeout(Duration::from_secs(5), async {
            while std::fs::metadata(&transfer.dest).map_or(true, |v| v.len() != 1) {
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        .expect("one byte staged by the real downloader");
        cancel.cancel();
    };
    let (result, ()) = tokio::join!(
        transfer.get(NAME, "/partial", 2, &transfer.sha256, &cancel),
        cancellation
    );
    assert!(matches!(result, Err(DownloadError::Cancelled)));
    assert_eq!(std::fs::read(&transfer.dest).unwrap(), b"{");
    let fresh = CancellationToken::new();
    transfer
        .get(NAME, "/partial", 2, &transfer.sha256, &fresh)
        .await
        .unwrap();
    assert_eq!(std::fs::read(&transfer.dest).unwrap(), b"{}");
    assert_eq!(server.counts(), (2, 2));
    assert_eq!(relay.targets.lock().unwrap().len(), 2);
    assert!(
        std::fs::read_to_string(&server.log)
            .unwrap()
            .lines()
            .any(|l| l == "rangeResume")
    );
    std::fs::write(&transfer.dest, "XX").unwrap();
    assert!(matches!(
        transfer
            .get(NAME, "/partial", 2, &transfer.sha256, &fresh)
            .await,
        Err(DownloadError::Checksum)
    ));
    assert!(!transfer.dest.exists());
    assert_eq!(server.counts(), (2, 2));
    println!(
        "locked staging: cancellation kept 1/2 bytes, one Range request resumed to 2/2 and hash matched; complete bad cache removed with zero requests"
    );
}
