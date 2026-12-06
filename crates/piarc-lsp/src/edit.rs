//! Workspace edits: reading a server's `WorkspaceEdit` into an ordered list of changes and
//! applying text edits to a document's text.
//!
//! Nothing here touches files. Core plans a change from these pieces, shows it for approval and
//! writes it through its own file operations.

use std::path::PathBuf;

use serde_json::Value;

use crate::error::{Error, Result};
use crate::position::{Encoding, LineIndex, Range};
use crate::uri;

/// One text replacement in protocol positions.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextEdit {
    /// The replaced range.
    pub range: Range,
    /// The new text.
    pub new_text: String,
}

/// One change of a workspace edit, in the order the server gave.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Change {
    /// Text edits of one document.
    Edit {
        /// The document.
        path: PathBuf,
        /// The version the server computed the edits for, when it said.
        version: Option<i64>,
        /// The edits, in the server's order.
        edits: Vec<TextEdit>,
    },
    /// Create a file.
    Create {
        /// The new file.
        path: PathBuf,
        /// Replace an existing file.
        overwrite: bool,
        /// Do nothing when the file exists.
        ignore_if_exists: bool,
    },
    /// Rename (move) a file.
    Rename {
        /// The current path.
        from: PathBuf,
        /// The new path.
        to: PathBuf,
        /// Replace an existing target.
        overwrite: bool,
        /// Do nothing when the target exists.
        ignore_if_exists: bool,
    },
    /// Delete a file.
    Delete {
        /// The file.
        path: PathBuf,
        /// Delete a directory's contents too.
        recursive: bool,
        /// Do nothing when the file is gone.
        ignore_if_not_exists: bool,
    },
}

impl Change {
    /// The paths the change touches.
    #[must_use]
    pub fn paths(&self) -> Vec<&PathBuf> {
        match self {
            Self::Edit { path, .. } | Self::Create { path, .. } | Self::Delete { path, .. } => {
                vec![path]
            }
            Self::Rename { from, to, .. } => vec![from, to],
        }
    }
}

/// Reads a `WorkspaceEdit`. `documentChanges` wins over `changes` when both are present (the
/// protocol's rule). URIs that are not files are refused: PiArc only edits files.
///
/// # Errors
///
/// [`Error::Invalid`] for a malformed edit, a non-file URI or a snippet edit.
pub fn parse_workspace_edit(edit: &Value) -> Result<Vec<Change>> {
    if let Some(changes) = edit.get("documentChanges").and_then(Value::as_array) {
        return changes.iter().map(document_change).collect();
    }
    let mut out = Vec::new();
    if let Some(map) = edit.get("changes").and_then(Value::as_object) {
        for (u, edits) in map {
            out.push(Change::Edit {
                path: file_path(u)?,
                version: None,
                edits: text_edits(edits)?,
            });
        }
    }
    Ok(out)
}

fn document_change(change: &Value) -> Result<Change> {
    let options = change.get("options");
    let flag = |name: &str| {
        options
            .and_then(|o| o.get(name))
            .and_then(Value::as_bool)
            .unwrap_or(false)
    };
    match change.get("kind").and_then(Value::as_str) {
        Some("create") => Ok(Change::Create {
            path: file_path(str_field(change, "uri")?)?,
            overwrite: flag("overwrite"),
            ignore_if_exists: flag("ignoreIfExists"),
        }),
        Some("rename") => Ok(Change::Rename {
            from: file_path(str_field(change, "oldUri")?)?,
            to: file_path(str_field(change, "newUri")?)?,
            overwrite: flag("overwrite"),
            ignore_if_exists: flag("ignoreIfExists"),
        }),
        Some("delete") => Ok(Change::Delete {
            path: file_path(str_field(change, "uri")?)?,
            recursive: flag("recursive"),
            ignore_if_not_exists: flag("ignoreIfNotExists"),
        }),
        Some(other) => Err(Error::Invalid(format!(
            "unknown resource operation {other:?}"
        ))),
        None => {
            let document = change
                .get("textDocument")
                .ok_or_else(|| Error::Invalid("a document change without textDocument".into()))?;
            Ok(Change::Edit {
                path: file_path(str_field(document, "uri")?)?,
                version: document.get("version").and_then(Value::as_i64),
                edits: text_edits(change.get("edits").unwrap_or(&Value::Null))?,
            })
        }
    }
}

fn str_field<'a>(value: &'a Value, name: &str) -> Result<&'a str> {
    value
        .get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| Error::Invalid(format!("missing {name}")))
}

fn file_path(u: &str) -> Result<PathBuf> {
    uri::to_path(u).ok_or_else(|| Error::Invalid(format!("{u} is not a file")))
}

/// Reads an array of `TextEdit` (or `AnnotatedTextEdit`; snippet edits are refused).
///
/// # Errors
///
/// [`Error::Invalid`] for a malformed or snippet edit.
pub fn text_edits(value: &Value) -> Result<Vec<TextEdit>> {
    let items = value
        .as_array()
        .ok_or_else(|| Error::Invalid("edits must be an array".into()))?;
    items
        .iter()
        .map(|e| {
            if e.get("snippet").is_some()
                || e.get("insertTextFormat").and_then(Value::as_u64) == Some(2)
            {
                return Err(Error::Invalid(
                    "the server sent a snippet edit, which PiArc does not apply".into(),
                ));
            }
            let range = e
                .get("range")
                .and_then(Range::from_json)
                .ok_or_else(|| Error::Invalid("a text edit without a valid range".into()))?;
            let new_text = e
                .get("newText")
                .and_then(Value::as_str)
                .ok_or_else(|| Error::Invalid("a text edit without newText".into()))?;
            Ok(TextEdit {
                range,
                new_text: new_text.to_owned(),
            })
        })
        .collect()
}

/// Applies a document's edits to its text. Edits are sorted by position; edits at the same
/// position keep the server's order; overlapping edits are refused (the protocol forbids them).
///
/// # Errors
///
/// [`Error::Invalid`] for overlapping edits or a range outside the text.
pub fn apply(text: &str, edits: &[TextEdit], encoding: Encoding) -> Result<String> {
    let index = LineIndex::new(text);
    let mut spans = Vec::with_capacity(edits.len());
    for (order, edit) in edits.iter().enumerate() {
        let start = index.offset(edit.range.start, encoding);
        let end = index.offset(edit.range.end, encoding);
        let (Some(start), Some(end)) = (start, end) else {
            return Err(Error::Invalid(format!(
                "edit at line {} lies outside the document",
                edit.range.start.line + 1
            )));
        };
        if end < start {
            return Err(Error::Invalid(
                "an edit's range ends before it starts".into(),
            ));
        }
        spans.push((start, end, order, edit.new_text.as_str()));
    }
    spans.sort_by_key(|&(start, end, order, _)| (start, end, order));
    spans.dedup_by(|b, a| a.0 == b.0 && a.1 == b.1 && a.1 > a.0 && a.3 == b.3);
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    for (start, end, _, new_text) in spans {
        if start < at {
            return Err(Error::Invalid(format!(
                "the server sent overlapping edits near line {}",
                index.user_position(start).0
            )));
        }
        out.push_str(&text[at..start]);
        out.push_str(new_text);
        at = end;
    }
    out.push_str(&text[at..]);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::position::Position;

    fn edit(sl: u32, sc: u32, el: u32, ec: u32, text: &str) -> TextEdit {
        TextEdit {
            range: Range {
                start: Position {
                    line: sl,
                    character: sc,
                },
                end: Position {
                    line: el,
                    character: ec,
                },
            },
            new_text: text.into(),
        }
    }

    #[test]
    fn edits_apply_in_position_order_and_keep_same_position_order() {
        let text = "let foo = 1;\r\nfoo + foo\r\n";
        let edits = [
            edit(1, 6, 1, 9, "bar"),
            edit(0, 4, 0, 7, "bar"),
            edit(1, 0, 1, 3, "bar"),
            edit(0, 0, 0, 0, "// a\r\n"),
            edit(0, 0, 0, 0, "// b\r\n"),
        ];
        let out = apply(text, &edits, Encoding::Utf16).unwrap_or_default();
        assert_eq!(out, "// a\r\n// b\r\nlet bar = 1;\r\nbar + bar\r\n");
    }

    #[test]
    fn overlapping_and_out_of_range_edits_are_refused() {
        let text = "abcdef\n";
        assert!(
            apply(
                text,
                &[edit(0, 0, 0, 3, "x"), edit(0, 2, 0, 4, "y")],
                Encoding::Utf16
            )
            .is_err()
        );
        assert!(apply(text, &[edit(5, 0, 5, 1, "x")], Encoding::Utf16).is_err());
        // Identical duplicates (two servers proposing the same fix) collapse.
        let same = [edit(0, 0, 0, 1, "A"), edit(0, 0, 0, 1, "A")];
        assert_eq!(
            apply(text, &same, Encoding::Utf16).ok().as_deref(),
            Some("Abcdef\n")
        );
    }

    #[test]
    fn utf16_ranges_land_on_the_right_characters() {
        let text = "const 𝄞名 = 1;\n";
        // `𝄞` is two UTF-16 units: `名` spans characters 8..9.
        let out = apply(text, &[edit(0, 8, 0, 9, "x")], Encoding::Utf16).unwrap_or_default();
        assert_eq!(out, "const 𝄞x = 1;\n");
        let out8 = apply(text, &[edit(0, 10, 0, 13, "x")], Encoding::Utf8).unwrap_or_default();
        assert_eq!(out8, "const 𝄞x = 1;\n");
    }

    #[cfg(unix)]
    #[test]
    fn document_changes_win_and_keep_their_order() {
        let edit = json!({
            "changes": { "file:///ignored.rs": [] },
            "documentChanges": [
                { "kind": "create", "uri": "file:///w/new.rs", "options": { "ignoreIfExists": true } },
                { "textDocument": { "uri": "file:///w/a.rs", "version": 3 },
                  "edits": [ { "range": { "start": {"line":0,"character":0}, "end": {"line":0,"character":1} }, "newText": "b" } ] },
                { "kind": "rename", "oldUri": "file:///w/a.rs", "newUri": "file:///w/b.rs" },
                { "kind": "delete", "uri": "file:///w/old.rs", "options": { "recursive": true } }
            ]
        });
        let changes = parse_workspace_edit(&edit).unwrap_or_default();
        assert_eq!(changes.len(), 4);
        assert!(matches!(
            &changes[0],
            Change::Create {
                ignore_if_exists: true,
                ..
            }
        ));
        assert!(
            matches!(&changes[1], Change::Edit { version: Some(3), edits, .. } if edits.len() == 1)
        );
        assert!(
            matches!(&changes[2], Change::Rename { to, .. } if to == &PathBuf::from("/w/b.rs"))
        );
        assert!(matches!(
            &changes[3],
            Change::Delete {
                recursive: true,
                ..
            }
        ));
    }

    #[test]
    fn foreign_uris_and_snippets_are_refused() {
        let foreign = json!({ "changes": { "jdt://x/y.class": [] } });
        assert!(parse_workspace_edit(&foreign).is_err());
        let snippet = json!([{ "range": { "start": {"line":0,"character":0}, "end": {"line":0,"character":0} }, "newText": "$0", "insertTextFormat": 2 }]);
        assert!(text_edits(&snippet).is_err());
    }
}
