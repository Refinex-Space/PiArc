//! Session-scoped observations of existing workspace capabilities. No preparation authority.
use crate::method::request;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum Capability {
    Git,
    Node,
    Java,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum Relevance {
    Required,
    Recommended,
    Optional,
}

/// Selects exactly one capability for the current engineering task.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CapabilityQuery {
    pub capability: Capability,
    pub relevance: Relevance,
    #[schemars(length(min = 1, max = 160))]
    pub purpose: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(length(min = 1, max = 512))]
    pub cwd: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceCapabilitiesParams {
    pub session_id: String,
    pub tool_call_id: String,
    pub input: CapabilityQuery,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum Availability {
    Available,
    Incompatible,
    Missing,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ProgramSource {
    CommandPath,
    CheckoutInstallation,
    DeveloperTools,
    JavaHome,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ProbeLimit {
    CustomResolution,
    UnverifiedProgram,
    LaunchFailed,
    InvalidVersion,
    UnreadableDeclaration,
    UnsupportedConstraint,
    ConflictingConstraints,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProgramFact {
    pub availability: Availability,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<ProgramSource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Version declared in installation metadata. The program has not verified this value.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub declared_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<ProbeLimit>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum GitTopology {
    Repository,
    LinkedWorktree,
    Submodule,
    SeparateGitDir,
    Independent,
    Bare,
    NonRepository,
    MetadataUnreadable,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GitFact {
    pub topology: GitTopology,
    pub program: ProgramFact,
    pub initialization_candidate: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub common_dir: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unborn: Option<bool>,
    /// Scope-limited status. Omitted when it cannot be confirmed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dirty: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct VersionDeclaration {
    pub file: String,
    pub field: String,
    pub range: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum WrapperKind {
    Maven,
    Gradle,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WrapperEntry {
    pub kind: WrapperKind,
    pub path: String,
    pub cwd: String,
    pub marker: String,
    /// Entry and conventional marker are present. Normal command authorization still applies.
    pub runnable_entry: bool,
    pub project_trusted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ToolchainFact {
    pub program: ProgramFact,
    pub declarations: Vec<VersionDeclaration>,
    pub declarations_complete: bool,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub wrappers: Vec<WrapperEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum CapabilityFact {
    Git(GitFact),
    Node(ToolchainFact),
    Java(ToolchainFact),
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceCapabilitiesResult {
    pub query: CapabilityQuery,
    pub cwd: String,
    pub scope_root: String,
    pub checkout_id: String,
    pub observed_at_ms: i64,
    #[serde(flatten)]
    pub fact: CapabilityFact,
}

request! {
    /// Observes one existing workspace capability after a matching read-only tool grant.
    WorkspaceCapabilities, "workspace/capabilities", WorkspaceCapabilitiesParams, WorkspaceCapabilitiesResult
}
