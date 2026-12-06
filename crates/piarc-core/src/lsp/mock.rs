//! A scripted language server for Core's tests (protocol fixtures, not a real server): a toy
//! language in `.mock` files, served over in-memory pipes by [`MockSpawner`].
//!
//! - `def NAME` defines NAME; any whole-word use of NAME refers to it.
//! - `import STEM` refers to the file `STEM.mock`; moving that file rewrites the imports.
//! - A line containing `ERROR` has an error diagnostic, fixed by the code action
//!   "Remove ERROR"; diagnostics are pushed with the document's version.
//! - Opening a document that contains `CRASH` makes the server exit with code 3.
//!
//! Positions are UTF-16 (the protocol default), so tests exercise the conversion.
//!
//! Started for the Vue server (its arguments name `vue-language-server`), it asks
//! `tsserver/request` `_vue:projectInfo` for each opened document and publishes the answer as a
//! diagnostic (`project: <configFileName>`, `project: none` for `null`). Like the real server
//! (vscode-jsonrpc passes an array as one positional argument) the request is `[[id, command,
//! args]]` and only a `[[id, body]]` answer counts; any other shape is ignored. Started as its
//! TypeScript companion (arguments name `typescript-language-server`), it answers
//! `typescript.tsserverRequest` with `{ body: { configFileName, command } }`. Both serve the toy
//! language for `.mock`, `.ts` and `.vue` files.

use std::collections::HashMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use piarc_lsp::rpc::{self, Incoming};
use piarc_lsp::{LineIndex, Position, Range, uri};
use piarc_ports::{
    BoxFuture, ExitStatus, ProcessControl, ProcessSpawner, SpawnSpec, SpawnedProcess,
};
use serde_json::{Value, json};
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::sync::oneshot;

/// Starts [`serve`] for every spawn; counts the starts.
#[derive(Default)]
pub(crate) struct MockSpawner {
    pub starts: AtomicUsize,
    /// The role of each process started, in order (`toy`, `vue`, `companion`).
    pub roles: Mutex<Vec<&'static str>>,
}

struct Control {
    exit: Option<oneshot::Receiver<i32>>,
    kill: Option<oneshot::Sender<()>>,
}

impl ProcessControl for Control {
    fn pid(&self) -> Option<u32> {
        Some(42)
    }

    fn kill(&mut self) -> io::Result<()> {
        if let Some(kill) = self.kill.take() {
            let _ = kill.send(());
        }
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

impl ProcessSpawner for MockSpawner {
    fn spawn(&self, spec: SpawnSpec) -> io::Result<SpawnedProcess> {
        self.starts.fetch_add(1, Ordering::SeqCst);
        let (client_side, server_side) = tokio::io::duplex(1 << 20);
        let (client_read, client_write) = tokio::io::split(client_side);
        let (server_read, server_write) = tokio::io::split(server_side);
        let (_stderr_w, stderr_r) = tokio::io::duplex(64);
        let (exit_tx, exit_rx) = oneshot::channel();
        let (kill_tx, kill_rx) = oneshot::channel();
        let named = |name: &str| {
            spec.program.to_string_lossy().contains(name)
                || spec.args.iter().any(|a| a.to_string_lossy().contains(name))
        };
        let role = if named("vue-language-server") {
            Role::Vue
        } else if named("typescript-language-server") {
            Role::Companion
        } else {
            Role::Toy
        };
        if let Ok(mut roles) = self.roles.lock() {
            roles.push(role.name());
        }
        tokio::spawn(serve(
            spec.cwd,
            role,
            server_read,
            server_write,
            exit_tx,
            kill_rx,
        ));
        Ok(SpawnedProcess {
            stdin: Box::pin(client_write),
            stdout: Box::pin(client_read),
            stderr: Box::pin(stderr_r),
            control: Box::new(Control {
                exit: Some(exit_rx),
                kill: Some(kill_tx),
            }),
        })
    }
}

/// What a started process plays.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Role {
    Toy,
    Vue,
    Companion,
}

impl Role {
    fn name(self) -> &'static str {
        match self {
            Self::Toy => "toy",
            Self::Vue => "vue",
            Self::Companion => "companion",
        }
    }
}

struct Server {
    root: PathBuf,
    open: Mutex<HashMap<String, (PathBuf, String)>>,
}

impl Server {
    fn text(&self, path: &Path) -> Option<String> {
        if let Some((_, text)) = self.open.lock().ok()?.get(&uri::key(path)) {
            return Some(text.clone());
        }
        std::fs::read_to_string(path).ok()
    }

    fn files(&self) -> Vec<PathBuf> {
        let mut out = Vec::new();
        let mut stack = vec![self.root.clone()];
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                } else if path
                    .extension()
                    .is_some_and(|e| e == "mock" || e == "ts" || e == "vue")
                {
                    out.push(path);
                }
            }
        }
        out.sort();
        out
    }

    /// Every whole-word occurrence of `word` in the project: (file, range).
    fn occurrences(&self, word: &str) -> Vec<(PathBuf, Range)> {
        let mut out = Vec::new();
        for file in self.files() {
            let Some(text) = self.text(&file) else {
                continue;
            };
            let index = LineIndex::new(&text);
            for (offset, _) in text.match_indices(word) {
                let before = text[..offset].chars().next_back();
                let after = text[offset + word.len()..].chars().next();
                if before.is_some_and(is_ident) || after.is_some_and(is_ident) {
                    continue;
                }
                let start = index.position(offset, piarc_lsp::Encoding::Utf16);
                let end = index.position(offset + word.len(), piarc_lsp::Encoding::Utf16);
                out.push((file.clone(), Range { start, end }));
            }
        }
        out
    }

    fn word_at(&self, params: &Value) -> Option<(PathBuf, String, Range)> {
        let path = uri::to_path(params.pointer("/textDocument/uri")?.as_str()?)?;
        let position = Position::from_json(params.get("position")?)?;
        let text = self.text(&path)?;
        let index = LineIndex::new(&text);
        let offset = index.offset(position, piarc_lsp::Encoding::Utf16)?;
        let start = text[..offset]
            .char_indices()
            .rev()
            .take_while(|(_, c)| is_ident(*c))
            .last()
            .map_or(offset, |(i, _)| i);
        let end = text[offset..]
            .char_indices()
            .find(|(_, c)| !is_ident(*c))
            .map_or(text.len(), |(i, _)| offset + i);
        (end > start).then(|| {
            let range = Range {
                start: index.position(start, piarc_lsp::Encoding::Utf16),
                end: index.position(end, piarc_lsp::Encoding::Utf16),
            };
            (path, text[start..end].to_owned(), range)
        })
    }

    fn location(path: &Path, range: Range) -> Value {
        json!({ "uri": uri::from_path(path), "range": range.to_json() })
    }

    fn diagnostics(text: &str) -> Vec<Value> {
        let index = LineIndex::new(text);
        (0..index.line_count())
            .filter_map(|line| {
                let content = index.line(line)?;
                let column = content.find("ERROR")?;
                let start = Position { line: u32::try_from(line).ok()?, character: u32::try_from(content[..column].encode_utf16().count()).ok()? };
                let end = Position { line: start.line, character: start.character + 5 };
                Some(json!({ "range": Range { start, end }.to_json(), "severity": 1, "source": "mock", "message": "ERROR is not allowed" }))
            })
            .collect()
    }

    fn answer(&self, method: &str, params: &Value) -> Value {
        match method {
            "initialize" => json!({ "capabilities": {
                "textDocumentSync": { "openClose": true, "change": 1, "save": { "includeText": false } },
                "definitionProvider": true,
                "referencesProvider": true,
                "hoverProvider": true,
                "documentSymbolProvider": true,
                "workspaceSymbolProvider": true,
                "renameProvider": { "prepareProvider": true },
                "codeActionProvider": true,
                "workspace": { "fileOperations": { "willRename": { "filters": [ { "pattern": { "glob": "**/*.mock" } } ] } } }
            }, "serverInfo": { "name": "mock-ls", "version": "1.0" } }),
            "textDocument/definition" => match self.word_at(params) {
                Some((_, word, _)) => {
                    let def = format!("def {word}");
                    let found = self.occurrences(&word).into_iter().find(|(file, range)| {
                        self.text(file).is_some_and(|t| {
                            LineIndex::new(&t)
                                .line(range.start.line as usize)
                                .is_some_and(|l| l.trim_start().starts_with(&def))
                        })
                    });
                    found.map_or(Value::Null, |(f, r)| Self::location(&f, r))
                }
                None => Value::Null,
            },
            "textDocument/references" => match self.word_at(params) {
                Some((_, word, _)) => Value::Array(
                    self.occurrences(&word)
                        .iter()
                        .map(|(f, r)| Self::location(f, *r))
                        .collect(),
                ),
                None => Value::Array(Vec::new()),
            },
            "textDocument/hover" => match self.word_at(params) {
                Some((_, word, _)) => {
                    json!({ "contents": { "kind": "markdown", "value": format!("mock symbol `{word}`") } })
                }
                None => Value::Null,
            },
            "textDocument/documentSymbol" => {
                let Some(path) = params
                    .pointer("/textDocument/uri")
                    .and_then(Value::as_str)
                    .and_then(uri::to_path)
                else {
                    return Value::Null;
                };
                let text = self.text(&path).unwrap_or_default();
                let index = LineIndex::new(&text);
                Value::Array(
                    (0..index.line_count())
                        .filter_map(|line| {
                            let name = index.line(line)?.trim_start().strip_prefix("def ")?.split_whitespace().next()?.to_owned();
                            let r = Range { start: Position { line: u32::try_from(line).ok()?, character: 0 }, end: Position { line: u32::try_from(line).ok()?, character: 1 } };
                            Some(json!({ "name": name, "kind": 12, "range": r.to_json(), "selectionRange": r.to_json() }))
                        })
                        .collect(),
                )
            }
            "workspace/symbol" => {
                let query = params.get("query").and_then(Value::as_str).unwrap_or("");
                let mut out = Vec::new();
                for file in self.files() {
                    let text = self.text(&file).unwrap_or_default();
                    let index = LineIndex::new(&text);
                    for line in 0..index.line_count() {
                        if let Some(name) = index
                            .line(line)
                            .and_then(|l| l.trim_start().strip_prefix("def "))
                            .and_then(|l| l.split_whitespace().next())
                            && name.contains(query)
                        {
                            let r = Range {
                                start: Position {
                                    line: u32::try_from(line).unwrap_or(0),
                                    character: 0,
                                },
                                end: Position {
                                    line: u32::try_from(line).unwrap_or(0),
                                    character: 1,
                                },
                            };
                            out.push(json!({ "name": name, "kind": 12, "location": Self::location(&file, r) }));
                        }
                    }
                }
                Value::Array(out)
            }
            "textDocument/prepareRename" => self
                .word_at(params)
                .map_or(Value::Null, |(_, _, r)| r.to_json()),
            "textDocument/rename" => {
                let Some((_, word, _)) = self.word_at(params) else {
                    return Value::Null;
                };
                let new_name = params.get("newName").and_then(Value::as_str).unwrap_or("");
                let mut changes: HashMap<String, Vec<Value>> = HashMap::new();
                for (file, range) in self.occurrences(&word) {
                    let key = uri::from_path(&file).unwrap_or_default();
                    changes
                        .entry(key)
                        .or_default()
                        .push(json!({ "range": range.to_json(), "newText": new_name }));
                }
                json!({ "changes": changes })
            }
            "textDocument/codeAction" => {
                let actions: Vec<Value> = params
                    .pointer("/context/diagnostics")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter(|d| d.get("source").and_then(Value::as_str) == Some("mock"))
                    .map(|d| {
                        let u = params.pointer("/textDocument/uri").cloned().unwrap_or(Value::Null);
                        json!({ "title": "Remove ERROR", "kind": "quickfix", "isPreferred": true,
                            "edit": { "documentChanges": [ { "textDocument": { "uri": u, "version": null },
                                "edits": [ { "range": d["range"], "newText": "" } ] } ] } })
                    })
                    .collect();
                Value::Array(actions)
            }
            "workspace/willRenameFiles" => {
                let mut changes: HashMap<String, Vec<Value>> = HashMap::new();
                for item in params
                    .get("files")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    let stem = |key: &str| {
                        item.get(key)
                            .and_then(Value::as_str)
                            .and_then(uri::to_path)
                            .and_then(|p| p.file_stem().map(|s| s.to_string_lossy().into_owned()))
                    };
                    let (Some(old), Some(new)) = (stem("oldUri"), stem("newUri")) else {
                        continue;
                    };
                    let needle = format!("import {old}");
                    for file in self.files() {
                        let text = self.text(&file).unwrap_or_default();
                        let index = LineIndex::new(&text);
                        for (offset, _) in text.match_indices(&needle) {
                            let start = index.position(offset + 7, piarc_lsp::Encoding::Utf16);
                            let end =
                                index.position(offset + needle.len(), piarc_lsp::Encoding::Utf16);
                            changes.entry(uri::from_path(&file).unwrap_or_default()).or_default()
                                .push(json!({ "range": Range { start, end }.to_json(), "newText": new }));
                        }
                    }
                }
                json!({ "changes": changes })
            }
            _ => Value::Null,
        }
    }
}

fn is_ident(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

#[expect(
    clippy::too_many_lines,
    reason = "one message loop for the three roles"
)]
async fn serve(
    root: PathBuf,
    role: Role,
    read: tokio::io::ReadHalf<tokio::io::DuplexStream>,
    mut write: tokio::io::WriteHalf<tokio::io::DuplexStream>,
    exit: oneshot::Sender<i32>,
    mut kill: oneshot::Receiver<()>,
) {
    let server = Arc::new(Server {
        root,
        open: Mutex::default(),
    });
    let mut reader = BufReader::new(read);
    // The Vue role: the open documents waiting for their `tsserver/response`, by request id.
    let mut asked: HashMap<i64, Value> = HashMap::new();
    let mut next_ask: i64 = 0;
    let code = loop {
        let message = tokio::select! {
            _ = &mut kill => break 137,
            m = rpc::read_message(&mut reader) => m,
        };
        let Ok(Some(message)) = message else { break 0 };
        let Ok(incoming) = rpc::classify(message) else {
            continue;
        };
        let mut out = Vec::new();
        match incoming {
            Incoming::Request { id, method, params } => {
                let result = if role == Role::Companion
                    && method == "workspace/executeCommand"
                    && params.get("command").and_then(Value::as_str)
                        == Some("typescript.tsserverRequest")
                {
                    let config = server.root.join("tsconfig.json").display().to_string();
                    json!({ "success": true, "body": { "configFileName": config, "command": params.pointer("/arguments/0") } })
                } else {
                    server.answer(&method, &params)
                };
                out.push(rpc::reply(id, result));
            }
            Incoming::Notification { method, params } => match method.as_str() {
                "exit" => break 0,
                "textDocument/didOpen" | "textDocument/didChange" => {
                    let doc = params.get("textDocument").cloned().unwrap_or(Value::Null);
                    let Some(path) = doc
                        .get("uri")
                        .and_then(Value::as_str)
                        .and_then(uri::to_path)
                    else {
                        continue;
                    };
                    let text = doc
                        .get("text")
                        .and_then(Value::as_str)
                        .or_else(|| {
                            params
                                .pointer("/contentChanges/0/text")
                                .and_then(Value::as_str)
                        })
                        .unwrap_or("")
                        .to_owned();
                    if text.contains("CRASH") {
                        break 3;
                    }
                    let diagnostics = Server::diagnostics(&text);
                    if let Ok(mut open) = server.open.lock() {
                        open.insert(uri::key(&path), (path.clone(), text));
                    }
                    if role == Role::Vue {
                        // Ask the companion first; the answer becomes the diagnostic.
                        next_ask += 1;
                        asked.insert(next_ask, doc.clone());
                        out.push(rpc::notification(
                            "tsserver/request",
                            json!([[next_ask, "_vue:projectInfo", { "file": path.display().to_string() }]]),
                        ));
                    } else {
                        out.push(rpc::notification(
                            "textDocument/publishDiagnostics",
                            json!({ "uri": doc["uri"], "version": doc["version"], "diagnostics": diagnostics }),
                        ));
                    }
                }
                "tsserver/response" => {
                    let id = params.pointer("/0/0").and_then(Value::as_i64).unwrap_or(-1);
                    let Some(doc) = asked.remove(&id) else {
                        continue;
                    };
                    let project = params
                        .pointer("/0/1/configFileName")
                        .and_then(Value::as_str)
                        .unwrap_or("none")
                        .to_owned();
                    let range = Range::default().to_json();
                    out.push(rpc::notification(
                        "textDocument/publishDiagnostics",
                        json!({ "uri": doc["uri"], "version": doc["version"], "diagnostics": [
                            { "range": range, "severity": 3, "source": "vue", "message": format!("project: {project}") }
                        ] }),
                    ));
                }
                "textDocument/didClose" => {
                    if let Some(path) = params
                        .pointer("/textDocument/uri")
                        .and_then(Value::as_str)
                        .and_then(uri::to_path)
                        && let Ok(mut open) = server.open.lock()
                    {
                        open.remove(&uri::key(&path));
                    }
                }
                _ => {}
            },
            Incoming::Response { .. } => {}
        }
        for message in out {
            if write.write_all(&rpc::encode(&message)).await.is_err() {
                break;
            }
        }
        let _ = write.flush().await;
    };
    let _ = exit.send(code);
}
