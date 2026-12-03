//! Recovery observes an operation at its owner. Only the initial local Read probe is retried.
use super::{SessionIo, ToolIo, answer, files, lock};
use piarc_fs::Scope;
use piarc_host::Peer;
use piarc_protocol::fs::FsStatParams;
use piarc_protocol::recovery::{
    Delivery, RecoveryAction as Action, RecoveryDecision as Decision, RecoveryReason as Reason,
};
use piarc_protocol::{ErrorKind, ErrorObject};
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

const READ_BACKOFF: [Duration; 2] = [Duration::from_millis(25), Duration::from_millis(50)];
const READ_DEADLINE: Duration = Duration::from_millis(250);

pub(super) fn digest(bytes: &[u8]) -> String {
    piarc_checkpoint::to_hex(&piarc_checkpoint::hash_of(bytes))
}

pub(super) fn failure(kind: ErrorKind, message: &str, decision: &Decision) -> ErrorObject {
    let mut error = ErrorObject::new(kind, message, false);
    error.data.details = Some(json!({"recovery":decision}));
    error
}

impl ToolIo {
    async fn stat_once(
        &self,
        session: &Arc<SessionIo>,
        scope: &Scope,
        p: &FsStatParams,
    ) -> Result<Value, ErrorObject> {
        let (scope, s, p, observer) = (
            scope.clone(),
            Arc::clone(session),
            p.clone(),
            self.config.observer.clone(),
        );
        answer(move || {
            if p.complete_read != Some(true)
                && let Some(origin) = &p.origin
                && let Some(error) = observer.and_then(|o| o.stat_error(&origin.tool_call_id))
            {
                return Err(piarc_fs::Error::io(Path::new(&p.path), error.into()).to_error_object());
            }
            files::stat(&scope, &s, &p)
        })
        .await
    }

    pub(super) async fn probe_stat(
        &self,
        session: &Arc<SessionIo>,
        scope: Scope,
        p: &FsStatParams,
        peer: &Peer,
    ) -> Result<Value, ErrorObject> {
        if p.read.is_none()
            || p.complete_read == Some(true)
            || p.origin.as_ref().is_none_or(|o| o.tool != "Read")
        {
            return self.stat_once(session, &scope, p).await;
        }
        let clock = &self.config.clock;
        let started = clock.now();
        let cancel = lock(&session.policy).generation.clone();
        let input_id = digest(json!([p.path, p.read]).to_string().as_bytes());
        let mut decision =
            Decision::new(Delivery::ResultKnown, Reason::Recovered, Action::UseResult);
        decision.input_id = Some(input_id.clone());
        // Only re-observe cheap metadata after an exhausted call or when recording its stop.
        if let Some(prior) = self.prior_stop(&p.session_id.0, input_id.clone()).await? {
            let condition = file_condition(&scope, &p.path, &input_id).await?;
            if prior.input_id.as_ref() == Some(&condition) {
                return Err(failure(
                    ErrorKind::IoError,
                    "The read already exhausted its bounded retries with the same observed file. Stop and wait for changed input.",
                    &prior,
                ));
            }
        }
        for attempt in 0..=READ_BACKOFF.len() {
            if cancel.is_cancelled() || peer.is_closed() {
                return Err(cancelled());
            }
            match self.stat_once(session, &scope, p).await {
                Ok(mut result) => {
                    if attempt != 0 {
                        decision.attempts = Some(u8::try_from(attempt + 1).unwrap_or(u8::MAX));
                        result["recovery"] = json!(decision);
                    }
                    return Ok(result);
                }
                Err(error) => {
                    let Some(code) = transient_code(&error) else {
                        return Err(error);
                    };
                    decision.last_code = Some(code.to_owned());
                    decision.attempts = Some(u8::try_from(attempt + 1).unwrap_or(u8::MAX));
                    let Some(delay) = READ_BACKOFF
                        .get(attempt)
                        .filter(|d| clock.now().duration_since(started) + **d <= READ_DEADLINE)
                    else {
                        break;
                    };
                    let before_wait = clock.now();
                    tokio::select! {
                        biased;
                        () = cancel.cancelled() => return Err(cancelled()),
                        () = peer.closed() => return Err(cancelled()),
                        () = clock.sleep(*delay) => {}
                    }
                    decision.waited_ms = Some(
                        decision.waited_ms.unwrap_or(0).saturating_add(
                            u64::try_from(clock.now().duration_since(before_wait).as_millis())
                                .unwrap_or(u64::MAX),
                        ),
                    );
                    if clock.now().duration_since(started) > READ_DEADLINE {
                        break;
                    }
                }
            }
        }
        decision.reason = Reason::NoProgress;
        decision.action = Action::Stop;
        decision.input_id = Some(file_condition(&scope, &p.path, &input_id).await?);
        self.save_stops(session, &p.session_id.0, vec![input_id], decision.clone())
            .await?;
        Err(failure(
            ErrorKind::IoError,
            "The same local read probe is still busy. Wait for a change to the file or its availability before trying again.",
            &decision,
        ))
    }
}

fn transient_code(error: &ErrorObject) -> Option<&str> {
    let code = error.data.details.as_ref()?.get("code")?.as_str()?;
    (error.data.kind == ErrorKind::IoError && matches!(code, "EINTR" | "EAGAIN" | "EBUSY"))
        .then_some(code)
}

async fn file_condition(scope: &Scope, path: &str, input_id: &str) -> Result<String, ErrorObject> {
    let (scope, path) = (scope.clone(), path.to_owned());
    // An unavailable stat is an unknown condition; it cannot show a change on a later call.
    let stamp = tokio::task::spawn_blocking(move || {
        piarc_fs::stat(&scope, &path, false)
            .ok()
            .map(|s| (s.modified_ms, s.size))
    })
    .await
    .map_err(|e| ErrorObject::new(ErrorKind::InternalError, e.to_string(), false))?;
    Ok(digest(json!([input_id, stamp]).to_string().as_bytes()))
}

fn cancelled() -> ErrorObject {
    failure(
        ErrorKind::Cancelled,
        "The read probe was cancelled.",
        &Decision::new(Delivery::ResultKnown, Reason::Cancelled, Action::Stop),
    )
}

impl ToolIo {
    pub(super) fn observed_delivery(
        &self,
        fact: Option<&piarc_protocol::verification::VerificationEvidence>,
    ) -> Decision {
        use piarc_protocol::verification::VerificationStatus as Status;
        let Some(fact) = fact else {
            return Decision::new(
                Delivery::Unknown,
                Reason::ReceiptLost,
                Action::VerifyWithUser,
            );
        };
        let mut status = fact.status;
        let mut exit = fact.exit_code;
        if let Some((kind, state, code)) = fact
            .task_id
            .as_ref()
            .and_then(|id| self.tasks.observed(&fact.session_id, id))
        {
            use piarc_protocol::tasks::{TaskKind, TaskStatus};
            status = match state {
                TaskStatus::Completed | TaskStatus::Failed if kind == TaskKind::Terminal => {
                    Status::Unknown
                }
                TaskStatus::Running => Status::Running,
                TaskStatus::Completed => Status::Succeeded,
                TaskStatus::Failed => Status::Failed,
                TaskStatus::Killed | TaskStatus::Interrupted => Status::Interrupted,
            };
            exit = if kind != TaskKind::Terminal || state == TaskStatus::Running {
                code
            } else {
                None
            };
        }
        let (delivery, action) = match status {
            Status::Running if fact.task_id.is_some() => (Delivery::Dispatched, Action::QueryTask),
            Status::Running | Status::Unknown | Status::Interrupted => {
                let delivery = if fact.task_id.is_some() || exit.is_some() || fact.signal.is_some()
                {
                    Delivery::Dispatched
                } else {
                    Delivery::Unknown
                };
                (delivery, Action::VerifyWithUser)
            }
            Status::NotRun
                if fact.kind == piarc_protocol::verification::VerificationKind::Command =>
            {
                (Delivery::NotDispatched, Action::ChangeInput)
            }
            Status::Failed => (Delivery::ResultKnown, Action::ChangeInput),
            Status::WaitingForUser => (Delivery::ResultKnown, Action::VerifyWithUser),
            Status::Succeeded | Status::NotRun => (Delivery::ResultKnown, Action::UseResult),
        };
        let mut decision = Decision::new(delivery, Reason::RecordedAttempt, action);
        decision.attempt_id = Some(fact.attempt_id.clone());
        decision.task_id = fact.task_id.clone();
        decision.exit_code = exit;
        decision.status = Some(status);
        decision
    }

    pub(super) async fn recover_call(
        &self,
        p: piarc_protocol::session::PolicyRecoverParams,
    ) -> Result<Value, ErrorObject> {
        let id = &p.session_id.0;
        let session = self.session(id)?;
        let expired = self.recover(id, &p.tool_call_id)?;
        if expired.get("reason").is_some() {
            return Ok(
                json!({"reason":expired["reason"],"recovery":Decision::new(Delivery::NotDispatched,Reason::PendingApprovalExpired,Action::Stop)}),
            );
        }
        if p.kind.is_none()
            && let Some(turn) = p.turn_id.as_deref()
            && let Some(job) = self.media_by_call(id, turn, &p.tool_call_id).await?
        {
            let phase = job.state["phase"].as_str().unwrap_or("submissionUnknown");
            let (delivery, action) = match phase {
                "submitting" | "submissionUnknown" => (Delivery::Unknown, Action::VerifyWithUser),
                "completed" | "failed" | "cancelled" => (Delivery::ResultKnown, Action::UseResult),
                _ => (Delivery::Dispatched, Action::QueryTask),
            };
            let mut decision = Decision::new(delivery, Reason::RecordedAttempt, action);
            decision.task_id = Some(job.id.clone());
            return Ok(
                json!({"reason":format!("Media task {} is {phase}. Inspect its existing receipt before any new submission.",job.id),"recovery":decision}),
            );
        }
        let (Some(turn), Some(kind), Some(target)) = (p.turn_id, p.kind, p.target_digest) else {
            return Ok(expired);
        };
        let services = self.services()?;
        let owner = session
            .subagent
            .as_ref()
            .map_or(id.clone(), |link| link.root_id.clone());
        let id = id.clone();
        let fact = services
            .storage
            .run(move |s| s.verification_for_call(&owner, &id, &turn, &p.tool_call_id))
            .await
            .map_err(|e| e.to_error_object())?
            .map_err(|e| e.to_error_object())?
            .filter(|f| f.kind == kind && f.target_digest == target);
        let decision = self.observed_delivery(fact.as_ref());
        Ok(json!({"recovery":decision}))
    }
}

impl ToolIo {
    /// Only a Core-dispatched action needs a provisional input link across a cold exit.
    pub(super) async fn track_effect(&self, session: &str, peer: &Peer) -> Result<(), ErrorObject> {
        let Some(call) = peer.owning_prompt() else {
            return Ok(());
        };
        if call.session_id.as_deref() != Some(session) {
            return Ok(());
        }
        if let (Some(key), Some(services)) = (&call.request_key, &self.policy) {
            let (id, key, turn) = (session.to_owned(), key.clone(), call.turn_id.clone());
            services
                .storage
                .run(move |s| s.track_effect_input(&id, &key, turn.as_deref(), false))
                .await
                .map_err(|e| e.to_error_object())?
                .map_err(|e| e.to_error_object())?;
        }
        Ok(())
    }
}

pub(super) fn stopped_call(target: &str, call: &str) -> String {
    digest(json!(["declinedCall", target, call]).to_string().as_bytes())
}

pub(super) fn target_key(
    session: &SessionIo,
    p: &piarc_protocol::policy::PolicyEvaluateParams,
) -> String {
    // Descriptions, display names, timeouts and model call IDs do not change the operation.
    let identity = match p.tool.as_str() {
        "Bash" | "PowerShell" | "Monitor" => {
            json!([p.tool, &*lock(&session.shell_cwd), p.input.get("command")])
        }
        "Read" => json!([
            p.tool,
            p.input.get("path"),
            p.input.get("offset"),
            p.input.get("limit"),
            p.input.get("pages")
        ]),
        _ => json!([p.tool, p.input]),
    };
    digest(identity.to_string().as_bytes())
}

impl ToolIo {
    pub(super) async fn save_stops(
        &self,
        session: &SessionIo,
        id: &str,
        keys: Vec<String>,
        decision: Decision,
    ) -> Result<(), ErrorObject> {
        let Some(services) = &self.policy else {
            return Ok(());
        };
        let root = session
            .subagent
            .as_ref()
            .map_or_else(|| id.to_owned(), |link| link.root_id.clone());
        let (id, turn) = (id.to_owned(), session.root_turn());
        services
            .storage
            .run(move |s| s.stop_operations(&root, &id, &keys, turn.as_deref(), &decision))
            .await
            .map_err(|e| e.to_error_object())?
            .map_err(|e| e.to_error_object())
    }

    pub(super) async fn prior_stop(
        &self,
        id: &str,
        key: String,
    ) -> Result<Option<Decision>, ErrorObject> {
        let Some(services) = &self.policy else {
            return Ok(None);
        };
        let id = id.to_owned();
        services
            .storage
            .run(move |s| s.stopped_operation(&id, &key))
            .await
            .map_err(|e| e.to_error_object())?
            .map_err(|e| e.to_error_object())
    }
}
