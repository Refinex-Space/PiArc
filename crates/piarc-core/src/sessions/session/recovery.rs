//! An uncertainty latch for lost inputs. The live Host alone deduplicates ordinary inputs.
use super::{CallRecord, Op, Request, SessionActor};
use crate::error::{Error, Result};
use piarc_protocol::recovery::{Delivery, RecoveryAction, RecoveryDecision, RecoveryReason};
use piarc_protocol::{ErrorKind, ErrorObject};
use serde_json::{Value, json};

impl Request {
    pub(super) async fn run(&self, op: Op) -> Result<Value> {
        if let Op::Prompt(input) | Op::Steer(input) | Op::FollowUp(input) = &op
            && let Some(key) = &input.request_id
            && let Some(answer) = self.reconcile_input(key).await?
        {
            return Ok(answer);
        }
        self.run_once(op).await
    }

    pub(super) async fn reconcile_input(&self, key: &str) -> Result<Option<Value>> {
        let (id, k) = (self.id.0.clone(), key.to_owned());
        let Some((turn, uncertain)) = self.storage.run(move |s| s.effect_input(&id, &k)).await??
        else {
            return Ok(None);
        };
        if !uncertain
            && let Some(turn) = &turn
            && let Some(host) = self.ws.peek().await
            && host.calls().iter().any(|c| {
                c.session_id.as_deref() == Some(self.id.0.as_str())
                    && c.request_key.as_deref() == Some(key)
                    && c.turn_id.as_ref() == Some(turn)
            })
        {
            return Ok(Some(json!({"turnId":turn})));
        }
        let mut error = ErrorObject::new(
            ErrorKind::Uncertain,
            "The original input lost its connection. Inspect the recorded turn and tool outcomes before starting a new one.",
            false,
        );
        error.data.details = Some(
            json!({"turnId":turn,"recovery":RecoveryDecision::new(Delivery::Unknown,RecoveryReason::ReceiptLost,RecoveryAction::VerifyWithUser)}),
        );
        Err(Error::feature(&error))
    }
}

impl SessionActor {
    pub(super) async fn retain_uncertain(&mut self, call: &CallRecord) {
        if call.method != "session/prompt" {
            return;
        }
        if let Some(key) = &call.request_key {
            let (id, key, turn) = (self.id.clone(), key.clone(), call.turn_id.clone());
            if let Err(error) = self
                .ctx
                .storage
                .run(move |s| s.track_effect_input(&id, &key, turn.as_deref(), true))
                .await
                .and_then(|r| Ok(r?))
            {
                self.fail(error.to_string());
            }
        }
    }

    pub(super) async fn end_recovery_tracking(&mut self, turn: &str) {
        let (id, turn) = (self.id.clone(), turn.to_owned());
        if let Err(error) = self
            .ctx
            .storage
            .run(move |s| s.finish_effect_input(&id, &turn))
            .await
            .and_then(|r| Ok(r?))
        {
            self.fail(error.to_string());
        }
    }
}
