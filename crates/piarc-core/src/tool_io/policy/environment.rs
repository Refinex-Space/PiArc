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
pub(super) fn native_card(tool: &str) -> bool {
    matches!(tool, TOOL | "ComputerControl" | "MediaGeneration")
}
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
                native_card(&c.tool)
                    && c.request_id == answer.request_id
                    && c.revision == answer.revision
                    && c.connection_epoch == answer.connection_epoch
            })
            .map_or(Value::Null, |c| {
                let detail = c.command.as_deref().map(|summary| {
                    if c.tool == "ComputerControl" {
                        self.computer.dialog_detail(&answer.session_id, summary)
                    } else {
                        summary.to_owned()
                    }
                });
                serde_json::json!({"detail":detail,"environment":c.cwd,"tool":c.tool})
            }))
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
        self.ask_native_operation(id, operation_id, (TOOL, environment), detail, peer, cancel)
            .await
    }

    pub(crate) async fn ask_native_operation(
        &self,
        id: &str,
        operation_id: &str,
        target: (&str, &str),
        detail: String,
        peer: &Peer,
        cancel: &CancellationToken,
    ) -> Result<(), ErrorObject> {
        let (tool, environment) = target;
        let s = self.session(id)?;
        let services = self.services()?;
        let card = ApprovalRequest {
            request_id: native_request_id(tool, operation_id)?,
            session_id: id.into(),
            revision: 1,
            connection_epoch: peer.epoch(),
            tool: tool.into(),
            kind: ApprovalKind::Command,
            command: Some(detail),
            cwd: Some(environment.into()),
            path: None,
            diff: None,
            files: Vec::new(),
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

fn native_request_id(tool: &str, operation_id: &str) -> Result<String, ErrorObject> {
    if tool == "ComputerControl" {
        crate::sessions::new_session_id().map_err(|e| e.to_error_object())
    } else {
        Ok(operation_id.to_owned())
    }
}

#[cfg(test)]
mod computer_tests {
    use super::*;

    #[test]
    fn computer_approval_ids_match_the_native_dialog_contract() {
        let id = native_request_id("ComputerControl", "computer-read-call_1").unwrap();
        assert_eq!(id.len(), 36);
        for (i, b) in id.bytes().enumerate() {
            assert!(match i {
                8 | 13 | 18 | 23 => b == b'-',
                14 => b == b'4',
                19 => b"89ab".contains(&b),
                _ => b.is_ascii_hexdigit() && !b.is_ascii_uppercase(),
            });
        }
        assert_ne!(
            id,
            native_request_id("ComputerControl", "computer-read-call_1").unwrap()
        );
        assert_eq!(
            native_request_id(TOOL, "existing-operation-id").unwrap(),
            "existing-operation-id"
        );
    }
}
