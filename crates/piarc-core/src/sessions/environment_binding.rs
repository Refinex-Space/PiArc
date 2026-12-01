//! Session selector. Read a candidate catalog only for the workspace owned by the session.
//! Switching is an exclusive session-actor operation, serialized against a new/active turn.
use super::environments::denied;
use super::{Hub, Op, path_text};
use crate::error::Result;
use piarc_store::environments::{EnvironmentCatalog, EnvironmentOwner};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Choice {
    fingerprint: String,
    owner: EnvironmentOwner,
    environment: Option<String>,
    revision: i64,
}

impl Hub {
    pub(crate) async fn environment_choices(
        &self,
        workspace: PathBuf,
        session: Option<String>,
        preferred: Option<String>,
    ) -> Result<Value> {
        if let Some(id) = &session
            && self.live(id).is_none_or(|s| s.workspace != workspace)
        {
            return Err(denied("unknownSession"));
        }
        let listed = path_text(&workspace);
        if !self
            .ctx
            .storage
            .run(move |s| s.has_environment_owner(&listed))
            .await??
        {
            return Ok(json!({"choices":[]}));
        }
        let trusted = self.ctx.trust.state(&workspace).await.is_trusted();
        let (path, stamp) = self.ctx.environment_target(workspace).await?;
        self.ctx.storage.run(move|s|{
            let catalog=s.environment_catalog(&path,&stamp)?;
            let EnvironmentCatalog::Ready{owner:Some(owner),environments}=catalog else{return Ok(json!({"choices":[]}))};
            let binding=match &session{Some(id)=>s.session_environment(id,&owner)?,None=>s.default_environment(&owner)?};
            let selected=if session.is_none(){preferred.or(binding.environment.clone())}else{binding.environment.clone()};
            let mut resources=Vec::new();
            if trusted && let Some(e)=environments.iter().find(|e|Some(&e.id)==selected.as_ref() && e.fields.enabled) {
                let scope=piarc_store::environment_resources::ResourceScope{path:&path,identity:&stamp,owner:&owner,environment:&e.id,revision:e.revision};
                if let Some(rows)=s.resources(&scope)? {
                    resources=rows.iter().filter(|r|r.fields.enabled && r.fields.agent_access && (r.secret_id.is_some() || r.kind=="custom")).map(|r|json!({"id":r.id,"alias":r.fields.alias,"resourceType":r.kind,"environment":e.id})).collect();
                }
            }
            let choices:Vec<_>=environments.into_iter().filter(|e|e.fields.enabled).map(|e|json!({"id":e.id,"name":e.fields.name,"kind":e.fields.kind,"revision":e.revision})).collect();
            Ok(json!({"choices":choices,"owner":owner,"fingerprint":stamp,"selected":binding.environment,"revision":binding.revision,"resources":resources}))
        }).await?
    }

    pub(crate) async fn select_environment(
        &self,
        session: String,
        choice: Choice,
    ) -> Result<Value> {
        let handle = self
            .live(&session)
            .ok_or_else(|| denied("unknownSession"))?;
        if self.ctx.trust.state(&handle.workspace).await != piarc_config::TrustState::Trusted {
            return Err(denied("UntrustedWorkspace"));
        }
        handle
            .op(Op::Environment {
                fingerprint: choice.fingerprint,
                owner: choice.owner,
                revision: choice.revision,
                environment: choice.environment,
            })
            .await
    }
}
