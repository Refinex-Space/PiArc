//! The edit engine for the edit benchmark (`scripts/harness-eval/edit-bench.mjs`, ADR-0146): one JSON
//! request per stdin line, one JSON answer per stdout line. It applies line-anchor and patch
//! inputs to real files the way Core's `fs/edit` does (own-edit history per file, excerpts of the
//! changed lines for line anchors, the current lines on a rejection), without Core's approval,
//! freshness and encoding layers: the benchmark's files are UTF-8 and the harness checks
//! freshness itself.
//!
//! Requests:
//! - `{"cmd":"apply","path":…,"input":{…}}` applies and writes; answers `applied`, `message`,
//!   `rejection`, `warnings`, `excerpt` (lines `{line, tag, text}`).
//! - `{"cmd":"probe","path":…,"input":{…}}` checks the input against the current text without
//!   history and writes nothing; answers `fits` and the `excerpt` around the edit (what Core
//!   shows for a file changed outside the session).
//! - `{"cmd":"forget","path":…}` drops the file's history (after a Read).

use std::collections::HashMap;
use std::io::{BufRead, Write as _};

use piarc_edit::{Format, History, Window, excerpt, format_of};
use serde_json::{Map, Value, json};
use sha2::{Digest as _, Sha256};

const MAX_EXCERPT_LINES: usize = 40;

fn main() {
    let mut histories: HashMap<String, History> = HashMap::new();
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let answer = match serde_json::from_str::<Value>(&line) {
            Ok(request) => handle(&request, &mut histories),
            Err(error) => json!({ "error": format!("bad request: {error}") }),
        };
        if writeln!(stdout, "{answer}")
            .and_then(|()| stdout.flush())
            .is_err()
        {
            break;
        }
    }
}

fn handle(request: &Value, histories: &mut HashMap<String, History>) -> Value {
    let path = request["path"].as_str().unwrap_or_default().to_owned();
    let empty = Map::new();
    let input = request["input"].as_object().unwrap_or(&empty);
    match request["cmd"].as_str() {
        Some("forget") => {
            histories.remove(&path);
            json!({ "ok": true })
        }
        Some("apply") => apply(&path, input, histories),
        Some("probe") => probe(&path, input),
        _ => json!({ "error": "unknown cmd" }),
    }
}

fn read(path: &str) -> Result<(String, bool, [u8; 32]), Value> {
    let bytes = std::fs::read(path).map_err(|e| json!({ "error": e.to_string() }))?;
    let digest: [u8; 32] = Sha256::digest(&bytes).into();
    let text = String::from_utf8_lossy(&bytes).into_owned();
    match text.strip_prefix('\u{feff}') {
        Some(rest) => Ok((rest.to_owned(), true, digest)),
        None => Ok((text, false, digest)),
    }
}

fn lines(text: &str, windows: &[Window]) -> Value {
    Value::Array(
        excerpt(text, windows, MAX_EXCERPT_LINES)
            .into_iter()
            .map(|l| json!({ "line": l.line, "tag": l.tag, "text": l.text, "cut": l.cut }))
            .collect(),
    )
}

fn apply(
    path: &str,
    input: &Map<String, Value>,
    histories: &mut HashMap<String, History>,
) -> Value {
    let (before, bom, digest) = match read(path) {
        Ok(read) => read,
        Err(error) => return error,
    };
    let history = histories.entry(path.to_owned()).or_default();
    match piarc_edit::apply(input, &before, history, &digest) {
        Ok(applied) => {
            let bytes = format!("{}{}", if bom { "\u{feff}" } else { "" }, applied.text);
            if let Err(error) = std::fs::write(path, bytes.as_bytes()) {
                return json!({ "error": error.to_string() });
            }
            let after: [u8; 32] = Sha256::digest(bytes.as_bytes()).into();
            history.transition(digest, &before, applied.map.clone(), after);
            let shown = if format_of(input) == Some(Format::Anchored) {
                let windows: Vec<Window> = applied
                    .changed
                    .iter()
                    .map(|w| Window::new(w.first.saturating_sub(1), w.last + 1))
                    .collect();
                lines(&applied.text, &windows)
            } else {
                Value::Array(Vec::new())
            };
            json!({
                "applied": true,
                "message": applied.summary,
                "warnings": applied.warnings,
                "excerpt": shown,
            })
        }
        Err(rejection) => json!({
            "applied": false,
            "rejection": rejection.reason.name(),
            "message": rejection.message,
            "excerpt": lines(&before, &rejection.windows),
        }),
    }
}

fn probe(path: &str, input: &Map<String, Value>) -> Value {
    let (text, _, digest) = match read(path) {
        Ok(read) => read,
        Err(error) => return error,
    };
    match piarc_edit::apply(input, &text, &History::default(), &digest) {
        Ok(applied) => {
            let windows: Vec<Window> = applied
                .map
                .hunks
                .iter()
                .map(|h| {
                    Window::new(
                        h.old_start.saturating_sub(2) + 1,
                        h.old_start + h.old_len.max(1) + 2,
                    )
                })
                .collect();
            json!({ "fits": true, "excerpt": lines(&text, &windows) })
        }
        Err(rejection) => json!({ "fits": false, "excerpt": lines(&text, &rejection.windows) }),
    }
}
