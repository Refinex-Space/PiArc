//! The `Edit` tool's formats and `fs/edit` (Agent Host → Core, capability `editEngine`,
//! ADR-0146).
//!
//! An `Edit` call takes one of three input formats ([`EditFormat`]); which one a session's
//! model gets is the Agent Host's choice (per-model setting, else its defaults). The
//! replacement format runs Pi's edit in the Agent Host and writes with `fs/write`. The
//! line-anchor and patch formats are applied by Core: the Agent Host sends `fs/edit` with the
//! path and the call's origin, and Core applies the approved call's input (never one sent with
//! the request) under the file's lock, with the same freshness check, encoding, atomic
//! replacement, checkpoint and diff as `fs/write`.
//!
//! An edit the engine cannot apply exactly (anchors that do not fit, a hunk that is missing or
//! ambiguous, no change) is a result with `applied: false`, not an error: the message says why
//! and the excerpt holds the file's current lines the model needs to try again. A file changed
//! outside the session since it last saw it is such a result too (`fileModified`): the excerpt
//! counts as a read of those lines, like a `Read` of that range.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::diff::FileDiff;
use crate::method::request;
use crate::session::SessionId;
use crate::tool_call::ToolOrigin;

/// The input format of an `Edit` call.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum EditFormat {
    /// `edits` of exact passages (`oldText`, `newText`), Pi's edit.
    Replace,
    /// `edits` of line anchors from `Read` (`op`, `start`, `end`, `text`).
    Anchored,
    /// `patch`: hunks of context, removed and added lines.
    Patch,
}

/// Parameters of `fs/edit`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FsEditParams {
    /// The session whose workspace and working directory apply.
    pub session_id: SessionId,
    /// The file to change, as the call names it.
    pub path: String,
    /// The `Edit` call this request serves; Core applies that call's approved input.
    pub origin: ToolOrigin,
    /// The turn the write belongs to: its checkpoint keeps the old content (T28, ADR-0044).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<crate::turn::TurnId>,
}

/// Why `fs/edit` left the file unchanged.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum EditRejection {
    /// The input does not follow the format.
    Invalid,
    /// An anchor's tag is not the tag of the line it names.
    Mismatch,
    /// The anchors come from before the session's own later edit of the same lines.
    Stale,
    /// The anchors fit the file at more than one place.
    Ambiguous,
    /// A hunk's lines are not in the file.
    NoMatch,
    /// A hunk's lines occur more than once.
    AmbiguousMatch,
    /// Two changes of the call overlap.
    Overlap,
    /// A line number lies past the end of the file.
    OutOfRange,
    /// The edit leaves the file as it is.
    NoChange,
    /// The input asks to create, delete or move files.
    Unsupported,
    /// The file changed outside the session since it last read or wrote it.
    FileModified,
}

/// One line of the file shown with a result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EditExcerptLine {
    /// 1-based line number.
    pub line: u64,
    /// The line's tag (two letters, the line-anchor format's).
    pub tag: String,
    /// The line without its break, cut at 400 characters.
    pub text: String,
    /// Set when `text` was cut.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cut: Option<bool>,
}

/// Result of `fs/edit`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FsEditResult {
    /// The resolved path.
    pub path: String,
    /// Whether the file was changed.
    pub applied: bool,
    /// What changed, or why nothing did, written for the model.
    pub message: String,
    /// Set when nothing changed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rejection: Option<EditRejection>,
    /// The file's lines around the change (applied) or the ones the model needs to try again
    /// (rejected), in order; absent when there is nothing to show.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub excerpt: Option<Vec<EditExcerptLine>>,
    /// Recoveries and doubts worth telling the model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warnings: Option<Vec<String>>,
    /// The change, when applied.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff: Option<FileDiff>,
    /// The encoding the file was written in when it is not UTF-8.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
}

request!(
    /// Method marker for `fs/edit` (Agent Host → Core).
    FsEdit, "fs/edit", FsEditParams, FsEditResult
);
