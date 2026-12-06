//! One running language server: the process, its message loop and the client's view of it.
//!
//! [`Client::start`] launches the server through the injected `ProcessSpawner`, runs the
//! `initialize` handshake and sends the configured settings. Four tasks serve the process: a
//! writer (all messages go through one queue, so they are never interleaved), a reader
//! (responses to their callers, server requests answered at once, notifications into
//! [`State`]), a stderr drain (kept for error reports) and a waiter that owns the process
//! handle, reports the exit and kills on request.
//!
//! Requests carry their own timeout; a request that times out or whose caller gives up sends
//! `$/cancelRequest`. When the server exits every pending request fails with its exit code and
//! the last lines it wrote to stderr.

mod init;
pub mod state;

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use piarc_ports::{ProcessControl, ProcessSpawner, SpawnSpec, SpawnedProcess};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot, watch};

pub use init::{client_capabilities, position_encoding, save_includes_text, server_commands};
pub use state::{OpenDocument, Published, Ready, State, text_hash};

use crate::catalog;
use crate::error::{Error, METHOD_NOT_FOUND, Result};
use crate::position::Encoding;
use crate::rpc::{self, Incoming};
use crate::uri;

/// How to start a server.
#[derive(Debug, Clone)]
pub struct ClientConfig {
    /// A name for logs (`rust-analyzer @ <root>`).
    pub name: String,
    /// The program.
    pub program: PathBuf,
    /// Its arguments.
    pub args: Vec<OsString>,
    /// Its complete environment.
    pub env: Vec<(OsString, OsString)>,
    /// The project root: working directory, `rootUri` and the first workspace folder.
    pub root: PathBuf,
    /// `initializationOptions`.
    pub initialization_options: Value,
    /// Settings for `workspace/configuration` and `didChangeConfiguration`.
    pub settings: Value,
    /// How long `initialize` may take.
    pub init_timeout: Duration,
    /// How the server signals that its project is loaded.
    pub ready: Ready,
}

/// The outcome of syncing a document.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Synced {
    /// The version the server now has.
    pub version: i32,
    /// Whether anything was sent (`didOpen` or `didChange`).
    pub changed: bool,
}

type Reply = std::result::Result<Value, (i64, String)>;

struct Inner {
    name: String,
    out: mpsc::UnboundedSender<Vec<u8>>,
    kill: mpsc::UnboundedSender<()>,
    next_id: AtomicI64,
    pending: Mutex<HashMap<i64, oneshot::Sender<Reply>>>,
    state: Mutex<State>,
    changed: watch::Sender<u64>,
    settings: Mutex<Value>,
    folders: Mutex<Vec<PathBuf>>,
    capabilities: Mutex<Value>,
    encoding: Mutex<Encoding>,
    server_info: Mutex<Option<String>>,
    capture: Mutex<Option<Vec<Value>>>,
    capturing: tokio::sync::Mutex<()>,
    extension_tx: mpsc::UnboundedSender<(String, Value)>,
    extension_rx: Mutex<Option<mpsc::UnboundedReceiver<(String, Value)>>>,
}

/// A running server. Cloning shares the same process.
#[derive(Clone)]
pub struct Client {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for Client {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Client")
            .field("name", &self.inner.name)
            .finish_non_exhaustive()
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Client {
    /// Starts the server and completes the handshake.
    ///
    /// # Errors
    ///
    /// [`Error::Spawn`] when the program cannot start; the `initialize` request's errors
    /// (timeout, exit, error response). The process is killed on failure.
    pub async fn start(spawner: &dyn ProcessSpawner, config: ClientConfig) -> Result<Self> {
        let spec = SpawnSpec {
            program: config.program.clone(),
            args: config.args.clone(),
            cwd: uri::plain(&config.root),
            env: config.env.clone(),
        };
        let SpawnedProcess {
            stdin,
            stdout,
            stderr,
            control,
        } = spawner.spawn(spec).map_err(|source| Error::Spawn {
            program: config.program.display().to_string(),
            source,
        })?;
        let (out, out_rx) = mpsc::unbounded_channel();
        let (kill, kill_rx) = mpsc::unbounded_channel();
        let (extension_tx, extension_rx) = mpsc::unbounded_channel();
        let inner = Arc::new(Inner {
            name: config.name.clone(),
            out,
            kill,
            next_id: AtomicI64::new(1),
            pending: Mutex::new(HashMap::new()),
            state: Mutex::new(State {
                ready: config.ready,
                activity: Some(Instant::now()),
                ..State::default()
            }),
            changed: watch::channel(0).0,
            settings: Mutex::new(config.settings.clone()),
            folders: Mutex::new(vec![config.root.clone()]),
            capabilities: Mutex::new(Value::Null),
            encoding: Mutex::new(Encoding::Utf16),
            server_info: Mutex::new(None),
            capture: Mutex::new(None),
            capturing: tokio::sync::Mutex::new(()),
            extension_tx,
            extension_rx: Mutex::new(Some(extension_rx)),
        });
        tokio::spawn(writer(stdin, out_rx));
        tokio::spawn(reader(Arc::clone(&inner), stdout));
        tokio::spawn(drain_stderr(Arc::clone(&inner), stderr));
        tokio::spawn(waiter(Arc::clone(&inner), control, kill_rx));
        let client = Self { inner };
        if let Err(error) = client.initialize(&config).await {
            client.kill();
            let _ = client.wait_exit(Duration::from_secs(2)).await;
            return Err(client.with_stderr(error));
        }
        Ok(client)
    }

    async fn initialize(&self, config: &ClientConfig) -> Result<()> {
        let root_uri = uri::from_path(&config.root)
            .ok_or_else(|| Error::Invalid(format!("{} is not absolute", config.root.display())))?;
        let name = config
            .root
            .file_name()
            .map_or_else(|| "root".to_owned(), |n| n.to_string_lossy().into_owned());
        let params = json!({
            "processId": std::process::id(),
            "clientInfo": { "name": "PiArc" },
            "rootUri": root_uri,
            "rootPath": uri::plain(&config.root).display().to_string(),
            "workspaceFolders": [ { "uri": root_uri, "name": name } ],
            "initializationOptions": config.initialization_options,
            "capabilities": client_capabilities(),
            "trace": "off"
        });
        let result = self
            .request("initialize", params, config.init_timeout)
            .await?;
        let capabilities = result.get("capabilities").cloned().unwrap_or(Value::Null);
        *lock(&self.inner.encoding) = position_encoding(&capabilities);
        *lock(&self.inner.capabilities) = capabilities;
        *lock(&self.inner.server_info) = result.get("serverInfo").map(|info| {
            let name = info.get("name").and_then(Value::as_str).unwrap_or("server");
            match info.get("version").and_then(Value::as_str) {
                Some(version) => format!("{name} {version}"),
                None => name.to_owned(),
            }
        });
        self.notify("initialized", json!({}));
        self.notify(
            "workspace/didChangeConfiguration",
            json!({ "settings": config.settings }),
        );
        Ok(())
    }

    /// The name used in logs.
    #[must_use]
    pub fn name(&self) -> &str {
        &self.inner.name
    }

    /// The server's capabilities from `initialize`.
    #[must_use]
    pub fn capabilities(&self) -> Value {
        lock(&self.inner.capabilities).clone()
    }

    /// The negotiated position encoding.
    #[must_use]
    pub fn encoding(&self) -> Encoding {
        *lock(&self.inner.encoding)
    }

    /// The server's name and version, when it gave them.
    #[must_use]
    pub fn server_info(&self) -> Option<String> {
        lock(&self.inner.server_info).clone()
    }

    /// Whether the server handles a request method (statically or by registration).
    #[must_use]
    pub fn supports(&self, method: &str) -> bool {
        init::supports_statically(&lock(&self.inner.capabilities), method)
            || lock(&self.inner.state).registered(method)
    }

    /// Whether the server executes a command itself.
    #[must_use]
    pub fn executes(&self, command: &str) -> bool {
        server_commands(&lock(&self.inner.capabilities))
            .iter()
            .any(|c| c == command)
    }

    /// What the server is busy with (indexing, importing), if anything.
    #[must_use]
    pub fn busy(&self) -> Option<String> {
        lock(&self.inner.state).busy()
    }

    /// A health problem the server reported.
    #[must_use]
    pub fn health(&self) -> Option<String> {
        lock(&self.inner.state).health.clone()
    }

    /// The exit code once the process exited (`Some(None)`: exited without a code).
    #[must_use]
    pub fn exit_status(&self) -> Option<Option<i32>> {
        lock(&self.inner.state).exited
    }

    /// The last `lines` lines of stderr and logged warnings.
    #[must_use]
    pub fn log_tail(&self, lines: usize) -> String {
        lock(&self.inner.state).log_tail(lines)
    }

    /// The notifications the client does not handle itself (`tsserver/request`, …), for the
    /// owner to act on. Only the first call gets the receiver.
    #[must_use]
    pub fn take_extension_events(&self) -> Option<mpsc::UnboundedReceiver<(String, Value)>> {
        lock(&self.inner.extension_rx).take()
    }

    /// Sends a notification.
    pub fn notify(&self, method: &str, params: Value) {
        let _ = self
            .inner
            .out
            .send(rpc::encode(&rpc::notification(method, params)));
    }

    /// Sends a request and waits at most `timeout` for its answer.
    ///
    /// # Errors
    ///
    /// [`Error::Timeout`], [`Error::Exited`], [`Error::Response`].
    pub async fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value> {
        if self.exit_status().is_some() {
            return Err(self.exited());
        }
        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        lock(&self.inner.pending).insert(id, tx);
        let mut guard = Pending {
            client: self,
            id,
            done: false,
        };
        if self
            .inner
            .out
            .send(rpc::encode(&rpc::request(id, method, params)))
            .is_err()
        {
            guard.done = true;
            lock(&self.inner.pending).remove(&id);
            return Err(self.exited());
        }
        let answer = tokio::time::timeout(timeout, rx).await;
        match answer {
            Ok(Ok(reply)) => {
                guard.done = true;
                reply.map_err(|(code, message)| Error::Response {
                    method: method.to_owned(),
                    code,
                    message,
                })
            }
            Ok(Err(_)) => {
                guard.done = true;
                Err(self.exited())
            }
            Err(_) => Err(Error::Timeout {
                method: method.to_owned(),
                after: timeout,
            }),
        }
    }

    /// Runs a server command, collecting the edits it asks the client to apply
    /// (`workspace/applyEdit`) instead of applying them: Core shows them for approval first.
    ///
    /// # Errors
    ///
    /// The request's errors.
    pub async fn execute_capturing(
        &self,
        command: &str,
        arguments: Value,
        timeout: Duration,
    ) -> Result<(Value, Vec<Value>)> {
        let _turn = self.inner.capturing.lock().await;
        *lock(&self.inner.capture) = Some(Vec::new());
        let result = self
            .request(
                "workspace/executeCommand",
                json!({ "command": command, "arguments": arguments }),
                timeout,
            )
            .await;
        let edits = lock(&self.inner.capture).take().unwrap_or_default();
        result.map(|value| (value, edits))
    }

    /// Opens the document or sends its new text (full sync); nothing when the server already
    /// has this text.
    pub fn sync(&self, path: &Path, language_id: &str, text: &str) -> Synced {
        let key = uri::key(path);
        let hash = text_hash(text);
        let Some(document_uri) = uri::from_path(path) else {
            return Synced {
                version: 0,
                changed: false,
            };
        };
        let mut state = lock(&self.inner.state);
        let seq = state.publish_seq;
        if let Some(doc) = state.documents.get_mut(&key) {
            doc.used = Instant::now();
            if doc.hash == hash {
                return Synced {
                    version: doc.version,
                    changed: false,
                };
            }
            doc.version += 1;
            doc.hash = hash;
            let version = doc.version;
            doc.changed_seq = seq;
            drop(state);
            self.notify(
                "textDocument/didChange",
                json!({
                    "textDocument": { "uri": document_uri, "version": version },
                    "contentChanges": [ { "text": text } ]
                }),
            );
            return Synced {
                version,
                changed: true,
            };
        }
        state.activity = Some(Instant::now());
        let changed_seq = seq;
        state.documents.insert(
            key,
            OpenDocument {
                path: path.to_path_buf(),
                version: 1,
                hash,
                language_id: language_id.to_owned(),
                used: Instant::now(),
                changed_seq,
            },
        );
        drop(state);
        self.notify(
            "textDocument/didOpen",
            json!({ "textDocument": { "uri": document_uri, "languageId": language_id, "version": 1, "text": text } }),
        );
        Synced {
            version: 1,
            changed: true,
        }
    }

    /// Tells the server the document was saved.
    pub fn saved(&self, path: &Path, text: &str) {
        let Some(document_uri) = uri::from_path(path) else {
            return;
        };
        let params = if save_includes_text(&self.capabilities()) {
            json!({ "textDocument": { "uri": document_uri }, "text": text })
        } else {
            json!({ "textDocument": { "uri": document_uri } })
        };
        self.notify("textDocument/didSave", params);
    }

    /// Closes the document if it is open.
    pub fn close(&self, path: &Path) {
        let removed = lock(&self.inner.state).documents.remove(&uri::key(path));
        if removed.is_some()
            && let Some(document_uri) = uri::from_path(path)
        {
            self.notify(
                "textDocument/didClose",
                json!({ "textDocument": { "uri": document_uri } }),
            );
        }
    }

    /// The open documents.
    #[must_use]
    pub fn open_documents(&self) -> Vec<OpenDocument> {
        lock(&self.inner.state)
            .documents
            .values()
            .cloned()
            .collect()
    }

    /// Closes the least recently used documents beyond `keep`, and those unused for `idle`.
    pub fn close_unused(&self, keep: usize, idle: Duration) {
        let mut docs = self.open_documents();
        docs.sort_by_key(|d| std::cmp::Reverse(d.used));
        for (index, doc) in docs.iter().enumerate() {
            if index >= keep || doc.used.elapsed() > idle {
                self.close(&doc.path);
            }
        }
    }

    /// An open document.
    #[must_use]
    pub fn document(&self, path: &Path) -> Option<OpenDocument> {
        lock(&self.inner.state)
            .documents
            .get(&uri::key(path))
            .cloned()
    }

    /// Whether two handles are the same process.
    #[must_use]
    pub fn same(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.inner, &other.inner)
    }

    /// The version of an open document.
    #[must_use]
    pub fn document_version(&self, path: &Path) -> Option<i32> {
        lock(&self.inner.state)
            .documents
            .get(&uri::key(path))
            .map(|d| d.version)
    }

    /// The publish counter now; pass it to [`Client::wait_published`] after a change.
    #[must_use]
    pub fn publish_seq(&self) -> u64 {
        lock(&self.inner.state).publish_seq
    }

    /// The diagnostics last published for a document.
    #[must_use]
    pub fn published(&self, path: &Path) -> Option<Published> {
        lock(&self.inner.state)
            .diagnostics
            .get(&uri::key(path))
            .cloned()
    }

    /// Waits for diagnostics of `path` published after `since`: at once when they carry
    /// `version`, otherwise once no newer publish came for `settle`. `None` when nothing
    /// fresh arrived within `max`.
    pub async fn wait_published(
        &self,
        path: &Path,
        since: u64,
        version: Option<i32>,
        settle: Duration,
        max: Duration,
    ) -> Option<Published> {
        let key = uri::key(path);
        let deadline = Instant::now() + max;
        let mut changes = self.inner.changed.subscribe();
        loop {
            let wake = {
                let state = lock(&self.inner.state);
                match state.diagnostics.get(&key) {
                    Some(entry) if entry.seq > since => {
                        let exact = version.is_some_and(|v| entry.version == Some(i64::from(v)));
                        let settled = entry.at.elapsed() >= settle;
                        if exact || settled {
                            return Some(entry.clone());
                        }
                        Some(settle.saturating_sub(entry.at.elapsed()))
                    }
                    _ => None,
                }
            };
            if state_exited(&self.inner) {
                return None;
            }
            let now = Instant::now();
            if now >= deadline {
                return None;
            }
            let remaining = deadline - now;
            let nap = wake.map_or(remaining, |w| w.min(remaining));
            let _ = tokio::time::timeout(nap, changes.changed()).await;
        }
    }

    /// Pulls a document's diagnostics (`textDocument/diagnostic`); `Ok(None)` when the server
    /// only pushes.
    ///
    /// # Errors
    ///
    /// The request's errors.
    pub async fn pull_diagnostics(
        &self,
        path: &Path,
        timeout: Duration,
    ) -> Result<Option<Vec<Value>>> {
        if !self.supports("textDocument/diagnostic") {
            return Ok(None);
        }
        let Some(document_uri) = uri::from_path(path) else {
            return Ok(None);
        };
        let result = self
            .request(
                "textDocument/diagnostic",
                json!({ "textDocument": { "uri": document_uri } }),
                timeout,
            )
            .await?;
        let items = match result.get("kind").and_then(Value::as_str) {
            Some("full") => result.get("items").and_then(Value::as_array).cloned(),
            Some("unchanged") => self.published(path).map(|p| p.items),
            _ if result.is_null() => None,
            _ => result.get("items").and_then(Value::as_array).cloned(),
        };
        Ok(Some(items.unwrap_or_default()))
    }

    /// Waits until the server reports no work for `settle`, at most `max`; whether it did.
    pub async fn wait_idle(&self, settle: Duration, max: Duration) -> bool {
        let deadline = Instant::now() + max;
        let mut changes = self.inner.changed.subscribe();
        loop {
            let idle_for = {
                let state = lock(&self.inner.state);
                if state.exited.is_some() {
                    return false;
                }
                if state.busy().is_some() {
                    None
                } else {
                    Some(state.activity.map_or(settle, |t| t.elapsed()))
                }
            };
            if idle_for.is_some_and(|d| d >= settle) {
                return true;
            }
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            let nap = idle_for.map_or(deadline - now, |d| (settle - d).min(deadline - now));
            let _ = tokio::time::timeout(nap, changes.changed()).await;
        }
    }

    /// Replaces the settings answered to `workspace/configuration` and announces them.
    pub fn set_settings(&self, settings: Value) {
        *lock(&self.inner.settings) = settings.clone();
        self.notify(
            "workspace/didChangeConfiguration",
            json!({ "settings": settings }),
        );
    }

    /// Announces file changes the client knows of (`workspace/didChangeWatchedFiles`): `1`
    /// created, `2` changed, `3` deleted.
    pub fn files_changed(&self, changes: &[(PathBuf, u8)]) {
        let events: Vec<Value> = changes
            .iter()
            .filter_map(|(path, kind)| {
                uri::from_path(path).map(|u| json!({ "uri": u, "type": kind }))
            })
            .collect();
        if !events.is_empty() {
            self.notify(
                "workspace/didChangeWatchedFiles",
                json!({ "changes": events }),
            );
        }
    }

    /// Asks the server to exit: `shutdown`, `exit`, then a kill if it does not go within
    /// `grace`.
    pub async fn shutdown(&self, grace: Duration) {
        if self.exit_status().is_some() {
            return;
        }
        let _ = self.request("shutdown", Value::Null, grace).await;
        self.notify("exit", Value::Null);
        if !self.wait_exit(grace).await {
            self.kill();
            let _ = self.wait_exit(Duration::from_secs(2)).await;
        }
    }

    /// Kills the process (its whole tree, with `piarc-exec`'s spawner).
    pub fn kill(&self) {
        let _ = self.inner.kill.send(());
    }

    /// Waits for the process to exit; whether it did within `max`.
    pub async fn wait_exit(&self, max: Duration) -> bool {
        let mut changes = self.inner.changed.subscribe();
        let deadline = Instant::now() + max;
        loop {
            if self.exit_status().is_some() {
                return true;
            }
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            let _ = tokio::time::timeout(deadline - now, changes.changed()).await;
        }
    }

    fn exited(&self) -> Error {
        let state = lock(&self.inner.state);
        Error::Exited {
            code: state.exited.flatten(),
            stderr: state.log_tail(8),
        }
    }

    fn with_stderr(&self, error: Error) -> Error {
        match error {
            Error::Exited { .. } => self.exited(),
            other => other,
        }
    }
}

fn state_exited(inner: &Inner) -> bool {
    lock(&inner.state).exited.is_some()
}

/// Cancels a request whose caller stopped waiting.
struct Pending<'a> {
    client: &'a Client,
    id: i64,
    done: bool,
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        if self.done {
            return;
        }
        lock(&self.client.inner.pending).remove(&self.id);
        self.client
            .notify("$/cancelRequest", json!({ "id": self.id }));
    }
}

impl Inner {
    fn bump(&self) {
        self.changed.send_modify(|n| *n = n.wrapping_add(1));
    }

    fn dispatch(&self, message: Value) {
        match rpc::classify(message) {
            Ok(Incoming::Response { id, outcome }) => {
                if let Some(tx) = lock(&self.pending).remove(&id) {
                    let _ = tx.send(outcome);
                }
            }
            Ok(Incoming::Request { id, method, params }) => {
                let reply = match self.answer(&method, &params) {
                    Ok(result) => rpc::reply(id, result),
                    Err((code, message)) => rpc::reply_error(id, code, &message),
                };
                let _ = self.out.send(rpc::encode(&reply));
            }
            Ok(Incoming::Notification { method, params }) => {
                let handled = lock(&self.state).notification(&method, &params);
                if handled {
                    self.bump();
                } else {
                    let _ = self.extension_tx.send((method, params));
                }
            }
            Err(error) => tracing::debug!(server = %self.name, %error, "ignored a message"),
        }
    }

    /// The settings sections a `workspace/configuration` request asks for.
    fn configuration(&self, params: &Value) -> Value {
        let settings = lock(&self.settings).clone();
        let items = params
            .get("items")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Value::Array(
            items
                .iter()
                .map(|item| {
                    let section = item.get("section").and_then(Value::as_str).unwrap_or("");
                    catalog::section(&settings, section)
                        .cloned()
                        .unwrap_or(Value::Null)
                })
                .collect(),
        )
    }

    /// Records the capabilities a `client/registerCapability` request registers.
    fn register(&self, params: &Value) {
        let mut state = lock(&self.state);
        for r in params
            .get("registrations")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if let (Some(id), Some(m)) = (
                r.get("id").and_then(Value::as_str),
                r.get("method").and_then(Value::as_str),
            ) {
                let options = r.get("registerOptions").cloned().unwrap_or(Value::Null);
                state
                    .registrations
                    .insert(id.to_owned(), (m.to_owned(), options));
            }
        }
        drop(state);
        self.bump();
    }

    fn answer(&self, method: &str, params: &Value) -> Reply {
        match method {
            "workspace/configuration" => Ok(self.configuration(params)),
            "client/registerCapability" => {
                self.register(params);
                Ok(Value::Null)
            }
            "client/unregisterCapability" => {
                let mut state = lock(&self.state);
                // The protocol spells the member `unregisterations`.
                for r in params
                    .get("unregisterations")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    if let Some(id) = r.get("id").and_then(Value::as_str) {
                        state.registrations.remove(id);
                    }
                }
                Ok(Value::Null)
            }
            "workspace/workspaceFolders" => Ok(Value::Array(
                lock(&self.folders)
                    .iter()
                    .filter_map(|f| {
                        let name = f
                            .file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                            .unwrap_or_default();
                        uri::from_path(f).map(|u| json!({ "uri": u, "name": name }))
                    })
                    .collect(),
            )),
            "workspace/applyEdit" => {
                let mut capture = lock(&self.capture);
                match capture.as_mut() {
                    Some(edits) => {
                        edits.push(params.get("edit").cloned().unwrap_or(Value::Null));
                        Ok(json!({ "applied": true }))
                    }
                    None => Ok(json!({
                        "applied": false,
                        "failureReason": "PiArc applies workspace edits only after the user reviews them"
                    })),
                }
            }
            "window/showDocument" => Ok(json!({ "success": false })),
            "window/workDoneProgress/create" | "window/showMessageRequest" => Ok(Value::Null),
            m if m.ends_with("/refresh") => Ok(Value::Null),
            _ => Err((
                METHOD_NOT_FOUND,
                format!("{method} is not supported by PiArc"),
            )),
        }
    }
}

async fn writer(
    mut stdin: std::pin::Pin<Box<dyn AsyncWrite + Send>>,
    mut rx: mpsc::UnboundedReceiver<Vec<u8>>,
) {
    while let Some(bytes) = rx.recv().await {
        if stdin.write_all(&bytes).await.is_err() || stdin.flush().await.is_err() {
            break;
        }
    }
}

async fn reader(inner: Arc<Inner>, stdout: std::pin::Pin<Box<dyn AsyncRead + Send>>) {
    let mut reader = BufReader::new(stdout);
    loop {
        match rpc::read_message(&mut reader).await {
            Ok(Some(message)) => inner.dispatch(message),
            Ok(None) => break,
            Err(error) => {
                lock(&inner.state).log_line(&format!("PiArc: unreadable output: {error}"));
                tracing::warn!(server = %inner.name, %error, "the language server's output broke");
                break;
            }
        }
    }
    // Without its output the server is useless: end it so the waiter reports the exit.
    let _ = inner.kill.send(());
}

async fn drain_stderr(inner: Arc<Inner>, stderr: std::pin::Pin<Box<dyn AsyncRead + Send>>) {
    let mut lines = BufReader::new(stderr).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        tracing::debug!(target: "piarc_lsp::server", server = %inner.name, "{line}");
        lock(&inner.state).log_line(&line);
    }
}

async fn waiter(
    inner: Arc<Inner>,
    mut control: Box<dyn ProcessControl>,
    mut kill: mpsc::UnboundedReceiver<()>,
) {
    let mut kill_open = true;
    let status = loop {
        let outcome = if kill_open {
            tokio::select! {
                status = control.wait() => Some(status),
                request = kill.recv() => {
                    kill_open = request.is_some();
                    None
                }
            }
        } else {
            Some(control.wait().await)
        };
        match outcome {
            Some(status) => break status,
            None if kill_open => {
                let _ = control.kill();
            }
            None => {}
        }
    };
    let code = status.ok().and_then(|s| s.code);
    lock(&inner.state).exited = Some(code);
    lock(&inner.pending).clear();
    inner.bump();
    tracing::debug!(server = %inner.name, ?code, "the language server exited");
}
