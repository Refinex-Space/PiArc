//! What the client learns from the server's notifications: diagnostics, progress, health and
//! log lines. Updated on the reader task, read by requests; every change bumps a counter that
//! waiters watch.

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::time::Instant;

use serde_json::Value;

use crate::uri;

/// Lines of stderr and log messages kept for error reports.
const LOG_LINES: usize = 40;
/// Characters kept of one log line.
const LOG_LINE_CHARS: usize = 400;

/// The diagnostics a server last published for one document.
#[derive(Debug, Clone)]
pub struct Published {
    /// The document version they were computed for, when the server said.
    pub version: Option<i64>,
    /// The diagnostics, as the server sent them.
    pub items: Vec<Value>,
    /// The client's publish counter when they arrived.
    pub seq: u64,
    /// When they arrived.
    pub at: Instant,
}

/// One open document.
#[derive(Debug, Clone)]
pub struct OpenDocument {
    /// The path the document was opened under.
    pub path: PathBuf,
    /// The last version sent.
    pub version: i32,
    /// A hash of the text last sent.
    pub hash: u64,
    /// The `languageId` it was opened with.
    pub language_id: String,
    /// When it was last synced or queried.
    pub used: Instant,
    /// The publish counter when its text last changed: diagnostics published after it are
    /// fresh for this text.
    pub changed_seq: u64,
}

/// The notification that tells a server finished loading its project.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Ready {
    /// Only work-done progress (and a quiet period after start or open).
    #[default]
    Progress,
    /// rust-analyzer's `experimental/serverStatus` with `quiescent: true`.
    ServerStatus,
    /// jdtls' `language/status` with `ServiceReady`.
    LanguageStatus,
}

/// The server's state as the client sees it.
#[derive(Debug, Default)]
pub struct State {
    /// How readiness is signalled.
    pub ready: Ready,
    /// When something last happened that may start work: start, open, progress.
    pub activity: Option<Instant>,
    /// Diagnostics by document key ([`uri::key`]).
    pub diagnostics: HashMap<String, Published>,
    /// Publishes so far (also counts pulls answered).
    pub publish_seq: u64,
    /// Work-done progress in flight: token → title and latest message.
    pub progress: HashMap<String, String>,
    /// When progress last changed (begin, report or end).
    pub progress_changed: Option<Instant>,
    /// rust-analyzer's `experimental/serverStatus`: quiescent and its message.
    pub quiescent: Option<bool>,
    /// A health problem the server reported (rust-analyzer, jdtls).
    pub health: Option<String>,
    /// jdtls' `language/status`: whether it said `ServiceReady`.
    pub service_ready: Option<bool>,
    /// Dynamic registrations: id → method and options.
    pub registrations: HashMap<String, (String, Value)>,
    /// Open documents by key.
    pub documents: HashMap<String, OpenDocument>,
    /// Recent stderr lines and warnings or errors from `window/logMessage`.
    pub log: VecDeque<String>,
    /// Set once the process exited: its code.
    pub exited: Option<Option<i32>>,
}

impl State {
    /// Records a log line, keeping the most recent [`LOG_LINES`].
    pub fn log_line(&mut self, line: &str) {
        let line = line.trim_end();
        if line.is_empty() {
            return;
        }
        let truncated = line.chars().nth(LOG_LINE_CHARS).is_some();
        let mut line: String = line.chars().take(LOG_LINE_CHARS).collect();
        if truncated {
            line.push('…');
        }
        if self.log.len() == LOG_LINES {
            self.log.pop_front();
        }
        self.log.push_back(line);
    }

    /// The recent log, oldest first.
    #[must_use]
    pub fn log_tail(&self, lines: usize) -> String {
        let skip = self.log.len().saturating_sub(lines);
        self.log
            .iter()
            .skip(skip)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// Applies a notification the client handles itself; `false` for others.
    pub fn notification(&mut self, method: &str, params: &Value) -> bool {
        match method {
            "textDocument/publishDiagnostics" => self.publish(params),
            "$/progress" => self.progress(params),
            "window/logMessage" | "window/showMessage" => {
                // 1 error, 2 warning; info and log lines only go to tracing.
                if params
                    .get("type")
                    .and_then(Value::as_u64)
                    .is_some_and(|t| t <= 2)
                    && let Some(message) = params.get("message").and_then(Value::as_str)
                {
                    self.log_line(message);
                }
            }
            "experimental/serverStatus" => {
                self.quiescent = params.get("quiescent").and_then(Value::as_bool);
                self.health = match params.get("health").and_then(Value::as_str) {
                    Some("error" | "warning") => params
                        .get("message")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    _ => None,
                };
                self.progress_changed = Some(Instant::now());
            }
            "language/status" => {
                match params.get("type").and_then(Value::as_str) {
                    Some("ServiceReady") => self.service_ready = Some(true),
                    Some("Error") => {
                        self.health = params
                            .get("message")
                            .and_then(Value::as_str)
                            .map(str::to_owned);
                    }
                    _ => {
                        self.service_ready.get_or_insert(false);
                    }
                }
                self.progress_changed = Some(Instant::now());
            }
            "telemetry/event" | "$/logTrace" | "textDocument/clangd.fileStatus" => {}
            _ => return false,
        }
        true
    }

    fn publish(&mut self, params: &Value) {
        let Some(path) = params
            .get("uri")
            .and_then(Value::as_str)
            .and_then(uri::to_path)
        else {
            return;
        };
        self.publish_seq += 1;
        let items = params
            .get("diagnostics")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        self.diagnostics.insert(
            uri::key(&path),
            Published {
                version: params.get("version").and_then(Value::as_i64),
                items,
                seq: self.publish_seq,
                at: Instant::now(),
            },
        );
    }

    fn progress(&mut self, params: &Value) {
        let token = match params.get("token") {
            Some(Value::String(s)) => s.clone(),
            Some(other) => other.to_string(),
            None => return,
        };
        let value = params.get("value").unwrap_or(&Value::Null);
        let text = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_owned);
        match value.get("kind").and_then(Value::as_str) {
            Some("begin") => {
                let title = text("title").unwrap_or_default();
                let message = text("message")
                    .map(|m| format!("{title}: {m}"))
                    .unwrap_or(title);
                self.progress.insert(token, message);
            }
            Some("report") => {
                if let Some(entry) = self.progress.get_mut(&token)
                    && let Some(message) = text("message")
                {
                    let title = entry.split(": ").next().unwrap_or("").to_owned();
                    *entry = if title.is_empty() {
                        message
                    } else {
                        format!("{title}: {message}")
                    };
                }
            }
            Some("end") => {
                self.progress.remove(&token);
            }
            _ => return,
        }
        self.progress_changed = Some(Instant::now());
        self.activity = self.progress_changed;
    }

    /// What the server is busy with, if anything: progress in flight, a non-quiescent
    /// rust-analyzer, a jdtls that has not said it is ready.
    #[must_use]
    pub fn busy(&self) -> Option<String> {
        if let Some(message) = self.progress.values().next() {
            return Some(if message.is_empty() {
                "working".into()
            } else {
                message.clone()
            });
        }
        match self.ready {
            Ready::ServerStatus if self.quiescent != Some(true) => {
                return Some("loading the workspace".into());
            }
            Ready::LanguageStatus if self.service_ready != Some(true) => {
                return Some("importing the project".into());
            }
            _ => {}
        }
        if self.quiescent == Some(false) {
            return Some("loading the workspace".into());
        }
        None
    }

    /// Whether a dynamic registration covers `method`.
    #[must_use]
    pub fn registered(&self, method: &str) -> bool {
        self.registrations.values().any(|(m, _)| m == method)
    }
}

/// A stable, fast hash of a document's text (FNV-1a 64).
#[must_use]
pub fn text_hash(text: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn progress_tokens_make_the_server_busy_until_they_end() {
        let mut state = State::default();
        assert!(state.busy().is_none());
        state.notification(
            "$/progress",
            &json!({"token": 1, "value": {"kind": "begin", "title": "Indexing"}}),
        );
        state.notification(
            "$/progress",
            &json!({"token": 1, "value": {"kind": "report", "message": "3/10"}}),
        );
        assert_eq!(state.busy().as_deref(), Some("Indexing: 3/10"));
        state.notification("$/progress", &json!({"token": 1, "value": {"kind": "end"}}));
        assert!(state.busy().is_none());
        state.notification(
            "experimental/serverStatus",
            &json!({"health": "ok", "quiescent": false}),
        );
        assert!(state.busy().is_some());
        state.notification(
            "experimental/serverStatus",
            &json!({"health": "ok", "quiescent": true}),
        );
        assert!(state.busy().is_none());
        let mut java = State {
            ready: Ready::LanguageStatus,
            ..State::default()
        };
        assert_eq!(java.busy().as_deref(), Some("importing the project"));
        java.notification(
            "language/status",
            &json!({"type": "Starting", "message": "Init"}),
        );
        assert!(java.busy().is_some());
        java.notification("language/status", &json!({"type": "ServiceReady"}));
        assert!(java.busy().is_none());
        let rust = State {
            ready: Ready::ServerStatus,
            ..State::default()
        };
        assert_eq!(rust.busy().as_deref(), Some("loading the workspace"));
    }

    #[test]
    fn publishes_are_keyed_by_file_and_counted() {
        let mut state = State::default();
        let file = if cfg!(windows) {
            "file:///C:/w/a.rs"
        } else {
            "file:///w/a.rs"
        };
        state.notification(
            "textDocument/publishDiagnostics",
            &json!({"uri": file, "version": 2, "diagnostics": [{"message": "x"}]}),
        );
        let path = uri::to_path(file).unwrap_or_default();
        let entry = state.diagnostics.get(&uri::key(&path));
        assert_eq!(
            entry.map(|e| (e.version, e.items.len(), e.seq)),
            Some((Some(2), 1, 1))
        );
        assert!(!state.notification("tsserver/request", &json!([1, "x", {}])));
    }

    #[test]
    fn the_log_keeps_recent_warnings() {
        let mut state = State::default();
        for i in 0..50 {
            state.log_line(&format!("line {i}"));
        }
        state.notification("window/logMessage", &json!({"type": 4, "message": "info"}));
        assert_eq!(state.log.len(), LOG_LINES);
        assert!(state.log_tail(1).ends_with("line 49"));
    }
}
