//! Environment settings, restricted to the trusted client. None of these commands is AHP.
use super::CoreRuntime;
use crate::error::{Error, Result};
use serde_json::Value;
use std::path::PathBuf;

fn input<T: serde::de::DeserializeOwned>(text: &str) -> Result<T> {
    if text.len() > 128 * 1024 {
        return Err(Error::InvalidArgument {
            field: "environment",
            reason: "invalidRequest".into(),
        });
    }
    serde_json::from_str(text).map_err(|_| Error::InvalidArgument {
        field: "environment",
        reason: "invalidRequest".into(),
    })
}
impl CoreRuntime {
    /// The current directory's environment catalog and identity for a subsequent edit.
    ///
    /// # Errors
    /// An unknown or unavailable workspace, database failure or shutdown.
    pub fn environment_catalog(
        &self,
        workspace: PathBuf,
        done: impl FnOnce(Result<Value>) + Send + 'static,
    ) -> Result<()> {
        self.on_sessions(done, move |hub| async move {
            hub.environment_catalog(workspace).await
        })
    }

    /// Suspended environment owners for the native reassociation workflow.
    ///
    /// # Errors
    /// Database failure or shutdown.
    pub fn detached_environment_owners(
        &self,
        done: impl FnOnce(Result<Value>) + Send + 'static,
    ) -> Result<()> {
        self.on_sessions(done, move |hub| async move {
            hub.detached_environment_owners().await
        })
    }

    /// Apply one reviewed metadata change against the directory and catalog revision.
    ///
    /// # Errors
    /// Invalid, conflicting or stale input, storage failure or shutdown.
    pub fn edit_environment(
        &self,
        workspace: PathBuf,
        input: &str,
        done: impl FnOnce(Result<Value>) + Send + 'static,
    ) -> Result<()> {
        let request = serde_json::from_str(input).map_err(|_| Error::InvalidArgument {
            field: "environment",
            reason: "invalidEnvironment".into(),
        })?;
        self.on_sessions(done, move |hub| async move {
            hub.edit_environment(workspace, request).await
        })
    }

    /// Read non-secret resource settings after validating the workspace association.
    ///
    /// # Errors
    /// Invalid workspace, stale settings or storage error.
    pub fn environment_resources(
        &self,
        target: &str,
        done: impl FnOnce(Result<Value>) + Send + 'static,
    ) -> Result<()> {
        let target = input(target)?;
        self.on_sessions(done, move |hub| async move {
            hub.environment_context().resource_list(target).await
        })
    }
    /// Apply a reviewed metadata edit.
    ///
    /// # Errors
    /// Invalid or stale input, or a storage failure.
    pub fn edit_environment_resource(
        &self,
        target: &str,
        edit: &str,
        done: impl FnOnce(Result<Value>) + Send + 'static,
    ) -> Result<()> {
        let target = input(target)?;
        let edit = input(edit)?;
        self.on_sessions(done, move |hub| async move {
            hub.environment_context().edit_resource(target, edit).await
        })
    }
    /// Replace or clear the credential for an exact resource revision. This has no getter.
    ///
    /// # Errors
    /// Stale association or resource, vault or storage failure.
    pub fn replace_resource_secret(
        &self,
        target: &str,
        id: String,
        revision: i64,
        password: Option<String>,
        done: impl FnOnce(Result<Value>) + Send + 'static,
    ) -> Result<()> {
        let password = password.map(zeroize::Zeroizing::new);
        let target = input(target)?;
        self.on_sessions(done, move |hub| async move {
            hub.environment_context()
                .replace_resource_secret(target, id, revision, password)
                .await
        })
    }
    /// Resolve the exact resource for a native test-connection confirmation.
    ///
    /// # Errors
    /// Stale association, invalid target or name resolution failure.
    pub fn resolve_environment_resource(
        &self,
        target: &str,
        id: String,
        revision: i64,
        done: impl FnOnce(Result<Value>) + Send + 'static,
    ) -> Result<()> {
        let target = input(target)?;
        self.on_sessions(done, move |hub| async move {
            Ok(serde_json::json!(
                hub.environment_context()
                    .resolve_resource(&target, &id, revision)
                    .await?
            ))
        })
    }
    /// Test a configuration at precisely the addresses approved by the native dialog.
    ///
    /// # Errors
    /// Stale revision or addresses, missing credentials, vault failure or denied operation.
    pub fn check_environment_resource(
        &self,
        target: &str,
        id: String,
        revision: i64,
        addresses: &str,
        done: impl FnOnce(Result<Value>) + Send + 'static,
    ) -> Result<()> {
        let target = input(target)?;
        let addresses = input(addresses)?;
        self.on_sessions(done, move |hub| async move {
            hub.environment_context()
                .check_resource(target, id, revision, addresses)
                .await
        })
    }

    /// Selectable environments for the caller's workspace and optional live session.
    ///
    /// # Errors
    /// Stale workspace, invalid session or database failure.
    pub fn environment_choices(
        &self,
        workspace: PathBuf,
        session: Option<String>,
        preferred: Option<String>,
        done: impl FnOnce(Result<Value>) + Send + 'static,
    ) -> Result<()> {
        self.on_sessions(done, move |hub| async move {
            hub.environment_choices(workspace, session, preferred).await
        })
    }
    /// Apply the explicit selection as an exclusive session operation.
    ///
    /// # Errors
    /// Busy session, stale binding or untrusted project.
    pub fn select_environment(
        &self,
        session: String,
        choice: &str,
        done: impl FnOnce(Result<Value>) + Send + 'static,
    ) -> Result<()> {
        let choice = input(choice)?;
        self.on_sessions(done, move |hub| async move {
            hub.select_environment(session, choice).await
        })
    }

    /// Trusted main process: fetch the current card before showing native details.
    ///
    /// # Errors
    /// Unknown session or malformed answer.
    pub fn environment_approval(
        &self,
        answer: &str,
        confirmed: bool,
        done: impl FnOnce(Result<Value>) + Send + 'static,
    ) -> Result<()> {
        let answer = input(answer)?;
        self.on_sessions(done, move |hub| async move {
            let io = &hub.environment_context().tool_io;
            if confirmed {
                io.answer_with_native_environment(answer, true)
                    .await
                    .map_err(|e| Error::feature(&e))
            } else {
                io.environment_approval(&answer)
                    .map_err(|e| Error::feature(&e))
            }
        })
    }

    /// Seed a fixed synthetic password for the isolated desktop test vault.
    ///
    /// # Errors
    /// Refused outside a test vault or when the resource revision is stale.
    #[cfg(feature = "testing")]
    pub fn fixture_environment_password(
        &self,
        target: &str,
        id: String,
        revision: i64,
        done: impl FnOnce(Result<Value>) + Send + 'static,
    ) -> Result<()> {
        if !self
            .services()?
            .sessions
            .environment_context()
            .secrets
            .has_test_key()
        {
            return Err(Error::InvalidArgument {
                field: "testVault",
                reason: "isolated test vault required".into(),
            });
        }
        self.replace_resource_secret(
            target,
            id,
            revision,
            Some("PIARC_SYNTHETIC_RESOURCE_FIXTURE".into()),
            done,
        )
    }
}
