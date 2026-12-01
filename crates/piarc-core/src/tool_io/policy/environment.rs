//! Every environment write needs one native decision, regardless of mode or hook outcome.
//! The local card uses the existing ledger and watches the exact Host connection.
use super::waits::{post_local_card, withdraw_local_card};
use super::{ToolIo, denied, lock};
use piarc_host::Peer;
use piarc_protocol::policy::{
    ApprovalAnswer, ApprovalDecision, ApprovalKind, ApprovalRequest, PermissionMode,
};
use piarc_protocol::{ErrorKind, ErrorObject};
use serde_json::Value;
use std::time::Duration;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

pub(crate) const TOOL: &str = "EnvironmentChange";
impl ToolIo {
    pub(crate) async fn initialize_environment_binding(
        &self,
        id: String,
        workspace: std::path::PathBuf,
    ) -> crate::Result<()> {
        if let Some(services) = &self.policy {
            services
                .storage
                .run(move |s| {
                    s.initialize_environment_binding(
                        &id,
                        &crate::sessions::path_text(&workspace),
                        crate::storage::now_ms(),
                    )
                })
                .await??;
        }
        Ok(())
    }

    pub(crate) fn environment_mode(&self, id: &str) -> Result<PermissionMode, ErrorObject> {
        let session = self.session(id)?;
        let mode = lock(&session.policy).mode();
        Ok(mode)
    }

    pub(crate) fn environment_approval(
        &self,
        answer: &ApprovalAnswer,
    ) -> Result<Value, ErrorObject> {
        let session = self.session(&answer.session_id)?;
        let state = lock(&session.policy);
        Ok(state
            .ledger
            .pending()
            .find(|c| {
                c.tool == TOOL
                    && c.request_id == answer.request_id
                    && c.revision == answer.revision
                    && c.connection_epoch == answer.connection_epoch
            })
            .map_or(
                Value::Null,
                |c| serde_json::json!({"detail":c.command,"environment":c.cwd}),
            ))
    }

    pub(crate) async fn ask_environment(
        &self,
        id: &str,
        operation_id: &str,
        environment: &str,
        detail: String,
        peer: &Peer,
        cancel: &CancellationToken,
    ) -> Result<(), ErrorObject> {
        let s = self.session(id)?;
        let services = self.services()?;
        let card = ApprovalRequest {
            request_id: operation_id.into(),
            session_id: id.into(),
            revision: 1,
            connection_epoch: peer.epoch(),
            tool: TOOL.into(),
            kind: ApprovalKind::Command,
            command: Some(detail),
            cwd: Some(environment.into()),
            path: None,
            diff: None,
            rules: Vec::new(),
            directory: None,
            protected_path: Some(true),
            plan: None,
            questions: Vec::new(),
            subagent: None,
            sandbox: None,
            domain: None,
            site: None,
            notification_allow: false,
            review: None,
            elicitation: None,
        };
        let (tx, rx) = oneshot::channel();
        if !post_local_card(&s, services, &card, tx) {
            return Err(denied("ApprovalDenied"));
        }
        let result = tokio::select! {biased;
            ()=peer.closed()=>Err(denied("Cancelled")),
            ()=cancel.cancelled()=>Err(denied("Cancelled")),
            result=tokio::time::timeout(Duration::from_secs(120),rx)=>match result{
               Ok(Ok((answer,ack)))=>{let _=ack.send(Ok(()));if answer.decision==ApprovalDecision::AllowOnce{Ok(())}else{Err(denied("ApprovalDenied"))}},
               Ok(Err(_))=>Err(denied("Cancelled")),
               Err(_)=>Err(ErrorObject::new(ErrorKind::Timeout,"ApprovalExpired",false))
            }
        };
        withdraw_local_card(&s, services, &card);
        result
    }
}
