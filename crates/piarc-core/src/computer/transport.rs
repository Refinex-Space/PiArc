//! One private connection. Dropping its lifetime token cuts the entire channel, including
//! a pending reply. Commands are never retried on a new connection.
use serde_json::Value;
use std::{path::Path, pin::Pin, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{mpsc, oneshot},
};
use tokio_util::sync::CancellationToken;

pub(super) type Failure = &'static str;
type Reader = Pin<Box<dyn AsyncRead + Send>>;
type Writer = Pin<Box<dyn AsyncWrite + Send>>;

struct Job {
    request: Value,
    reply: oneshot::Sender<Result<Value, Failure>>,
}
pub(super) struct Link {
    tx: mpsc::Sender<Job>,
    pub cancel: CancellationToken,
    closed: CancellationToken,
}
impl Drop for Link {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}
impl Link {
    pub async fn open(dir: &Path, life: CancellationToken) -> Result<Arc<Self>, Failure> {
        let streams = open(dir, &life).await?;
        Ok(Self::from_streams(streams, life))
    }

    fn from_streams((reader, writer, child): Streams, life: CancellationToken) -> Arc<Self> {
        let (tx, mut rx) = mpsc::channel::<Job>(8);
        let closed = CancellationToken::new();
        let link = Arc::new(Self {
            tx,
            cancel: life.clone(),
            closed: closed.clone(),
        });
        tokio::spawn(async move {
            let mut child = child;
            let mut reader = BufReader::new(reader);
            let mut writer = writer;
            loop {
                let job = tokio::select! {biased; ()=life.cancelled()=>break, j=rx.recv()=>match j{Some(j)=>j,None=>break}};
                if job.reply.is_closed() {
                    continue;
                }
                let response = tokio::select! {biased; ()=life.cancelled()=>break,
                r=tokio::time::timeout(Duration::from_secs(20),exchange(&mut reader,&mut writer,job.request))=>r.unwrap_or(Err("driverTimeout"))};
                let unusable = matches!(
                    response,
                    Err("disconnected" | "invalidResponse" | "driverTimeout")
                );
                let _ = job.reply.send(response);
                if unusable {
                    break;
                }
            }
            life.cancel();
            let _ = writer.shutdown().await;
            drop(writer);
            if let Some(control) = child.as_mut() {
                let _ = control.kill();
                let _ = control.wait().await;
            } else {
                // The permission host closes stdout after the SDK has shut down its worker.
                let _ = tokio::io::copy(&mut reader, &mut tokio::io::sink()).await;
            }
            drop(reader);
            drop(child);
            closed.cancel();
        });
        link
    }
    pub async fn call(&self, request: Value) -> Result<Value, Failure> {
        if self.cancel.is_cancelled() {
            return Err("notConnected");
        }
        let (reply, rx) = oneshot::channel();
        self.tx
            .try_send(Job { request, reply })
            .map_err(|e| match e {
                mpsc::error::TrySendError::Full(_) => "busy",
                mpsc::error::TrySendError::Closed(_) => "notConnected",
            })?;
        rx.await.unwrap_or(Err("disconnected"))
    }
    pub fn retired(&self) -> bool {
        self.closed.is_cancelled()
    }
    pub async fn stop(&self) -> bool {
        self.cancel.cancel();
        tokio::time::timeout(Duration::from_secs(4), self.closed.cancelled())
            .await
            .is_ok()
    }
}

async fn exchange(
    reader: &mut BufReader<Reader>,
    writer: &mut Writer,
    request: Value,
) -> Result<Value, Failure> {
    let mut bytes = serde_json::to_vec(&request).map_err(|_| "invalidRequest")?;
    if bytes.len() > 32766 {
        return Err("invalidRequest");
    }
    bytes.push(b'\n');
    writer.write_all(&bytes).await.map_err(|_| "disconnected")?;
    let mut line = Vec::new();
    const LIMIT: u64 = 12 * 1024 * 1024 + 1;
    let size = reader
        .take(LIMIT)
        .read_until(b'\n', &mut line)
        .await
        .map_err(|_| "disconnected")?;
    if size == 0 || size as u64 >= LIMIT || line.last() != Some(&b'\n') {
        return Err("invalidResponse");
    }
    let mut response: Value = serde_json::from_slice(&line).map_err(|_| "invalidResponse")?;
    if let Some(error) = response.get("error").and_then(Value::as_str) {
        return Err([
            "driverUnavailable",
            "discoveryFailed",
            "appNotRunning",
            "windowLimit",
            "invalidRequest",
            "cursorUnavailable",
            "scopeDenied",
            "staleWindow",
            "staleObservation",
            "observationUnavailable",
            "accessibilityUnavailable",
            "userTakeoverRequired",
            "frameUnavailable",
            "frameLimit",
            "unsupported",
            "incompleteObservation",
            "osPermissionRequired",
            "resultLimit",
        ]
        .into_iter()
        .find(|c| *c == error)
        .unwrap_or("invalidResponse"));
    }
    response
        .get_mut("result")
        .map(Value::take)
        .ok_or("invalidResponse")
}

type Child = Option<Box<dyn piarc_ports::ProcessControl>>;
type Streams = (Reader, Writer, Child);

#[cfg(target_os = "macos")]
async fn open(dir: &Path, life: &CancellationToken) -> Result<Streams, Failure> {
    use std::os::{fd::AsRawFd, unix::fs::DirBuilderExt};
    use tokio::net::UnixListener;
    struct Tmp(std::path::PathBuf);
    impl Drop for Tmp {
        fn drop(&mut self) {
            if let Err(e) = std::fs::remove_dir_all(&self.0) {
                tracing::warn!(%e,"computer socket cleanup failed");
            }
        }
    }
    let bundle = dir.join("PiArc Computer.app");
    if !bundle.is_dir() {
        return Err("runtimeUnavailable");
    }
    let mut nonce = [0u8; 16];
    getrandom::fill(&mut nonce).map_err(|_| "runtimeUnavailable")?;
    let scratch = std::env::temp_dir().join(format!("pc-{:032x}", u128::from_ne_bytes(nonce)));
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(&scratch)
        .map_err(|_| "runtimeUnavailable")?;
    let scratch = Tmp(scratch);
    let path = scratch.0.join("c");
    let listener = UnixListener::bind(&path).map_err(|_| "runtimeUnavailable")?;
    let status = tokio::process::Command::new("/usr/bin/open")
        .args(["-n", "-g"])
        .arg(&bundle)
        .args(["--args", "--pair"])
        .arg(path)
        .kill_on_drop(true)
        .status()
        .await
        .map_err(|_| "runtimeUnavailable")?;
    if !status.success() {
        return Err("runtimeUnavailable");
    }
    let accept = async {
        loop {
            let (stream, _) = listener.accept().await.map_err(|_| "runtimeUnavailable")?;
            if mac_identity::matches(stream.as_raw_fd(), &bundle) {
                return Ok(stream);
            }
        }
    };
    let paired = wait_for_pair(life, accept).await?;
    let (read, write) = paired.into_split();
    Ok((Box::pin(read), Box::pin(write), None))
}

#[cfg(target_os = "macos")]
async fn wait_for_pair<S: AsyncRead + Unpin>(
    life: &CancellationToken,
    authenticated: impl std::future::Future<Output = Result<S, Failure>>,
) -> Result<S, Failure> {
    // Starting the signed host has a deadline. The native picker and OS privacy panels
    // are human-paced and already bound to the authenticated kernel peer.
    let mut stream = tokio::select! {
        biased;
        () = life.cancelled() => return Err("cancelled"),
        result = tokio::time::timeout(Duration::from_secs(90), authenticated) =>
            result.map_err(|_| "pairingExpired")??,
    };
    tokio::select! {
        biased;
        () = life.cancelled() => Err("cancelled"),
        marker = stream.read_u8() => match marker {
            Ok(b'P') => Ok(stream),
            _ => Err("pairingDenied"),
        }
    }
}

#[cfg(target_os = "macos")]
#[allow(
    unsafe_code,
    reason = "safe wrapper around the macOS kernel audit-token and Security.framework peer check"
)]
mod mac_identity {
    use std::{
        ffi::{CString, c_char, c_int},
        os::unix::ffi::OsStrExt,
        path::Path,
    };
    unsafe extern "C" {
        fn piarc_computer_peer(fd: c_int, path: *const c_char) -> c_int;
    }
    pub(super) fn matches(fd: i32, path: &Path) -> bool {
        let Ok(path) = CString::new(path.as_os_str().as_bytes()) else {
            return false;
        };
        // SAFETY: the caller owns the socket for this call and the C string stays live throughout.
        unsafe { piarc_computer_peer(fd, path.as_ptr()) == 1 }
    }
}

#[cfg(windows)]
async fn open(dir: &Path, _life: &CancellationToken) -> Result<Streams, Failure> {
    use piarc_ports::{ProcessSpawner, SpawnSpec};
    use sha2::{Digest, Sha256};
    let program = dir.join("piarc-computer-service.exe");
    let expected = option_env!("PIARC_COMPUTER_SERVICE_SHA256").ok_or("runtimeUnavailable")?;
    let bytes = tokio::fs::read(&program)
        .await
        .map_err(|_| "runtimeUnavailable")?;
    let actual: String = Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if expected != actual {
        return Err("runtimeUnavailable");
    }
    let mut child = piarc_exec::ProcessTreeSpawner
        .spawn(SpawnSpec {
            program,
            cwd: dir.to_owned(),
            args: vec![],
            env: ["SystemRoot", "WINDIR", "TEMP", "TMP", "PATH"]
                .into_iter()
                .filter_map(|k| std::env::var_os(k).map(|v| (k.into(), v)))
                .collect(),
        })
        .map_err(|_| "runtimeUnavailable")?;
    tokio::spawn(async move {
        let _ = tokio::io::copy(&mut child.stderr, &mut tokio::io::sink()).await;
    });
    Ok((child.stdout, child.stdin, Some(child.control)))
}

#[cfg(not(any(target_os = "macos", windows)))]
async fn open(_: &Path, _: &CancellationToken) -> Result<Streams, Failure> {
    Err("runtimeUnavailable")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::io::{BufReader, duplex, split};

    #[cfg(target_os = "macos")]
    #[tokio::test(start_paused = true)]
    async fn authenticated_pair_survives_a_slow_human_selection() {
        let (read, mut user) = duplex(16);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(120)).await;
            let _ = user.write_all(b"P").await;
        });
        assert!(
            wait_for_pair(&CancellationToken::new(), std::future::ready(Ok(read)))
                .await
                .is_ok()
        );
    }

    #[cfg(target_os = "macos")]
    #[tokio::test(start_paused = true)]
    async fn pair_requires_an_authenticated_peer_and_can_be_stopped_during_confirmation() {
        let life = CancellationToken::new();
        let no_peer = std::future::pending::<Result<tokio::io::DuplexStream, Failure>>();
        assert_eq!(
            wait_for_pair(&life, no_peer).await.unwrap_err(),
            "pairingExpired"
        );
        let (read, mut peer) = duplex(16);
        peer.write_all(b"N").await.unwrap();
        assert_eq!(
            wait_for_pair(&life, std::future::ready(Ok(read)))
                .await
                .unwrap_err(),
            "pairingDenied"
        );
        let (read, _peer) = duplex(16);
        let stop = life.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(120)).await;
            stop.cancel();
        });
        assert_eq!(
            wait_for_pair(&life, std::future::ready(Ok(read)))
                .await
                .unwrap_err(),
            "cancelled"
        );
    }
    #[tokio::test]
    async fn thr20_stop_cuts_queued_input_and_cannot_replay_a_lost_ack() {
        let (core, service) = duplex(4096);
        let (read, write) = split(core);
        let link = Link::from_streams(
            (Box::pin(read), Box::pin(write), None),
            CancellationToken::new(),
        );
        let first = {
            let link = link.clone();
            tokio::spawn(async move { link.call(json!({"op":"act","sequence":1})).await })
        };
        let (read, mut write) = split(service);
        let mut read = BufReader::new(read);
        let mut line = String::new();
        read.read_line(&mut line).await.unwrap();
        assert_eq!(serde_json::from_str::<Value>(&line).unwrap()["sequence"], 1);
        let (reply, waiting) = oneshot::channel();
        link.tx
            .send(Job {
                request: json!({"op":"act","sequence":2}),
                reply,
            })
            .await
            .unwrap();
        link.cancel.cancel();
        line.clear();
        assert_eq!(read.read_line(&mut line).await.unwrap(), 0);
        // DuplexStream's split halves share ownership. Explicitly close the fake service's
        // write direction just as the native process would on exit.
        write.shutdown().await.unwrap();
        drop(write);
        assert!(link.stop().await);
        assert_eq!(first.await.unwrap(), Err("disconnected"));
        assert!(waiting.await.is_err());
        assert_eq!(
            link.call(json!({"op":"act","sequence":1})).await,
            Err("notConnected")
        );
    }
}
