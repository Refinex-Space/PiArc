//! Code intelligence through language servers (ADR-0148): the `LSP` tool's requests to Core
//! and the status the desktop shows.
//!
//! Core runs the servers. The Agent Host asks [`LspStatus`] when a session opens (whether to
//! offer the tool), sends each allowed `LSP` call as [`LspRun`] (queries answer at once; edits
//! are planned, shown for approval when the permission rules ask for it, and written by Core)
//! and asks [`LspDiagnostics`] after a successful write of a file the session changed.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::diff::FileDiff;
use crate::method::request;

/// What an `LSP` call asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum LspOperation {
    /// Where the symbol is defined.
    Definition,
    /// Where the symbol's type is defined.
    TypeDefinition,
    /// The implementations of an interface, trait or abstract member.
    Implementation,
    /// Every use of the symbol across the project.
    References,
    /// The symbol's type and documentation.
    Hover,
    /// The outline of a file.
    DocumentSymbols,
    /// Symbols matching a name across the project.
    WorkspaceSymbols,
    /// The callers of a function.
    IncomingCalls,
    /// The functions a function calls.
    OutgoingCalls,
    /// The file's errors and warnings.
    Diagnostics,
    /// The fixes and refactorings the server offers at a line.
    CodeActions,
    /// Applies one of the offered code actions.
    ApplyCodeAction,
    /// Renames the symbol everywhere.
    Rename,
    /// Moves or renames a file and updates the references to it.
    MoveFile,
    /// Which servers handle the workspace and their state.
    Status,
}

impl LspOperation {
    /// Whether the operation changes files.
    #[must_use]
    pub fn writes(self) -> bool {
        matches!(self, Self::ApplyCodeAction | Self::Rename | Self::MoveFile)
    }
}

/// The input of an `LSP` call, as the model gives it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LspInput {
    /// What to do.
    pub operation: LspOperation,
    /// The file (all operations but `workspaceSymbols` and `status`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// The 1-based line.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u64>,
    /// The symbol on that line (`name`, or `name#2` for its second occurrence); without a
    /// line, its occurrence in the whole file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbol: Option<String>,
    /// The 1-based column (instead of `symbol`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub character: Option<u64>,
    /// `workspaceSymbols`: the name to search.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    /// `rename`: the new name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_name: Option<String>,
    /// `applyCodeAction`: the action's number from `codeActions`, or its title.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    /// `moveFile`: the new path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destination: Option<String>,
}

/// `lsp/status`: what code intelligence a session's workspace has.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LspStatusParams {
    /// The session.
    pub session_id: String,
}

/// The state of one language server for a workspace.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum LspServerState {
    /// Installed, not running: it starts on the first query.
    Idle,
    /// Starting or loading the project.
    Starting,
    /// Running, still indexing or importing.
    Indexing,
    /// Running and ready.
    Ready,
    /// It failed to start or stopped unexpectedly too often; `detail` says why.
    Failed,
    /// Its program was not found; `install` says how to get it.
    Missing,
    /// Turned off in the settings.
    Disabled,
    /// The project is not trusted: language servers run its build scripts.
    Untrusted,
}

/// One language server as the status lists it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LspServerStatus {
    /// The server's id in the settings (`rust-analyzer`, `typescript`, …).
    pub id: String,
    /// Its name.
    pub name: String,
    /// The languages it handles (`languageId`s).
    pub languages: Vec<String>,
    /// Its state.
    pub state: LspServerState,
    /// The project roots it runs for, relative to the workspace (`.` for the root).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub roots: Vec<String>,
    /// What it is doing or why it failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// The server's name and version, once it started.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// How to install it (a command), when it is missing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install: Option<String>,
    /// The program that runs, once resolved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub program: Option<String>,
    /// Whether the user added the server (not built in).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub custom: bool,
}

/// The answer of `lsp/status`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LspStatusResult {
    /// Whether the session offers the `LSP` tool: code intelligence is on and the workspace
    /// has a language PiArc has a server for.
    pub available: bool,
    /// The servers for the workspace's languages.
    pub servers: Vec<LspServerStatus>,
}

request! {
    /// What code intelligence a session's workspace has (ADR-0148); asked when it opens.
    LspStatus, "lsp/status", LspStatusParams, LspStatusResult
}

/// `lsp/run`: one allowed `LSP` call.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LspRunParams {
    /// The session.
    pub session_id: String,
    /// The `LSP` call whose permission this consumes.
    pub tool_call_id: String,
    /// The call's input, as allowed ([`LspInput`]).
    pub input: Map<String, Value>,
    /// The turn the call belongs to: its checkpoint keeps what an edit replaced.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<crate::turn::TurnId>,
}

/// The answer of `lsp/run`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LspRunResult {
    /// The tool result for the model.
    pub text: String,
    /// The call failed or found nothing it could act on.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_error: bool,
    /// The files an edit changed, in order, each with its diff.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub changes: Vec<FileDiff>,
}

request! {
    /// Runs one `LSP` call (ADR-0148).
    LspRun, "lsp/run", LspRunParams, LspRunResult
}

/// `lsp/diagnostics`: new problems in a file the session just wrote.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LspDiagnosticsParams {
    /// The session.
    pub session_id: String,
    /// The file, as the write named it.
    pub path: String,
    /// How long to wait for the server, at most (default and cap 3,000).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

/// The answer of `lsp/diagnostics`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LspDiagnosticsResult {
    /// The errors (and the count of warnings) for the model; absent when the file has none,
    /// no server handles it, or the server did not answer in time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// Errors reported.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub errors: Option<u64>,
    /// Warnings reported.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warnings: Option<u64>,
}

request! {
    /// The diagnostics of a file the session just wrote (ADR-0148).
    LspDiagnostics, "lsp/diagnostics", LspDiagnosticsParams, LspDiagnosticsResult
}

/// Code intelligence of one workspace, for the desktop (Core API `lspStatus`, route
/// `core/lsp`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LspWorkspaceStatus {
    /// The workspace.
    pub workspace: String,
    /// Whether code intelligence is on (user setting `lsp.enabled`).
    pub enabled: bool,
    /// Whether the project is trusted.
    pub trusted: bool,
    /// The servers for the workspace's languages and the ones running for it.
    pub servers: Vec<LspServerStatus>,
    /// Problems in the `lsp` setting.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub issues: Vec<String>,
}
