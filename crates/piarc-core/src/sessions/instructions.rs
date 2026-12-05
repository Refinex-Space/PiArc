//! The settings window's "Instructions" page (ADR-0145): PiArc's global instructions,
//! `AGENTS.md` in the data directory, read and saved through [`crate::global_instructions`] on
//! the blocking pool. Running sessions see a saved file on their next turn, as with any memory
//! file.

use serde_json::Value;

use super::Hub;
use crate::error::{Error, Result};
use crate::global_instructions;

async fn blocking(
    work: impl FnOnce() -> Result<global_instructions::View> + Send + 'static,
) -> Result<Value> {
    let view = tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| Error::Internal {
            reason: format!("an instructions task failed: {e}"),
        })??;
    serde_json::to_value(view).map_err(|e| Error::Internal {
        reason: e.to_string(),
    })
}

impl Hub {
    /// PiArc's global instructions: `{ path, exists, content, hash }`.
    ///
    /// # Errors
    ///
    /// The file is too large or cannot be read.
    pub async fn pi_instructions(&self) -> Result<Value> {
        let data = self.ctx.storage.dirs().data().to_owned();
        blocking(move || global_instructions::view(&data)).await
    }

    /// Saves PiArc's global instructions over the version `base` names; answers the new view.
    ///
    /// # Errors
    ///
    /// As [`global_instructions::save`].
    pub async fn save_pi_instructions(
        &self,
        content: String,
        base: Option<String>,
    ) -> Result<Value> {
        let data = self.ctx.storage.dirs().data().to_owned();
        blocking(move || global_instructions::save(&data, &content, base.as_deref())).await
    }
}
