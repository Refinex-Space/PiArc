//! Saved local automation settings and immutable execution snapshots (ADR-0141).
use crate::models::EffortLevel;
use crate::session::ModelRef;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// Local date and time in ISO minute precision and its IANA time zone.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutomationSchedule {
    pub start: String,
    pub timezone: String,
    pub trigger: AutomationTrigger,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum AutomationTrigger {
    Once,
    Interval { minutes: u32 },
    Calendar { rrule: String },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum AutomationTarget {
    Standalone {
        worktree: bool,
        model: Option<ModelRef>,
        effort: Option<EffortLevel>,
    },
    Thread {
        session_id: String,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum AutomationPermission {
    ReadOnly,
    WorktreeEdits,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum AutomationNotify {
    Findings,
    Failures,
    Attention,
    Always,
    Silent,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum AutomationMisfire {
    Skip,
    Latest,
    LastThree,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum AutomationOverlap {
    Skip,
    Coalesce,
}

/// Bounds on actual executions, elapsed lifetime and verified observations are independent.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutomationEnd {
    pub max_runs: Option<u32>,
    pub through_date: Option<String>,
    pub duration_minutes: Option<u32>,
    pub condition: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutomationBudget {
    pub requests: u32,
    pub tool_calls: u32,
    pub timeout_minutes: u32,
    pub max_cost_cents: Option<u32>,
    pub daily_requests: Option<u32>,
    pub monthly_requests: Option<u32>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutomationResources {
    #[serde(default)]
    pub skills: Vec<String>,
    #[serde(default)]
    pub mcp: Vec<AutomationMcpSelection>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutomationMcpSelection {
    pub server: String,
    pub tool: String,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AutomationMcpGrant {
    pub server: String,
    pub tool: String,
    pub connection_key: String,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutomationSpec {
    #[serde(default)]
    pub resources: AutomationResources,
    pub title: String,
    pub prompt: String,
    pub workspace: String,
    pub target: AutomationTarget,
    pub schedule: AutomationSchedule,
    pub end: AutomationEnd,
    pub permission: AutomationPermission,
    pub notify: AutomationNotify,
    pub misfire: AutomationMisfire,
    pub overlap: AutomationOverlap,
    pub budget: AutomationBudget,
    /// Safe preparation retries before any model request or uncertain external effect.
    pub retry_limit: Option<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRecord {
    pub id: String,
    pub revision: i64,
    pub generation: i64,
    pub status: String,
    pub next_at: Option<i64>,
    pub starts: i64,
    pub spec: AutomationSpec,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRun {
    pub id: String,
    pub automation_id: String,
    pub revision: i64,
    pub scheduled_at: i64,
    pub created_at: i64,
    pub finished_at: Option<i64>,
    pub trigger: String,
    pub status: String,
    pub session_id: Option<String>,
    pub turn_id: Option<String>,
    pub summary: Option<String>,
    pub requests: i64,
    pub attempts: i64,
    pub model: Option<ModelRef>,
    pub outcome: Option<String>,
    pub evidence: Vec<String>,
    pub unread: bool,
    pub snapshot: AutomationSpec,
}

/// A single bounded execution on a Core-owned session. The turn ID is reserved before dispatch.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AutomationExecuteParams {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skill_context: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mcp_grants: Vec<AutomationMcpGrant>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous: Option<AutomationAnswer>,
    pub session_id: crate::session::SessionId,
    pub run_id: String,
    pub turn_id: String,
    pub scheduled_at: i64,
    pub spec: AutomationSpec,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AutomationAnswer {
    pub outcome: String,
    pub summary: String,
    pub evidence: Vec<String>,
}
crate::method::request!(
    /// Core's scheduled input on an idle session.
    AutomationExecute,"session/automationExecute",AutomationExecuteParams,AutomationAnswer
);
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AutomationAbortParams {
    pub session_id: crate::session::SessionId,
    pub turn_id: String,
}
crate::method::request!(
    /// Interrupts only the identified scheduled turn.
    AutomationAbort,"session/automationAbort",AutomationAbortParams,serde_json::Value
);
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AutomationManageParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    pub session_id: String,
    pub tool_call_id: String,
    pub input: serde_json::Map<String, serde_json::Value>,
}
crate::method::request!(
    /// Workspace-scoped discovery, proposals and reports for the current invocation.
    AutomationManage,"automation/manage",AutomationManageParams,serde_json::Value
);
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AutomationPermitParams {
    pub model: ModelRef,
    pub session_id: String,
    pub run_id: String,
    pub turn_id: String,
}
crate::method::request!(
    /// Reserves a model request within the still-current invocation.
    AutomationPermit,"automation/permit",AutomationPermitParams,bool
);
