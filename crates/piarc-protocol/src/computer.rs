//! First-party native computer tool. All target and observation ids are Core-scoped.
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// A model operation. A batch contains only individual steps.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum ComputerStep {
    /// Apps the user selected in this session.
    Applications,
    /// Search the installed catalog after explicit approval to release matching names.
    FindApps { query: String },
    /// Eligible windows of one selected app.
    Windows { app: String },
    /// Observe controls. Search text is matched locally; labels and text values are not copied to the model.
    Observe {
        app: String,
        window: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        query: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        image: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        crop: Option<ComputerCrop>,
    },
    /// Find a point in a previously observed local frame through an approved isolated vision call.
    Locate {
        app: String,
        window: String,
        observation: String,
        query: String,
    },
    /// Check a fresh local accessibility postcondition until the wall-clock deadline.
    Wait {
        app: String,
        window: String,
        query: String,
        #[serde(rename = "timeoutMs")]
        timeout_ms: u64,
    },
    /// A single change against one still-current qualified observation.
    Act {
        app: String,
        window: String,
        observation: String,
        action: ComputerAction,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        foreground: Option<bool>,
    },
}
/// Bounded native actions. Coordinates are pixels in the observation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ComputerAction {
    ClickElement {
        element: u64,
    },
    ClickPoint {
        x: u64,
        y: u64,
    },
    Type {
        element: u64,
        text: String,
    },
    Key {
        key: String,
    },
    Scroll {
        x: u64,
        y: u64,
        direction: String,
        amount: u64,
    },
    Drag {
        x: u64,
        y: u64,
        #[serde(rename = "toX")]
        to_x: u64,
        #[serde(rename = "toY")]
        to_y: u64,
    },
}
/// Batch wrapper kept distinct from steps so batches cannot be nested.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum ComputerInput {
    Step(ComputerStep),
    Batch { batch: Vec<ComputerStep> },
}
/// Exact input evaluated by the existing policy gate.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ComputerRunParams {
    pub session_id: String,
    pub tool_call_id: String,
    pub input: ComputerInput,
}
/// Bounded host results, in dispatch order. Core supplies the postcondition and disposition.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ComputerRunResult {
    pub results: Vec<Value>,
    pub stopped: bool,
}
crate::method::request!(/// Issue previously authorized native desktop operations.
    ComputerRun,"computer/run",ComputerRunParams,ComputerRunResult);

/// A crop in the original native window pixel space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ComputerCrop {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

/// Only an isolated settings Host receives the ephemeral image after exact endpoint consent.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LocateRequest {
    pub provider: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recipient: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub png: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
}
/// No text produced by the vision model is released into the conversation.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LocateReply {
    pub endpoint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub point: Option<[u32; 2]>,
}
crate::method::request!(/// Locate a point without retaining the desktop image in the conversation.
    ModelsComputerLocate,"models/computerLocate",LocateRequest,LocateReply);
