//! A model may propose one typed operation. Only the desktop can decide a Core-owned plan.
use crate::method::request;
use crate::workspace::{Availability, GitTopology, ProgramFact};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum PreparationAction {
    GitInit,
    ObtainGit,
    InstallWheel,
    InstallNode,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreparationInput {
    pub action: PreparationAction,
    #[schemars(length(min = 1, max = 160))]
    pub purpose: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspacePrepareParams {
    pub session_id: String,
    pub tool_call_id: String,
    pub input: PreparationInput,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum PreparationStatus {
    Pending,
    Unavailable,
    Declined,
    Reconsidered,
    Expired,
    Changed,
    Blocked,
    Dispatching,
    Succeeded,
    Failed,
    Unknown,
}

/// Only observed proposal facts cross AHP. The model has no method for consuming the plan.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePrepareResult {
    pub status: PreparationStatus,
    pub topology: GitTopology,
    pub availability: Availability,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub program: Option<ProgramFact>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub existing_root: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dirty: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum PreparationDecision {
    Approve,
    Decline,
    Reconsider,
}

/// Product-locked artifact and the destination/route shown by the trusted desktop.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Distribution {
    pub source: String,
    pub archive: String,
    pub size: u64,
    pub sha256: String,
    pub destination: String,
    pub route: String,
}

/// One local, hash-locked pure wheel and the project interpreter that owns its target.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Wheel {
    pub name: String,
    pub source: String,
    pub sha256: String,
    pub interpreter: String,
}

/// Immutable display and binding fields with bounded facts filled in after the decision.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PreparationPlan {
    pub id: String,
    pub action: PreparationAction,
    pub purpose: String,
    pub root_session_id: String,
    pub session_id: String,
    pub turn_id: String,
    pub tool_call_id: String,
    pub checkout_id: String,
    pub directory: String,
    pub program: String,
    pub version: String,
    pub platform: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub distribution: Option<Distribution>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wheel: Option<Wheel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed_installed: Option<bool>,
    pub fingerprint: String,
    pub expires_at: i64,
    pub status: PreparationStatus,
    #[serde(default)]
    pub ready: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_level: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dirty: Option<bool>,
}

request! {
    /// Propose a specific local operation without executing it.
    WorkspacePrepare, "workspace/prepare", WorkspacePrepareParams, WorkspacePrepareResult
}
