//! The MCP page's entry points (T36): [`Hub`](crate::sessions::Hub)'s MCP operations on the
//! runtime, results as JSON.

use std::path::PathBuf;

use super::CoreRuntime;
use crate::error::Result;

impl CoreRuntime {
    /// Every configured MCP server of `workspace` with its state (`McpStatus`).
    ///
    /// # Errors
    ///
    /// As [`open_workspace`](Self::open_workspace).
    pub fn mcp_status(
        &self,
        workspace: PathBuf,
        on_done: impl FnOnce(Result<serde_json::Value>) + Send + 'static,
    ) -> Result<()> {
        self.on_sessions(on_done, move |hub| async move {
            hub.mcp_status(workspace).await
        })
    }

    /// Connects server `name` of `workspace` anew; answers its state.
    ///
    /// # Errors
    ///
    /// As [`open_workspace`](Self::open_workspace).
    pub fn mcp_reconnect(
        &self,
        workspace: PathBuf,
        name: String,
        on_done: impl FnOnce(Result<serde_json::Value>) + Send + 'static,
    ) -> Result<()> {
        self.on_sessions(on_done, move |hub| async move {
            hub.mcp_reconnect(workspace, name).await
        })
    }

    /// Turns server `name` of `workspace` on or off (stored per workspace); answers its state.
    ///
    /// # Errors
    ///
    /// As [`open_workspace`](Self::open_workspace).
    pub fn mcp_set_enabled(
        &self,
        workspace: PathBuf,
        name: String,
        enabled: bool,
        on_done: impl FnOnce(Result<serde_json::Value>) + Send + 'static,
    ) -> Result<()> {
        self.on_sessions(on_done, move |hub| async move {
            hub.mcp_set_enabled(workspace, name, enabled).await
        })
    }

    /// Adds server `name` to `workspace`'s configuration in `scope` (`user` or
    /// `projectLocal`); answers the workspace's status (`McpStatus`).
    ///
    /// # Errors
    ///
    /// As [`open_workspace`](Self::open_workspace).
    pub fn mcp_add_server(
        &self,
        workspace: PathBuf,
        scope: String,
        name: String,
        definition: String,
        on_done: impl FnOnce(Result<serde_json::Value>) + Send + 'static,
    ) -> Result<()> {
        self.on_sessions(on_done, move |hub| async move {
            hub.mcp_add_server(workspace, scope, name, definition).await
        })
    }

    /// Signs in to OAuth server `name` of `workspace`; steps on `core/login`, answered with
    /// `answer_login`. Resolves with the server's state and the sign-in's `loginId`.
    ///
    /// # Errors
    ///
    /// As [`open_workspace`](Self::open_workspace).
    pub fn mcp_login(
        &self,
        workspace: PathBuf,
        name: String,
        on_done: impl FnOnce(Result<serde_json::Value>) + Send + 'static,
    ) -> Result<()> {
        self.on_sessions(on_done, move |hub| async move {
            hub.mcp_login(workspace, name).await
        })
    }

    /// The language servers of `workspace` with their state (`LspWorkspaceStatus`, ADR-0148).
    ///
    /// # Errors
    ///
    /// As [`open_workspace`](Self::open_workspace).
    pub fn lsp_status(
        &self,
        workspace: PathBuf,
        on_done: impl FnOnce(Result<serde_json::Value>) + Send + 'static,
    ) -> Result<()> {
        self.on_sessions(on_done, move |hub| async move {
            hub.lsp_status(workspace).await
        })
    }

    /// Restarts language server `id` of `workspace`; answers the status.
    ///
    /// # Errors
    ///
    /// As [`open_workspace`](Self::open_workspace).
    pub fn lsp_restart(
        &self,
        workspace: PathBuf,
        id: String,
        on_done: impl FnOnce(Result<serde_json::Value>) + Send + 'static,
    ) -> Result<()> {
        self.on_sessions(on_done, move |hub| async move {
            hub.lsp_restart(workspace, id).await
        })
    }

    /// Turns code intelligence (`server` absent) or one language server on or off.
    ///
    /// # Errors
    ///
    /// As [`open_workspace`](Self::open_workspace).
    pub fn lsp_set_enabled(
        &self,
        server: Option<String>,
        enabled: bool,
        on_done: impl FnOnce(Result<serde_json::Value>) + Send + 'static,
    ) -> Result<()> {
        self.on_sessions(on_done, move |hub| async move {
            hub.lsp_set_enabled(server, enabled).await
        })
    }
}
