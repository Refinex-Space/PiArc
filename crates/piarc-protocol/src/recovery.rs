//! Observed delivery and the next safe action. This carries no execution authority.
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::verification::VerificationStatus;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum Delivery {
    NotDispatched,
    Unknown,
    Dispatched,
    ResultKnown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum RecoveryAction {
    RetryDelivery,
    UseResult,
    QueryTask,
    VerifyWithUser,
    ChangeInput,
    Stop,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum RecoveryReason {
    NotSent,
    Recovered,
    NoProgress,
    UserDenied,
    Cancelled,
    ReceiptLost,
    RecordedAttempt,
    TestFailed,
    ProgramUnavailable,
    ProgramLookupRequired,
    PendingApprovalExpired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryDecision {
    pub delivery: Delivery,
    pub reason: RecoveryReason,
    pub action: RecoveryAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(length(min = 64, max = 64), regex(pattern = "^[0-9a-f]{64}$"))]
    pub input_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempts: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waited_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(length(min = 1, max = 64))]
    pub attempt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(length(min = 1, max = 64))]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<VerificationStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
}

impl RecoveryDecision {
    #[must_use]
    pub fn new(delivery: Delivery, reason: RecoveryReason, action: RecoveryAction) -> Self {
        Self {
            delivery,
            reason,
            action,
            input_id: None,
            attempts: None,
            waited_ms: None,
            last_code: None,
            attempt_id: None,
            task_id: None,
            status: None,
            exit_code: None,
        }
    }
}
