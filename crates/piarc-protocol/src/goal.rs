//! Session-scoped completion contracts and bounded execution tickets.
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoalContract {
    pub objective: String,
    pub constraints: String,
    pub criteria: Vec<GoalCriterion>,
    pub budget: GoalBudget,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoalCriterion {
    pub id: String,
    pub text: String,
    pub method: GoalMethod,
    #[serde(default)]
    pub target: String,
    #[serde(default)]
    pub platform: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum GoalMethod {
    NodeTest,
    Semantic,
    Human,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoalBudget {
    pub turns: u32,
    pub tokens: u32,
    pub minutes: u32,
    #[serde(default)]
    pub strict_tokens: bool,
    #[serde(default)]
    pub max_cost_micros: Option<u64>,
    #[serde(default)]
    pub media_credits: u32,
}

impl Default for GoalBudget {
    fn default() -> Self {
        Self {
            turns: 12,
            tokens: 40_000,
            minutes: 45,
            strict_tokens: false,
            max_cost_micros: None,
            media_credits: 0,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum GoalStatus {
    Draft,
    Active,
    Paused,
    Blocked,
    AwaitingApproval,
    AwaitingUserInput,
    AwaitingReview,
    BudgetLimited,
    Completed,
    Cancelled,
    Interrupted,
    Archived,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum GoalPhase {
    Preparing,
    Executing,
    Evaluating,
    Continuing,
    Settling,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GoalFinding {
    pub criterion_id: String,
    pub source: String,
    pub acquired_revision: u32,
    pub applicable_revision: u32,
    pub evidence_ids: Vec<String>,
    pub summary: String,
    pub at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionGoal {
    pub id: String,
    pub session_id: String,
    pub workspace: String,
    pub checkout: String,
    pub original_objective: String,
    pub contract: GoalContract,
    pub revision: u32,
    pub version: u32,
    pub status: GoalStatus,
    pub phase: GoalPhase,
    pub reason: String,
    pub findings: Vec<GoalFinding>,
    pub created_at: i64,
    pub updated_at: i64,
    pub started_at: Option<i64>,
    pub turn_id: Option<String>,
    pub turns: u32,
    pub requests: u32,
    pub tokens: u32,
    pub reserved_tokens: u32,
    #[serde(default)]
    pub unconfirmed_tokens: u32,
    #[serde(default)]
    pub reported_detail: String,
    #[serde(default)]
    pub estimated_cost_micros: u64,
    #[serde(default)]
    pub reserved_cost_micros: u64,
    #[serde(default)]
    pub unpriced_requests: u32,
    #[serde(default)]
    pub media_reserved_credits: u32,
    pub empty_turns: u32,
    #[serde(default)]
    pub tool_calls: u32,
    #[serde(default)]
    pub proposal: Option<GoalProposal>,
    #[serde(default)]
    pub evaluations: u32,
    #[serde(default)]
    pub last_audit: Option<GoalAudit>,
    #[serde(default)]
    pub progress_digest: String,
    pub active_ms: i64,
    pub executing_since: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoalTicket {
    pub session_id: String,
    pub goal_id: String,
    pub revision: u32,
    pub turn_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoalRunParams {
    pub ticket: GoalTicket,
    pub contract: GoalContract,
    pub findings: Vec<GoalFinding>,
    pub remaining_tokens: u32,
    pub deadline: i64,
    pub feedback: String,
}
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
pub struct GoalAdmission {
    pub accepted: bool,
}
crate::method::request!(
    /// Accept a ticket at the live session's idle boundary.
    SessionGoalRun,"session/goalRun",GoalRunParams,GoalAdmission
);
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoalRequestParams {
    #[serde(default)]
    pub caller: Option<String>,
    pub ticket: GoalTicket,
    pub request_id: String,
    pub reserved: u32,
    #[serde(default)]
    pub metered: bool,
    #[serde(default)]
    pub tool: Option<String>,
    #[serde(default)]
    pub model: Option<crate::session::ModelRef>,
    #[serde(default)]
    pub token_bound: u32,
    #[serde(default)]
    pub usage: Option<GoalTokens>,
    pub used: Option<u32>,
}
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoalTokens {
    pub input: u32,
    pub output: u32,
    pub cache_read: u32,
    pub cache_write: u32,
    #[serde(default)]
    pub cache_write_1h: u32,
}

crate::method::request!(
    /// Reserve or settle a real goal-owned model request under its original ticket.
    GoalRequest,"goal/request",GoalRequestParams,bool
);
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoalToolParams {
    pub session_id: String,
    pub tool_call_id: String,
    pub tool: String,
    pub input: serde_json::Map<String, serde_json::Value>,
}
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GoalToolResult {
    pub goal: Option<SessionGoal>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proposal: Option<serde_json::Value>,
    #[serde(default)]
    pub requires_confirmation: bool,
}
crate::method::request!(
    /// Read, propose a contract change, or submit evidence for a bound model call.
    GoalTool,"goal/tool",GoalToolParams,GoalToolResult
);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoalProposal {
    pub id: String,
    pub revision: u32,
    pub action: String,
    pub contract: Option<GoalContract>,
}
/// A bounded description of a current Core receipt. No raw tool output or local paths.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuditObservation {
    pub id: String,
    pub platform: String,
    pub target: String,
    pub result: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuditVerdict {
    pub criterion_id: String,
    pub satisfied: bool,
    pub reason: String,
    pub evidence_ids: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoalAudit {
    pub digest: String,
    pub model: String,
    pub results: Vec<AuditVerdict>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoalAuditParams {
    pub run: GoalRunParams,
    pub digest: String,
    pub observations: Vec<AuditObservation>,
}
crate::method::request!(
    /// Independent tool-free assessment over the supplied current evidence.
    SessionGoalAudit,"session/goalAudit",GoalAuditParams,GoalAudit
);

/// A real user's first goal draft can precede the first model turn. Record its input so Pi
/// materializes the session and Core's ordinary session index can recover it.
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoalDraftInput {
    pub session_id: String,
    pub command_id: String,
    pub objective: String,
}
crate::method::request!(
    /// Materialize a new, otherwise empty session without submitting a provider request.
    SessionGoalDraft,"session/goalDraft",GoalDraftInput,GoalAdmission
);

/// Select recent observations and retained proof on the current branch, regardless of chat length.
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GoalEvidenceParams {
    pub session_id: String,
    pub commands: Vec<String>,
    pub references: Vec<String>,
}
crate::method::request!(
    /// Only Core may turn these candidate history references into authorized facts.
    SessionGoalEvidence,"session/goalEvidence",GoalEvidenceParams,crate::history::HistoryWindow
);
