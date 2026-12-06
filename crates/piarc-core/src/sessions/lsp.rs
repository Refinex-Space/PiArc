//! The settings window's code intelligence page (ADR-0148): a workspace's language servers,
//! restarting one, and turning code intelligence or one server on or off (user-level `lsp`
//! setting: server commands are executables, so projects cannot configure them).

use std::path::PathBuf;

use serde_json::Value;

use super::{Hub, canonical_dir};
use crate::error::{Error, Result};

impl Hub {
    /// The language servers of `workspace` with their state (`LspWorkspaceStatus`).
    pub async fn lsp_status(&self, workspace: PathBuf) -> Result<Value> {
        let workspace = canonical_dir(workspace, "workspace").await?;
        let status = self.ctx.tool_io.lsp_refresh(&workspace).await;
        serde_json::to_value(status).map_err(|e| Error::Internal {
            reason: format!("encoding the code intelligence status failed: {e}"),
        })
    }

    /// Stops server `id` of `workspace` and forgets its failures; it starts again on the next
    /// query. Answers the status.
    pub async fn lsp_restart(&self, workspace: PathBuf, id: String) -> Result<Value> {
        let workspace = canonical_dir(workspace, "workspace").await?;
        self.ctx.tool_io.lsp_restart(&workspace, &id).await;
        self.lsp_status(workspace).await
    }

    /// Turns code intelligence (`server` absent) or one server on or off in the user's
    /// settings.
    pub async fn lsp_set_enabled(&self, server: Option<String>, enabled: bool) -> Result<Value> {
        let pointer = match &server {
            None => "/lsp/enabled".to_owned(),
            Some(id) if valid_id(id) => format!("/lsp/servers/{id}/enabled"),
            Some(_) => {
                return Err(Error::InvalidArgument {
                    field: "server",
                    reason: "a server id of letters, digits, '-', '_' and '.'".into(),
                });
            }
        };
        let data = self.ctx.storage.dirs().data().to_owned();
        let managed = self.ctx.storage.dirs().managed().clone();
        tokio::task::spawn_blocking(move || {
            crate::client_settings::write_user_value(
                &data,
                &managed,
                &pointer,
                Some(Value::Bool(enabled)),
            )
        })
        .await
        .map_err(|e| Error::Internal {
            reason: format!("writing the code intelligence setting failed: {e}"),
        })??;
        Ok(Value::Null)
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
}
