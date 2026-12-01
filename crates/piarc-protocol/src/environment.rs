//! Native environment discovery and scoped resource operations. The caller never supplies
//! a workspace, environment, connection target, credential key, or approval decision.
use crate::method::request;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// A prepared operation. Identifiers are validated against the resource scope by Core;
/// only scalar values are bound as parameters.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DatabaseOperation {
    KeyInfo {
        object: String,
    },
    SearchIndex {
        object: String,
        field: String,
        term: String,
        limit: u16,
    },
    ReadObject {
        object: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        document: Option<String>,
    },
    PutObject {
        object: String,
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        document: Option<String>,
    },
    RemoveObject {
        object: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        document: Option<String>,
    },
    Count {
        table: String,
    },
    Select {
        table: String,
        fields: Vec<String>,
        limit: u16,
        offset: u32,
    },
    Insert {
        table: String,
        fields: Vec<String>,
        values: Vec<Value>,
    },
    Update {
        table: String,
        fields: Vec<String>,
        values: Vec<Value>,
        match_column: String,
        match_value: Value,
    },
    Delete {
        table: String,
        match_column: String,
        match_value: Value,
    },
}

/// A one-value destination, with no model-provided business value.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CopyDestination {
    Insert {
        table: String,
        field: String,
    },
    PutObject {
        object: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        document: Option<String>,
    },
}

/// A previously read local result. SQL sources identify exactly one row and column.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvidenceSource {
    pub resource_id: String,
    pub operation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
}

/// Operations of the current session's environment tool.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum EnvironmentInput {
    List,
    Analyze {
        resource_id: String,
        operation_id: String,
        fields: Vec<String>,
        limit: u16,
        purpose: String,
    },
    Copy {
        resource_id: String,
        source: EvidenceSource,
        destination: CopyDestination,
    },
    Check {
        resource_id: String,
    },
    Inspect {
        resource_id: String,
        kind: InspectKind,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        table: Option<String>,
    },
    Execute {
        resource_id: String,
        operation: DatabaseOperation,
    },
}

/// Metadata available through inspection.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum InspectKind {
    Objects,
    Tables,
    Columns,
    Indexes,
    Routines,
}

/// Authenticated by the workspace connection and the policy grant for this exact call.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentCallParams {
    pub session_id: String,
    pub tool_call_id: String,
    pub input: EnvironmentInput,
}

/// The run's bounded, policy-filtered result. Business data is always untrusted.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentCallResult {
    pub status: String,
    pub data: Value,
}

request!(/// Execute the current session's already-evaluated environment tool (Host → Core).
EnvironmentCall,"environment/call",EnvironmentCallParams,EnvironmentCallResult);

/// Prepare the recipient on a settings Host or evaluate just the approved rows.
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AnalysisRequest {
    pub provider: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recipient: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purpose: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows: Option<Vec<Value>>,
}
/// No free-form model output is returned to Core.
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct AnalysisReceipt {
    pub endpoint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verdict: Option<String>,
}
request!(/// Isolated environment assertion (Core to settings Host).
ModelsEnvironmentAnalysis,"models/environmentAnalysis",AnalysisRequest,AnalysisReceipt);
