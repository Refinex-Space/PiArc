//! Trusted settings commands for the environment catalog (ADR-0118). A path names an
//! already-listed workspace; it cannot grant access to another project's environment.
use std::path::{Path, PathBuf};

use crate::environment_identity::fingerprint;
use piarc_store::environments::{
    CatalogOutcome, EnvironmentEdit, EnvironmentFields, EnvironmentOwner,
};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{Hub, new_session_id};
use crate::error::{Error, Result};
use crate::storage::now_ms;

pub(crate) fn denied(reason: &'static str) -> Error {
    Error::Feature {
        kind: piarc_protocol::ErrorKind::PermissionDenied,
        message: reason.into(),
        retryable: false,
        details: Some(json!({"reason":reason}).to_string()),
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Edit {
    Create {
        fields: EnvironmentFields,
    },
    Update {
        id: String,
        revision: i64,
        fields: EnvironmentFields,
    },
    Delete {
        id: String,
        revision: i64,
    },
    Reassociate {
        source: EnvironmentOwner,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ReviewedEdit {
    fingerprint: String,
    owner: Option<EnvironmentOwner>,
    edit: Edit,
}

impl super::Ctx {
    /// Restrict filesystem inspection to a listed workspace, then capture its current identity.
    pub(super) async fn environment_target(&self, path: PathBuf) -> Result<(String, String)> {
        let path = path
            .to_str()
            .filter(|p| path.is_absolute() && p.len() <= 4096)
            .ok_or_else(|| denied("unknownWorkspace"))?
            .to_owned();
        self.storage
            .run(move |store| {
                if !store.workspaces()?.iter().any(|w| w.path == path) {
                    return Err(denied("unknownWorkspace"));
                }
                match fingerprint(Path::new(&path)) {
                    Ok(fingerprint) => Ok((path, fingerprint)),
                    Err(error) => {
                        store.suspend_environment_owner(&path)?;
                        Err(error)
                    }
                }
            })
            .await?
    }
}

impl Hub {
    pub(crate) async fn environment_catalog(&self, path: PathBuf) -> Result<Value> {
        let (path, identity) = self.ctx.environment_target(path).await?;
        self.ctx
            .storage
            .run(move |s| {
                let catalog = s.environment_catalog(&path, &identity)?;
                Ok(json!({"catalog":catalog, "fingerprint":identity}))
            })
            .await?
    }

    pub(crate) async fn detached_environment_owners(&self) -> Result<Value> {
        let records = self
            .ctx
            .storage
            .run(|s| s.detached_environment_owners())
            .await??;
        Ok(json!(
            records
                .into_iter()
                .map(|(path, owner)| json!({"path":path,"owner":owner}))
                .collect::<Vec<_>>()
        ))
    }

    pub(crate) async fn edit_environment(
        &self,
        path: PathBuf,
        request: ReviewedEdit,
    ) -> Result<Value> {
        let _writer = self.ctx.environment_writer.lock().await;
        let discard = matches!(request.edit, Edit::Delete { .. });
        let (path, identity) = self.ctx.environment_target(path).await?;
        if identity != request.fingerprint {
            return Err(denied("workspaceIdentityChanged"));
        }
        self.ctx
            .storage
            .run(move |s| {
                if fingerprint(Path::new(&path)).ok().as_ref() != Some(&identity) {
                    s.suspend_environment_owner(&path)?;
                    return Err(denied("workspaceIdentityChanged"));
                }
                let new_id = new_session_id()?;
                let edit = match request.edit {
                    Edit::Create { ref fields } => EnvironmentEdit::Create {
                        id: &new_id,
                        fields,
                    },
                    Edit::Update {
                        ref id,
                        revision,
                        ref fields,
                    } => EnvironmentEdit::Update {
                        id,
                        revision,
                        fields,
                    },
                    Edit::Delete { ref id, revision } => EnvironmentEdit::Delete { id, revision },
                    Edit::Reassociate { ref source } => {
                        return if s.reassociate_environment_owner(source, &path, &identity)? {
                            Ok(Value::Null)
                        } else {
                            Err(denied("configChanged"))
                        };
                    }
                };
                let result = s.edit_environment(
                    &path,
                    &identity,
                    request.owner.as_ref(),
                    &new_session_id()?,
                    edit,
                    now_ms(),
                )?;
                match result {
                    CatalogOutcome::Saved => Ok(Value::Null),
                    CatalogOutcome::WorkspaceUnavailable => Err(denied("workspaceIdentityChanged")),
                    CatalogOutcome::Stale => Err(denied("configChanged")),
                    CatalogOutcome::Invalid | CatalogOutcome::Full | CatalogOutcome::Duplicate => {
                        Err(Error::InvalidArgument {
                            field: "environment",
                            reason: match result {
                                CatalogOutcome::Full => "environmentLimit",
                                CatalogOutcome::Duplicate => "duplicateName",
                                _ => "invalidEnvironment",
                            }
                            .into(),
                        })
                    }
                }
            })
            .await??;
        if discard {
            self.ctx.reclaim_environment_secrets().await?;
        }
        Ok(Value::Null)
    }
}
