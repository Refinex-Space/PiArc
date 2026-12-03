//! Core-owned observations on a page of the current conversation branch.
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// A Core attempt's terminal or provisional state. A successful command only proves its exit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum VerificationStatus {
    NotRun,
    Running,
    Succeeded,
    Failed,
    Interrupted,
    Unknown,
    WaitingForUser,
}

/// Which recorded inputs were observable again at read-back.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum Applicability {
    InputsMatch,
    ChangedDuringRun,
    Stale,
    ScopeUnknown,
    ObservationOnly,
    NotApplicable,
}

/// The observation source.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum VerificationKind {
    Command,
    Browser,
    Preparation,
}

/// Case-level conclusion, restricted to the cases observed by the named runner.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum CaseOutcome {
    Passed,
    Failed,
    NoCases,
    Interrupted,
    Unknown,
}

/// The runner whose parent report supplied the case counts.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum TestRunner {
    #[default]
    NodeTest,
}

/// Actual registered cases reported by Node's parent test runner. Skips include TODO cases.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NodeTestCounts {
    pub runner: TestRunner,
    pub version: String,
    pub passed: u32,
    pub failed: u32,
    pub skipped: u32,
    pub cancelled: u32,
}

/// One immutable page observation. Its index selects the existing session-private BrowserCheck.
/// The digest binds its selector, expectation, actual text, bounded origin and viewport.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PageObservation {
    pub index: u32,
    pub passed: bool,
    pub digest: String,
    pub width: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sampled_at: Option<u64>,
}

/// Session-private, bounded read-back. No command arguments, output, page text or image.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct VerificationEvidence {
    pub attempt_id: String,
    pub root_session_id: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_turn_id: Option<String>,
    pub tool_call_id: String,
    pub kind: VerificationKind,
    pub status: VerificationStatus,
    pub applicability: Applicability,
    pub started_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<i64>,
    pub platform: String,
    /// Whether this particular command was actually sent through the sandbox launcher.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandboxed: Option<bool>,
    pub target_digest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkout_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_digest: Option<String>,
    /// Actual HEAD when the associated input scope could be sampled in a committed repository.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_commit: Option<String>,
    /// The complete scope of inputsMatch: selected project files and manifest presence.
    /// External services, undeclared dependencies and other checkout files remain unobserved.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub input_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signal: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tests: Option<NodeTestCounts>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub test_status: Option<CaseOutcome>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub checks: Vec<PageObservation>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub waiting_for_user: bool,
}

/// Only Core produces this desktop response. The Host's HistoryWindow has no evidence field.
#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptWindow {
    #[serde(flatten)]
    pub history: crate::history::HistoryWindow,
    pub verification: Vec<VerificationEvidence>,
}
