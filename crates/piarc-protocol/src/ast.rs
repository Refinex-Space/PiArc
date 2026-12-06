//! Structural code search and rewriting (ADR-0149): the `AstGrep` and `AstEdit` tools'
//! requests to Core.
//!
//! Core parses the files with tree-sitter grammars and matches ast-grep patterns on the syntax
//! trees. The Agent Host sends each allowed `AstGrep` call as [`AstSearch`] (matches, or with a
//! `rewrite` a preview that writes nothing) and each allowed `AstEdit` call as [`AstEdit`] (the
//! rewrite is planned on the current files, decided per file like an `Edit`, shown for approval
//! when the rules ask, and written by Core into the turn's checkpoint).

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::diff::FileDiff;
use crate::method::request;

/// The input of an `AstGrep` call, as the model gives it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AstGrepInput {
    /// Code of the target language with metavariables (`$NAME`, `$$$NAME`, `$_`, `$$$`).
    pub pattern: String,
    /// A file or directory inside the workspace (default: the working directory).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// Restricts the files of a directory search (`src/**/*.ts`, `!**/*.test.ts`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub glob: Option<String>,
    /// Only files of this language (`typescript`, `java`, `vue`, …); default: every supported
    /// file, each in its own language.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lang: Option<String>,
    /// The node kind to match inside `pattern`, when the pattern is a larger snippet that gives
    /// a fragment its context (an annotation inside a class).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selector: Option<String>,
    /// A rewrite template: show what `AstEdit` would change, writing nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rewrite: Option<String>,
    /// Matches (or replacements) to skip, for the next page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset: Option<u64>,
    /// Matches (or replacements) to show at most.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u64>,
}

/// The input of an `AstEdit` call, as the model gives it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AstEditInput {
    /// As in [`AstGrepInput::pattern`].
    pub pattern: String,
    /// The replacement of each match, with the pattern's captures (`$NAME`); empty removes
    /// the matched code.
    pub rewrite: String,
    /// As in [`AstGrepInput::path`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// As in [`AstGrepInput::glob`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub glob: Option<String>,
    /// As in [`AstGrepInput::lang`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lang: Option<String>,
    /// As in [`AstGrepInput::selector`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selector: Option<String>,
    /// The id of an `AstGrep` preview: the edit is written only when it is exactly that
    /// change (same files, same contents before and after).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_id: Option<String>,
}

/// `ast/search` and `ast/edit`: one allowed `AstGrep` or `AstEdit` call.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AstRunParams {
    /// The session.
    pub session_id: String,
    /// The call whose permission this consumes.
    pub tool_call_id: String,
    /// The call's input, as allowed ([`AstGrepInput`] or [`AstEditInput`]).
    pub input: Map<String, Value>,
    /// The turn the call belongs to: its checkpoint keeps what an edit replaced.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<crate::turn::TurnId>,
}

/// The answer of `ast/search` and `ast/edit`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AstRunResult {
    /// The tool result for the model.
    pub text: String,
    /// The call failed, or an edit changed nothing.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_error: bool,
    /// The files an edit changed, in order, each with its diff.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub changes: Vec<FileDiff>,
}

request! {
    /// Runs one `AstGrep` call: a structural search, or a rewrite preview (ADR-0149).
    AstSearch, "ast/search", AstRunParams, AstRunResult
}

request! {
    /// Runs one `AstEdit` call: a structural rewrite written by Core (ADR-0149).
    AstEdit, "ast/edit", AstRunParams, AstRunResult
}
