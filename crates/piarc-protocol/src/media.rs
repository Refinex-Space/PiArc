//! A tool call may create at most one remote media generation attempt.
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub enum MediaTool {
    GenerateImage,
    EditImage,
    GenerateVideo,
    EditVideo,
    GenerateSpeech,
    MediaArtifact,
}
impl MediaTool {
    #[must_use]
    pub const fn name(&self) -> &'static str {
        match self {
            Self::GenerateImage => "GenerateImage",
            Self::EditImage => "EditImage",
            Self::GenerateVideo => "GenerateVideo",
            Self::EditVideo => "EditVideo",
            Self::GenerateSpeech => "GenerateSpeech",
            Self::MediaArtifact => "MediaArtifact",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaRunParams {
    pub session_id: String,
    pub tool_call_id: String,
    pub tool: MediaTool,
    /// The exact object approved by the tool gate. The selected adapter validates its schema.
    pub input: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum MediaPhase {
    Submitting,
    SubmissionUnknown,
    Queued,
    Generating,
    Downloading,
    DownloadFailed,
    Completed,
    Failed,
    Paused,
    CancelRequested,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MediaReceipt {
    pub id: String,
    pub phase: MediaPhase,
    pub provider: String,
    pub revision: i64,
}

crate::method::request!(/// Submit an approved generation invocation or return its previous receipt.
    MediaRun,"media/run",MediaRunParams,MediaReceipt);

/// A validated MCP medium referenced by a completed tool item.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct McpMediaRef {
    pub id: String,
    pub kind: String,
    pub index: u8,
}
/// Begin a bounded transfer, or seal the same Core-owned staging handle.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ImportStep {
    Open { index: u8, mime: String, bytes: u64 },
    Seal { ticket: String },
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaImportParams {
    pub session_id: String,
    pub tool_call_id: String,
    pub server: String,
    pub server_tool: String,
    pub step: ImportStep,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum MediaImportResult {
    Open { ticket: String },
    Sealed { artifact: McpMediaRef },
}
crate::method::request!(/// Import passive content from the MCP grant of this peer and session.
    MediaImport,"media/import",MediaImportParams,MediaImportResult);
