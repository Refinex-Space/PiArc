//! Protocol fixtures for `Client`: a scripted server in the test process, connected through
//! in-memory pipes by a fake `ProcessSpawner`. These check the client's side of the protocol;
//! real servers are exercised by Core's acceptance tests.

use std::io;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use piarc_lsp::client::{Client, ClientConfig};
use piarc_lsp::rpc::{self, Incoming};
use piarc_lsp::{Encoding, Error, uri};
use piarc_ports::{
    BoxFuture, ExitStatus, ProcessControl, ProcessSpawner, SpawnSpec, SpawnedProcess,
};
use serde_json::{Value, json};
use tokio::io::{AsyncWriteExt, BufReader, DuplexStream, ReadHalf, WriteHalf};
use tokio::sync::{mpsc, oneshot};

/// The server's ends of the pipes, handed to the test.
struct ServerEnd {
    reader: BufReader<ReadHalf<DuplexStream>>,
    writer: WriteHalf<DuplexStream>,
    exit: oneshot::Sender<i32>,
}

struct FakeSpawner {
    ends: Mutex<Option<mpsc::UnboundedSender<ServerEnd>>>,
}

struct FakeControl {
    exit: Option<oneshot::Receiver<i32>>,
    killed: Arc<Mutex<bool>>,
}

impl ProcessControl for FakeControl {
    fn pid(&self) -> Option<u32> {
        Some(1)
    }

    fn kill(&mut self) -> io::Result<()> {
        *self
            .killed
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = true;
        self.exit = None;
        Ok(())
    }

    fn wait(&mut self) -> BoxFuture<'_, io::Result<ExitStatus>> {
        Box::pin(async move {
            let code = match self.exit.as_mut() {
                Some(rx) => rx.await.unwrap_or(137),
                None => 137,
            };
            Ok(ExitStatus {
                code: Some(code),
                signal: None,
            })
        })
    }
}

impl ProcessSpawner for FakeSpawner {
    fn spawn(&self, _spec: SpawnSpec) -> io::Result<SpawnedProcess> {
        let (client_in, server_out) = tokio::io::duplex(1 << 20);
        let (server_in, client_out) = tokio::io::duplex(1 << 20);
        let (_err_w, err_r) = tokio::io::duplex(64);
        let (exit_tx, exit_rx) = oneshot::channel();
        let (server_read, _) = tokio::io::split(server_in);
        let (_, server_write) = tokio::io::split(server_out);
        let (client_read, _) = tokio::io::split(client_in);
        let (_, client_write) = tokio::io::split(client_out);
        if let Some(tx) = self
            .ends
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
        {
            let _ = tx.send(ServerEnd {
                reader: BufReader::new(server_read),
                writer: server_write,
                exit: exit_tx,
            });
        }
        Ok(SpawnedProcess {
            stdin: Box::pin(client_write),
            stdout: Box::pin(client_read),
            stderr: Box::pin(err_r),
            control: Box::new(FakeControl {
                exit: Some(exit_rx),
                killed: Arc::new(Mutex::new(false)),
            }),
        })
    }
}

impl ServerEnd {
    async fn next(&mut self) -> Incoming {
        loop {
            let Some(message) = rpc::read_message(&mut self.reader).await.ok().flatten() else {
                return Incoming::Notification {
                    method: "<eof>".into(),
                    params: Value::Null,
                };
            };
            // Answers to the server's own requests (string ids) are read by the tests that send them.
            if let Ok(incoming) = rpc::classify(message) {
                return incoming;
            }
        }
    }

    /// The next request with `method`, skipping notifications.
    async fn request(&mut self, method: &str) -> (Value, Value) {
        loop {
            if let Incoming::Request {
                id,
                method: m,
                params,
            } = self.next().await
                && m == method
            {
                return (id, params);
            }
        }
    }

    async fn notification(&mut self, method: &str) -> Value {
        loop {
            match self.next().await {
                Incoming::Notification { method: m, params } if m == method || m == "<eof>" => {
                    return params;
                }
                _ => {}
            }
        }
    }

    async fn send(&mut self, message: Value) {
        let _ = self.writer.write_all(&rpc::encode(&message)).await;
        let _ = self.writer.flush().await;
    }

    async fn reply(&mut self, id: Value, result: Value) {
        self.send(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
            .await;
    }
}

fn root() -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(r"C:\work\proj")
    } else {
        PathBuf::from("/work/proj")
    }
}

fn config() -> ClientConfig {
    ClientConfig {
        name: "fake".into(),
        program: PathBuf::from("fake-ls"),
        args: Vec::new(),
        env: Vec::new(),
        root: root(),
        initialization_options: json!({ "opt": 1 }),
        settings: json!({ "python": { "analysis": { "mode": "strict" } } }),
        init_timeout: Duration::from_secs(5),
        ready: piarc_lsp::client::Ready::Progress,
    }
}

/// Starts a client against a scripted server; the server completes the handshake with
/// `capabilities` and is returned for the test to drive.
async fn started(capabilities: Value) -> (Client, ServerEnd) {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let spawner = FakeSpawner {
        ends: Mutex::new(Some(tx)),
    };
    let handshake = tokio::spawn(async move {
        let mut server = rx.recv().await.unwrap_or_else(|| panic!("no spawn"));
        let (id, params) = server.request("initialize").await;
        assert_eq!(params["initializationOptions"], json!({ "opt": 1 }));
        assert_eq!(
            params["capabilities"]["general"]["positionEncodings"][0],
            "utf-8"
        );
        assert_eq!(
            params["workspaceFolders"][0]["uri"],
            json!(uri::from_path(&root()))
        );
        server.reply(id, json!({ "capabilities": capabilities, "serverInfo": { "name": "fake", "version": "1.0" } })).await;
        let _ = server.notification("initialized").await;
        let settings = server
            .notification("workspace/didChangeConfiguration")
            .await;
        assert_eq!(settings["settings"]["python"]["analysis"]["mode"], "strict");
        server
    });
    let client = Client::start(&spawner, config())
        .await
        .unwrap_or_else(|e| panic!("{e}"));
    let server = handshake.await.unwrap_or_else(|e| panic!("{e}"));
    (client, server)
}

#[tokio::test]
async fn the_handshake_negotiates_utf8_and_answers_configuration() {
    let (client, mut server) =
        started(json!({ "positionEncoding": "utf-8", "definitionProvider": true })).await;
    assert_eq!(client.encoding(), Encoding::Utf8);
    assert_eq!(client.server_info().as_deref(), Some("fake 1.0"));
    assert!(client.supports("textDocument/definition"));
    assert!(!client.supports("textDocument/diagnostic"));
    let _ = &mut server;
}

#[tokio::test]
async fn server_requests_are_answered_and_registrations_count() {
    let (client, mut server) = started(json!({})).await;
    server.send(json!({ "jsonrpc": "2.0", "id": "r1", "method": "client/registerCapability",
        "params": { "registrations": [ { "id": "d", "method": "textDocument/diagnostic", "registerOptions": {} } ] } })).await;
    server
        .send(
            json!({ "jsonrpc": "2.0", "id": 7, "method": "workspace/configuration",
        "params": { "items": [ { "section": "python.analysis" }, { "section": "missing" } ] } }),
        )
        .await;
    server.send(json!({ "jsonrpc": "2.0", "id": 8, "method": "workspace/applyEdit", "params": { "edit": {} } })).await;
    server
        .send(json!({ "jsonrpc": "2.0", "id": 9, "method": "custom/unknown", "params": {} }))
        .await;
    let mut answers = Vec::new();
    while answers.len() < 4 {
        let message = rpc::read_message(&mut server.reader)
            .await
            .ok()
            .flatten()
            .unwrap_or(Value::Null);
        if message.get("method").is_none() {
            answers.push(message);
        }
    }
    assert_eq!(answers[0]["result"], Value::Null);
    assert_eq!(answers[1]["result"], json!([{ "mode": "strict" }, null]));
    assert_eq!(answers[2]["result"]["applied"], false);
    assert_eq!(answers[3]["error"]["code"], -32601);
    assert!(client.supports("textDocument/diagnostic"));
}

#[tokio::test]
async fn documents_sync_in_full_with_versions() {
    let (client, mut server) = started(json!({})).await;
    let file = root().join("src").join("a.ts");
    let first = client.sync(&file, "typescript", "let a = 1;\n");
    assert_eq!((first.version, first.changed), (1, true));
    let open = server.notification("textDocument/didOpen").await;
    assert_eq!(open["textDocument"]["version"], 1);
    assert_eq!(open["textDocument"]["languageId"], "typescript");
    let same = client.sync(&file, "typescript", "let a = 1;\n");
    assert!(!same.changed);
    let next = client.sync(&file, "typescript", "let a = 2;\n");
    assert_eq!(next.version, 2);
    let change = server.notification("textDocument/didChange").await;
    assert_eq!(change["contentChanges"][0]["text"], "let a = 2;\n");
    client.close(&file);
    let close = server.notification("textDocument/didClose").await;
    assert_eq!(close["textDocument"]["uri"], json!(uri::from_path(&file)));
    assert!(client.open_documents().is_empty());
}

#[tokio::test]
async fn diagnostics_are_taken_at_their_version_or_once_settled() {
    let (client, mut server) = started(json!({})).await;
    let file = root().join("a.py");
    let u = uri::from_path(&file);
    let since = client.publish_seq();
    let waiting = {
        let client = client.clone();
        let file = file.clone();
        tokio::spawn(async move {
            client
                .wait_published(
                    &file,
                    since,
                    Some(3),
                    Duration::from_millis(250),
                    Duration::from_secs(5),
                )
                .await
        })
    };
    server
        .send(
            json!({ "jsonrpc": "2.0", "method": "textDocument/publishDiagnostics",
        "params": { "uri": u, "version": 2, "diagnostics": [ { "message": "old" } ] } }),
        )
        .await;
    server
        .send(
            json!({ "jsonrpc": "2.0", "method": "textDocument/publishDiagnostics",
        "params": { "uri": u, "version": 3, "diagnostics": [ { "message": "new" } ] } }),
        )
        .await;
    let got = waiting.await.ok().flatten();
    assert_eq!(
        got.map(|p| p.items[0]["message"].clone()),
        Some(json!("new"))
    );
    // Without a version echo, the latest publish wins once it settles.
    let since = client.publish_seq();
    server
        .send(
            json!({ "jsonrpc": "2.0", "method": "textDocument/publishDiagnostics",
        "params": { "uri": u, "diagnostics": [] } }),
        )
        .await;
    let settled = client
        .wait_published(
            &file,
            since,
            Some(4),
            Duration::from_millis(100),
            Duration::from_secs(5),
        )
        .await;
    assert_eq!(settled.map(|p| p.items.len()), Some(0));
    // Nothing fresh: no answer instead of a stale one.
    let since = client.publish_seq();
    let none = client
        .wait_published(
            &file,
            since,
            None,
            Duration::from_millis(50),
            Duration::from_millis(200),
        )
        .await;
    assert!(none.is_none());
}

#[tokio::test]
async fn timeouts_cancel_and_exits_fail_pending_requests() {
    let (client, mut server) = started(json!({})).await;
    let result = client
        .request("textDocument/hover", json!({}), Duration::from_millis(100))
        .await;
    assert!(matches!(result, Err(Error::Timeout { .. })));
    let (id, _) = server.request("textDocument/hover").await;
    let cancel = server.notification("$/cancelRequest").await;
    assert_eq!(cancel["id"], id);
    let pending = {
        let client = client.clone();
        tokio::spawn(async move {
            client
                .request(
                    "textDocument/references",
                    json!({}),
                    Duration::from_secs(10),
                )
                .await
        })
    };
    let _ = server.request("textDocument/references").await;
    let _ = server.exit.send(3);
    let outcome = pending.await.unwrap_or_else(|e| panic!("{e}"));
    assert!(
        matches!(outcome, Err(Error::Exited { code: Some(3), .. })),
        "{outcome:?}"
    );
    assert!(client.wait_exit(Duration::from_secs(1)).await);
    assert!(matches!(
        client.request("x", json!({}), Duration::from_secs(1)).await,
        Err(Error::Exited { .. })
    ));
}

#[tokio::test]
async fn commands_have_their_edits_captured_for_review() {
    let (client, mut server) =
        started(json!({ "executeCommandProvider": { "commands": ["organize"] } })).await;
    assert!(client.executes("organize"));
    let run = {
        let client = client.clone();
        tokio::spawn(async move {
            client
                .execute_capturing("organize", json!(["a"]), Duration::from_secs(5))
                .await
        })
    };
    let (id, params) = server.request("workspace/executeCommand").await;
    assert_eq!(params["command"], "organize");
    server.send(json!({ "jsonrpc": "2.0", "id": 50, "method": "workspace/applyEdit", "params": { "edit": { "changes": {} } } })).await;
    // The client answers applied while capturing; then the command returns.
    loop {
        let message = rpc::read_message(&mut server.reader)
            .await
            .ok()
            .flatten()
            .unwrap_or(Value::Null);
        if message["id"] == 50 {
            assert_eq!(message["result"]["applied"], true);
            break;
        }
    }
    server.reply(id, Value::Null).await;
    let (_, edits) = run
        .await
        .unwrap_or_else(|e| panic!("{e}"))
        .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(edits, vec![json!({ "changes": {} })]);
}

#[tokio::test]
async fn progress_and_shutdown_follow_the_protocol() {
    let (client, mut server) = started(json!({})).await;
    server.send(json!({ "jsonrpc": "2.0", "method": "$/progress", "params": { "token": "t", "value": { "kind": "begin", "title": "Indexing" } } })).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(client.busy().as_deref(), Some("Indexing"));
    assert!(
        !client
            .wait_idle(Duration::from_millis(50), Duration::from_millis(150))
            .await
    );
    server.send(json!({ "jsonrpc": "2.0", "method": "$/progress", "params": { "token": "t", "value": { "kind": "end" } } })).await;
    assert!(
        client
            .wait_idle(Duration::from_millis(50), Duration::from_secs(2))
            .await
    );
    let stopping = {
        let client = client.clone();
        tokio::spawn(async move { client.shutdown(Duration::from_secs(2)).await })
    };
    let (id, _) = server.request("shutdown").await;
    server.reply(id, Value::Null).await;
    let _ = server.notification("exit").await;
    let _ = server.exit.send(0);
    let _ = stopping.await;
    assert_eq!(client.exit_status(), Some(Some(0)));
}
