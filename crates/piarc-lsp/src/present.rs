//! Turning server answers into compact text for the model: workspace-relative `path:line:col`
//! with the source line, grouped by file, sorted, capped. Positions are converted from the
//! server's encoding to 1-based lines and character columns using the file text, when Core
//! can read it; a file it may not read is listed without its line.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;

use crate::position::{Encoding, LineIndex, Position, Range};
use crate::uri;

/// Locations listed with their source line at most.
pub const MAX_LOCATIONS: usize = 200;
/// Symbols listed at most.
pub const MAX_SYMBOLS: usize = 400;
/// Characters of hover text at most.
pub const MAX_HOVER_CHARS: usize = 8_000;
/// Diagnostics listed per file at most.
pub const MAX_DIAGNOSTICS: usize = 100;
/// Characters of one source line shown at most.
const MAX_LINE_CHARS: usize = 200;

/// A location in a file, in the server's positions.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Location {
    /// The file.
    pub path: PathBuf,
    /// The range.
    pub range: Range,
}

/// Reads `Location`, `Location[]`, `LocationLink[]` (their selection range) or `null`.
#[must_use]
pub fn locations(value: &Value) -> Vec<Location> {
    let one = |v: &Value| -> Option<Location> {
        let (u, range) = if let Some(target) = v.get("targetUri") {
            (
                target.as_str()?,
                v.get("targetSelectionRange")
                    .or_else(|| v.get("targetRange"))?,
            )
        } else {
            (v.get("uri")?.as_str()?, v.get("range")?)
        };
        Some(Location {
            path: uri::to_path(u)?,
            range: Range::from_json(range)?,
        })
    };
    match value {
        Value::Array(items) => items.iter().filter_map(one).collect(),
        Value::Null => Vec::new(),
        other => one(other).into_iter().collect(),
    }
}

/// What rendering needs from Core.
pub struct Context<'a> {
    /// The file as the model should see it (workspace-relative where possible).
    pub label: &'a dyn Fn(&Path) -> String,
    /// The file's text, when the session may read it.
    pub text: &'a dyn Fn(&Path) -> Option<Arc<str>>,
    /// The server's position encoding.
    pub encoding: Encoding,
}

impl Context<'_> {
    /// The 1-based line and column of a position, and the trimmed source line.
    fn place(&self, path: &Path, position: Position) -> (u32, u32, Option<String>) {
        match (self.text)(path) {
            Some(text) => {
                let index = LineIndex::new(&text);
                match index.offset(position, self.encoding) {
                    Some(offset) => {
                        let (line, column) = index.user_position(offset);
                        let source = index.line((line - 1) as usize).map(clip);
                        (line, column, source)
                    }
                    None => (position.line + 1, position.character + 1, None),
                }
            }
            None => (position.line + 1, position.character + 1, None),
        }
    }
}

fn clip(line: &str) -> String {
    let trimmed = line.trim();
    let mut out: String = trimmed.chars().take(MAX_LINE_CHARS).collect();
    if trimmed.chars().nth(MAX_LINE_CHARS).is_some() {
        out.push('…');
    }
    out.replace('\t', " ")
}

/// Lists locations grouped by file: a heading per file, then `line:col  source`.
#[must_use]
pub fn location_list(locs: &[Location], ctx: &Context<'_>) -> String {
    let mut by_file: BTreeMap<String, Vec<(u32, u32, Option<String>)>> = BTreeMap::new();
    for loc in locs {
        let (line, column, source) = ctx.place(&loc.path, loc.range.start);
        by_file
            .entry((ctx.label)(&loc.path))
            .or_default()
            .push((line, column, source));
    }
    let mut out = String::new();
    let mut shown = 0;
    for (file, mut entries) in by_file {
        entries.sort_by_key(|e| (e.0, e.1));
        entries.dedup_by_key(|e| (e.0, e.1));
        if shown >= MAX_LOCATIONS {
            let _ = writeln!(out, "{file} ({} more)", entries.len());
            continue;
        }
        let _ = writeln!(out, "{file}");
        for (line, column, source) in entries {
            if shown >= MAX_LOCATIONS {
                break;
            }
            shown += 1;
            match source {
                Some(s) if !s.is_empty() => {
                    let _ = writeln!(out, "  {line}:{column}  {s}");
                }
                _ => {
                    let _ = writeln!(out, "  {line}:{column}");
                }
            }
        }
    }
    if locs.len() > MAX_LOCATIONS {
        let _ = writeln!(
            out,
            "… {} locations in all; narrow the query to see the rest.",
            locs.len()
        );
    }
    out
}

/// The number of distinct files among locations.
#[must_use]
pub fn file_count(locs: &[Location]) -> usize {
    let mut keys: Vec<String> = locs.iter().map(|l| uri::key(&l.path)).collect();
    keys.sort();
    keys.dedup();
    keys.len()
}

const SYMBOL_KINDS: [&str; 26] = [
    "file",
    "module",
    "namespace",
    "package",
    "class",
    "method",
    "property",
    "field",
    "constructor",
    "enum",
    "interface",
    "function",
    "variable",
    "constant",
    "string",
    "number",
    "boolean",
    "array",
    "object",
    "key",
    "null",
    "enum member",
    "struct",
    "event",
    "operator",
    "type parameter",
];

/// The name of a `SymbolKind`.
#[must_use]
pub fn symbol_kind(kind: u64) -> &'static str {
    usize::try_from(kind)
        .ok()
        .and_then(|k| k.checked_sub(1))
        .and_then(|k| SYMBOL_KINDS.get(k))
        .copied()
        .unwrap_or("symbol")
}

/// A document's outline: `DocumentSymbol` trees indented by depth, or flat
/// `SymbolInformation` lists, each with its kind and line range.
#[must_use]
pub fn outline(value: &Value, path: &Path, ctx: &Context<'_>) -> String {
    let mut out = String::new();
    let mut count = 0;
    if let Some(items) = value.as_array() {
        for item in items {
            outline_item(item, 0, path, ctx, &mut out, &mut count);
        }
    }
    if count > MAX_SYMBOLS {
        let _ = writeln!(out, "… {count} symbols in all.");
    }
    out
}

fn outline_item(
    item: &Value,
    depth: usize,
    path: &Path,
    ctx: &Context<'_>,
    out: &mut String,
    count: &mut usize,
) {
    *count += 1;
    if *count <= MAX_SYMBOLS {
        let name = item.get("name").and_then(Value::as_str).unwrap_or("?");
        let kind = symbol_kind(item.get("kind").and_then(Value::as_u64).unwrap_or(0));
        let range = item
            .get("range")
            .or_else(|| item.pointer("/location/range"))
            .and_then(Range::from_json)
            .unwrap_or_default();
        let (start, _, _) = ctx.place(path, range.start);
        let (end, _, _) = ctx.place(path, range.end);
        let detail = item
            .get("detail")
            .and_then(Value::as_str)
            .map(|d| format!(" {}", clip(d)))
            .unwrap_or_default();
        let lines = if end > start {
            format!("{start}-{end}")
        } else {
            start.to_string()
        };
        let _ = writeln!(
            out,
            "{}{kind} {name}{detail}  [{lines}]",
            "  ".repeat(depth)
        );
    }
    if let Some(children) = item.get("children").and_then(Value::as_array) {
        for child in children {
            outline_item(child, depth + 1, path, ctx, out, count);
        }
    }
}

/// Workspace symbols: `kind name  path:line:col` (with the container when given).
#[must_use]
pub fn workspace_symbols(value: &Value, ctx: &Context<'_>) -> (String, usize) {
    let items = value.as_array().cloned().unwrap_or_default();
    let mut rows = Vec::new();
    for item in &items {
        let name = item.get("name").and_then(Value::as_str).unwrap_or("?");
        let kind = symbol_kind(item.get("kind").and_then(Value::as_u64).unwrap_or(0));
        let container = item
            .get("containerName")
            .and_then(Value::as_str)
            .filter(|c| !c.is_empty())
            .map(|c| format!(" (in {c})"))
            .unwrap_or_default();
        let place = locations(item.get("location").unwrap_or(&Value::Null))
            .first()
            .map(|loc| {
                let (line, column, _) = ctx.place(&loc.path, loc.range.start);
                format!("{}:{line}:{column}", (ctx.label)(&loc.path))
            })
            .unwrap_or_default();
        rows.push(format!("{kind} {name}{container}  {place}"));
    }
    rows.sort();
    rows.dedup();
    let total = rows.len();
    let mut out: String = rows
        .iter()
        .take(MAX_SYMBOLS)
        .map(|r| format!("{r}\n"))
        .collect();
    if total > MAX_SYMBOLS {
        let _ = writeln!(out, "… {total} symbols in all; refine the query.");
    }
    (out, total)
}

/// Hover contents as plain text: `MarkupContent`, `MarkedString` or arrays of them.
#[must_use]
pub fn hover(value: &Value) -> String {
    fn part(v: &Value) -> String {
        match v {
            Value::String(s) => s.clone(),
            Value::Object(o) => match (o.get("language").and_then(Value::as_str), o.get("value")) {
                (Some(lang), Some(Value::String(code))) => format!("```{lang}\n{code}\n```"),
                (_, Some(Value::String(text))) => text.clone(),
                _ => String::new(),
            },
            Value::Array(items) => items
                .iter()
                .map(part)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n\n"),
            _ => String::new(),
        }
    }
    let text = part(value.get("contents").unwrap_or(&Value::Null));
    let text = text.trim();
    let mut out: String = text.chars().take(MAX_HOVER_CHARS).collect();
    if text.chars().nth(MAX_HOVER_CHARS).is_some() {
        out.push_str("\n…");
    }
    out
}

/// A diagnostic's severity name (`error`, `warning`, `info`, `hint`).
#[must_use]
pub fn severity(diagnostic: &Value) -> &'static str {
    match diagnostic.get("severity").and_then(Value::as_u64) {
        Some(2) => "warning",
        Some(3) => "info",
        Some(4) => "hint",
        _ => "error",
    }
}

/// Diagnostics of one file, errors first: `line:col severity [source code] message`.
#[must_use]
pub fn diagnostics(items: &[Value], path: &Path, ctx: &Context<'_>) -> String {
    let mut rows: Vec<(u64, u32, u32, String)> = items
        .iter()
        .map(|d| {
            let range = d
                .get("range")
                .and_then(Range::from_json)
                .unwrap_or_default();
            let (line, column, _) = ctx.place(path, range.start);
            let source = d.get("source").and_then(Value::as_str).unwrap_or("");
            let code = match d.get("code") {
                Some(Value::String(s)) => format!(" {s}"),
                Some(Value::Number(n)) => format!(" {n}"),
                _ => String::new(),
            };
            let tag = if source.is_empty() && code.is_empty() {
                String::new()
            } else {
                format!(" [{}{}]", source, code).replace("[ ", "[")
            };
            let message = d
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("")
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            let rank = d.get("severity").and_then(Value::as_u64).unwrap_or(1);
            (
                rank,
                line,
                column,
                format!("{line}:{column} {}{tag} {message}", severity(d)),
            )
        })
        .collect();
    rows.sort_by_key(|r| (r.0, r.1, r.2));
    rows.dedup_by(|a, b| a.3 == b.3);
    let total = rows.len();
    let mut out: String = rows
        .iter()
        .take(MAX_DIAGNOSTICS)
        .map(|r| format!("{}\n", r.3))
        .collect();
    if total > MAX_DIAGNOSTICS {
        let _ = writeln!(out, "… {total} diagnostics in all.");
    }
    out
}

/// Counts of diagnostics by severity: (errors, warnings, others).
#[must_use]
pub fn counts(items: &[Value]) -> (usize, usize, usize) {
    items
        .iter()
        .fold((0, 0, 0), |(e, w, o), d| match severity(d) {
            "error" => (e + 1, w, o),
            "warning" => (e, w + 1, o),
            _ => (e, w, o + 1),
        })
}

/// Call hierarchy items (`incomingCalls` uses `from`, `outgoingCalls` uses `to`).
#[must_use]
pub fn calls(value: &Value, member: &str, ctx: &Context<'_>) -> (String, usize) {
    let items = value.as_array().cloned().unwrap_or_default();
    let mut out = String::new();
    for call in items.iter().take(MAX_LOCATIONS) {
        let Some(item) = call.get(member) else {
            continue;
        };
        let name = item.get("name").and_then(Value::as_str).unwrap_or("?");
        let kind = symbol_kind(item.get("kind").and_then(Value::as_u64).unwrap_or(0));
        let place = item
            .get("uri")
            .and_then(Value::as_str)
            .and_then(uri::to_path)
            .zip(item.get("selectionRange").and_then(Range::from_json))
            .map(|(path, range)| {
                let (line, column, _) = ctx.place(&path, range.start);
                format!("{}:{line}:{column}", (ctx.label)(&path))
            })
            .unwrap_or_default();
        let _ = writeln!(out, "{kind} {name}  {place}");
    }
    if items.len() > MAX_LOCATIONS {
        let _ = writeln!(out, "… {} calls in all.", items.len());
    }
    (out, items.len())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn file(name: &str) -> String {
        if cfg!(windows) {
            format!("file:///C:/w/{name}")
        } else {
            format!("file:///w/{name}")
        }
    }

    fn ctx<'a>(
        label: &'a dyn Fn(&Path) -> String,
        text: &'a dyn Fn(&Path) -> Option<Arc<str>>,
    ) -> Context<'a> {
        Context {
            label,
            text,
            encoding: Encoding::Utf16,
        }
    }

    #[test]
    fn locations_are_grouped_with_their_source_lines() {
        let value = json!([
            { "uri": file("b.ts"), "range": { "start": {"line":1,"character":4}, "end": {"line":1,"character":7} } },
            { "targetUri": file("a.ts"), "targetRange": {}, "targetSelectionRange": { "start": {"line":0,"character":9}, "end": {"line":0,"character":12} } },
            { "uri": file("b.ts"), "range": { "start": {"line":0,"character":0}, "end": {"line":0,"character":1} } }
        ]);
        let locs = locations(&value);
        assert_eq!(locs.len(), 3);
        assert_eq!(file_count(&locs), 2);
        let label = |p: &Path| {
            p.file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default()
        };
        let text = |p: &Path| -> Option<Arc<str>> {
            match p.file_name()?.to_str()? {
                "a.ts" => Some(Arc::from("function foo() {}\n")),
                _ => None,
            }
        };
        let out = location_list(&locs, &ctx(&label, &text));
        assert_eq!(out, "a.ts\n  1:10  function foo() {}\nb.ts\n  1:1\n  2:5\n");
    }

    #[test]
    fn outlines_hover_and_diagnostics_read_cleanly() {
        let symbols = json!([{ "name": "App", "kind": 5, "range": { "start": {"line":0,"character":0}, "end": {"line":4,"character":1} },
            "children": [ { "name": "run", "kind": 6, "detail": "fn(&self)", "range": { "start": {"line":1,"character":2}, "end": {"line":3,"character":3} } } ] }]);
        let label = |_: &Path| "x.rs".to_owned();
        let none = |_: &Path| -> Option<Arc<str>> { None };
        let c = ctx(&label, &none);
        assert_eq!(
            outline(&symbols, Path::new("x.rs"), &c),
            "class App  [1-5]\n  method run fn(&self)  [2-4]\n"
        );
        let h =
            json!({ "contents": { "kind": "markdown", "value": "```rust\nfn run(&self)\n```" } });
        assert_eq!(hover(&h), "```rust\nfn run(&self)\n```");
        let old =
            json!({ "contents": [ { "language": "ts", "value": "const a: number" }, "docs" ] });
        assert_eq!(hover(&old), "```ts\nconst a: number\n```\n\ndocs");
        let diags = vec![
            json!({ "range": { "start": {"line":2,"character":0}, "end": {"line":2,"character":1} }, "severity": 2, "message": "unused", "source": "ts", "code": 6133 }),
            json!({ "range": { "start": {"line":5,"character":3}, "end": {"line":5,"character":4} }, "severity": 1, "message": "mismatched\n  types" }),
        ];
        assert_eq!(
            diagnostics(&diags, Path::new("x.rs"), &c),
            "6:4 error mismatched types\n3:1 warning [ts 6133] unused\n"
        );
        assert_eq!(counts(&diags), (1, 1, 0));
    }
}
