//! An exclusive data-directory owner schedules bounded work, independently of renderer windows.
use super::{ActiveRun, Service, calendar, invalid, validated_resources};
use crate::error::{Error, Result};
use crate::sessions::{Hub, Op, WorktreeRequest, new_session_id};
use piarc_protocol::automation::*;
use piarc_store::automations::ResultPolicy;
use std::{
    fs::File,
    path::PathBuf,
    sync::{Arc, PoisonError},
    time::Duration,
};

impl Hub {
    pub(crate) fn start_automation_worker(&self) {
        self.environment_context()
            .handle
            .spawn(own_schedule(self.clone()));
    }
}

async fn own_schedule(hub: Hub) {
    let ctx = hub.environment_context();
    let service = &ctx.automations;
    let path = ctx.storage.dirs().data().join("automation-owner.lock");
    let lock = match File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
    {
        Ok(file) => Arc::new(file),
        Err(error) => {
            tracing::error!("cannot open automation owner lock: {error}");
            return;
        }
    };
    loop {
        match lock.try_lock() {
            Ok(()) => break,
            Err(std::fs::TryLockError::WouldBlock) => tokio::select! {
                () = ctx.cancel.cancelled() => return,
                () = ctx.config.clock.sleep(Duration::from_secs(5)) => {}
            },
            Err(error) => {
                tracing::error!("cannot acquire automation owner: {error}");
                return;
            }
        }
    }
    let now = (service.now)();
    if let Err(error) = service.db(move |db| db.recover(now)).await {
        tracing::error!("automation recovery failed: {error}");
        return;
    }
    while !ctx.cancel.is_cancelled() {
        let delay = match service.tick(&hub, lock.clone()).await {
            Ok(ms) => ms,
            Err(error) => {
                tracing::warn!("automation worker could not reconcile: {error}");
                30_000
            }
        };
        tokio::select! {
            () = ctx.cancel.cancelled() => return,
            () = service.wake.notified() => {},
            () = ctx.config.clock.sleep(Duration::from_millis(delay)) => {}
        }
    }
}
type Slots = (Option<i64>, Vec<(String, i64, bool)>);
fn select_slots(def: &AutomationRecord, now: i64) -> Result<Slots> {
    let first = def.next_at.ok_or_else(|| invalid("missing due time"))?;
    let next = calendar::preview(&def.spec.schedule, &def.spec.end, now + 1, 1)?
        .first()
        .copied();
    let mut slots = Vec::new();
    if now - first <= 120000 {
        slots.push((new_session_id()?, first, false))
    } else {
        slots.push((new_session_id()?, first, true));
        if def.spec.misfire != AutomationMisfire::Skip {
            let mut at = first.max(now - 86400000);
            let mut recent = std::collections::VecDeque::new();
            let keep = if def.spec.misfire == AutomationMisfire::Latest {
                1
            } else {
                3
            };
            loop {
                let dates = calendar::preview(&def.spec.schedule, &def.spec.end, at, 32)?;
                let Some(last) = dates.last().copied() else {
                    break;
                };
                for date in dates.into_iter().take_while(|d| *d <= now) {
                    recent.push_back(date);
                    if recent.len() > keep {
                        recent.pop_front();
                    }
                }
                if last >= now {
                    break;
                }
                at = last + 1;
            }
            for date in recent {
                if date == first {
                    slots.clear()
                }
                slots.push((new_session_id()?, date, false));
            }
        }
    }
    Ok((next, slots))
}
impl Service {
    fn expire_approvals(&self, now: i64) {
        for r in self
            .active
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .values()
        {
            if r.waiting_since.is_some_and(|at| now >= at + 600000) {
                r.cancel.cancel();
            }
        }
    }
    async fn tick(&self, hub: &Hub, owner: Arc<File>) -> Result<u64> {
        let now = (self.now)();
        self.expire_approvals(now);
        let due = self.db(move |db| db.due(now)).await?;
        for def in due {
            let (next, slots) = select_slots(&def, now)?;
            if self
                .db(move |db| db.schedule(&def, &slots, next, now))
                .await?
            {
                self.invalidate(hub.environment_context()).await?
            }
        }
        let notices = self.db(|db| db.take_notifications()).await?;
        for session in notices {
            hub.environment_context()
                .events
                .send(crate::events::Event::from_json(
                    crate::route::RouteKey::automations(),
                    &serde_json::json!({"notice":true,"sessionId":session}),
                )?)
                .await?;
        }
        let pending = self.db(move |db| db.queued(now)).await?;
        let waiting = !pending.is_empty();
        for run in pending {
            let id = run.id.clone();
            let Some(fence) = self.db(move |db| db.claim(&id, now)).await? else {
                continue;
            };
            let hub = hub.clone();
            let lock = owner.clone();
            hub.environment_context().handle.clone().spawn(async move {
                let _owner = lock;
                let service = &hub.environment_context().automations;
                if let Err(err) = service.execute(&hub, &run, fence).await
                    && let Err(e) = service.record_failure(&run, fence, &err).await
                {
                    tracing::error!("cannot record scheduled failure: {e}");
                }
                service
                    .active
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .remove(&run.id);
                let _ = service
                    .invalidate(hub.environment_context())
                    .await
                    .inspect_err(|e| tracing::debug!("automation subscriber closed: {e}"));
            });
        }
        let next = self.db(|db| db.next_wake()).await?;
        Ok(next.map_or(60000, |t| {
            (t - now).clamp(if waiting { 1000 } else { 20 }, 60000) as u64
        }))
    }
    async fn record_failure(&self, run: &AutomationRun, fence: i64, error: &Error) -> Result<()> {
        let now = (self.now)();
        let id = run.id.clone();
        let limit = run.snapshot.retry_limit.unwrap_or(1);
        let transient = error.kind() == piarc_protocol::ErrorKind::HostUnavailable;
        let (state, requeued) = self
            .db(move |db| db.preflight_failure(&id, fence, transient, limit, now))
            .await?;
        if requeued || state == "cancelled" {
            return Ok(());
        }
        let reason = match error {
            Error::InvalidArgument { reason, .. }
                if reason.len() < 100 && reason.bytes().all(|b| b.is_ascii_alphanumeric()) =>
            {
                reason.clone()
            }
            _ => format!("{:?}", error.kind()),
        };
        let id = run.id.clone();
        self.db(move |db| {
            db.finish(
                &id,
                fence,
                &state,
                &reason,
                ResultPolicy {
                    inbox: true,
                    stop: false,
                },
                now,
            )
        })
        .await?;
        Ok(())
    }
    async fn execute(&self, hub: &Hub, run: &AutomationRun, fence: i64) -> Result<()> {
        let ctx = hub.environment_context();
        let spec = &run.snapshot;
        let now = (self.now)();
        let expires = calendar::expires(&spec.schedule, &spec.end)?;
        if now > expires {
            let id = run.id.clone();
            self.db(move |db| {
                db.finish(
                    &id,
                    fence,
                    "skipped",
                    "expired",
                    ResultPolicy {
                        inbox: false,
                        stop: true,
                    },
                    now,
                )
            })
            .await?;
            return Ok(());
        }
        let (identity, resources) = validated_resources(ctx, spec).await?;
        let id = run.automation_id.clone();
        if self.db(move |db| db.identity(&id)).await? != identity {
            return Err(invalid("projectIdentityChanged"));
        }
        let (target, turn, cancel) = self.prepare_run(hub, run, fence, identity, expires).await?;
        if cancel.is_cancelled() {
            return Err(Error::ShuttingDown);
        }
        let (id, session, invocation) = (run.id.clone(), target.clone(), turn.clone());
        if !self
            .db(move |db| db.dispatch(&id, fence, &session, &invocation))
            .await?
        {
            return Err(invalid("definitionChanged"));
        }
        let (parent, revision) = (run.automation_id.clone(), run.revision);
        let previous = self
            .db(move |db| db.last_observation(&parent, revision))
            .await?;
        let input = AutomationExecuteParams {
            skill_context: resources.skills,
            mcp_grants: resources.tools,
            previous,
            session_id: piarc_protocol::session::SessionId(target.clone()),
            run_id: run.id.clone(),
            turn_id: turn,
            scheduled_at: run.scheduled_at,
            spec: spec.clone(),
        };
        let job = hub.op(target.clone(), Op::Automation(Box::new(input)));
        tokio::pin!(job);
        let answer = tokio::select! {
          result=&mut job=>result,
          ()=cancel.cancelled()=>{self.interrupt(hub,&target,&run.id).await;Err(invalid("cancelled"))},
          ()=ctx.config.clock.sleep(Duration::from_secs(u64::from(spec.budget.timeout_minutes)*60))=>{self.interrupt(hub,&target,&run.id).await;Err(invalid("executionTimeout"))}
        };
        let answer = match answer {
            Ok(value) => value,
            Err(e) if e.kind() == piarc_protocol::ErrorKind::SessionBusy => {
                let id = run.id.clone();
                let now = (self.now)();
                let pending = spec.overlap == AutomationOverlap::Coalesce
                    && now < run.created_at + i64::from(spec.budget.timeout_minutes) * 60000
                    && now < expires;
                self.db(move |db| db.busy_refusal(&id, fence, pending, now))
                    .await?;
                return Ok(());
            }
            Err(e) => return Err(e),
        };
        self.record_answer(run, fence, answer, now).await
    }
    async fn record_answer(
        &self,
        run: &AutomationRun,
        fence: i64,
        answer: serde_json::Value,
        now: i64,
    ) -> Result<()> {
        let spec = &run.snapshot;
        let answer: AutomationAnswer = serde_json::from_value(answer).map_err(invalid)?;
        let report = self
            .active
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(&run.id)
            .and_then(|a| a.report.clone());
        let answer = report.unwrap_or(AutomationAnswer {
            outcome: "inconclusive".into(),
            summary: if answer.outcome == "inconclusive" {
                answer.summary
            } else {
                "outcomeNotReported".into()
            },
            evidence: Vec::new(),
        });
        let outcome = answer.outcome.as_str();
        let needs = matches!(outcome, "inconclusive" | "needsAttention");
        let inbox = needs
            || match spec.notify {
                AutomationNotify::Always => true,
                AutomationNotify::Findings => {
                    matches!(outcome, "findings" | "conditionMet" | "failed")
                }
                AutomationNotify::Failures => outcome == "failed",
                AutomationNotify::Attention | AutomationNotify::Silent => false,
            };
        let status = if needs {
            "needsAttention"
        } else if outcome == "failed" {
            "failed"
        } else {
            "succeeded"
        };
        let stop = outcome == "conditionMet" && spec.end.condition.is_some();
        let id = run.id.clone();
        let end = (self.now)().max(now);
        self.db(move |db| {
            db.finish_report(
                &id,
                fence,
                status,
                &answer,
                ResultPolicy { inbox, stop },
                end,
            )
        })
        .await?;
        Ok(())
    }
    async fn prepare_run(
        &self,
        hub: &Hub,
        run: &AutomationRun,
        fence: i64,
        identity: String,
        expires: i64,
    ) -> Result<(String, String, tokio_util::sync::CancellationToken)> {
        let ctx = hub.environment_context();
        let spec = &run.snapshot;
        let workspace = PathBuf::from(&spec.workspace);
        if !ctx.trust.state(&workspace).await.is_trusted() {
            return Err(invalid("projectTrustRequired"));
        }
        let settings = ctx.trust.permission_settings(&workspace).await?;
        if settings
            .get("/hooks")
            .and_then(serde_json::Value::as_object)
            .is_some_and(|o| !o.is_empty())
        {
            return Err(invalid("unattendedHooksRequireReview"));
        }
        if matches!(
            spec.target,
            AutomationTarget::Standalone { worktree: true, .. }
        ) {
            let root = spec.workspace.clone();
            if self.db(move |db| db.retained_worktrees(&root)).await? >= 16 {
                return Err(invalid("worktreeCapacity"));
            }
        }
        let target = match &spec.target {
            AutomationTarget::Standalone { .. } => new_session_id()?,
            AutomationTarget::Thread { session_id } => session_id.clone(),
        };
        let turn = format!("turn-{}", new_session_id()?);
        let cancel = ctx.cancel.child_token();
        let (id, session, invocation) = (run.id.clone(), target.clone(), turn.clone());
        if !self
            .db(move |db| db.attach_identity(&id, fence, &session, &invocation))
            .await?
        {
            return Err(invalid("staleInvocation"));
        }
        // Reserve the runtime scope before opening a host so session setup cannot invoke user
        // executables with the interactive caller's privileges.
        self.active
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(
                run.id.clone(),
                ActiveRun {
                    session: target.clone(),
                    turn: turn.clone(),
                    fence,
                    expires,
                    waiting_since: None,
                    requests: i64::from(spec.budget.requests),
                    condition: spec.end.condition.clone(),
                    identity: identity.clone(),
                    engaged: matches!(spec.target, AutomationTarget::Standalone { .. }),
                    resources: spec.resources.clone(),
                    write: spec.permission == AutomationPermission::WorktreeEdits,
                    remaining: spec.budget.tool_calls,
                    evidence: Vec::new(),
                    report: None,
                    cancel: cancel.clone(),
                },
            );
        open_run_session(hub, spec, workspace, &target).await?;
        Ok((target, turn, cancel))
    }
    async fn interrupt(&self, hub: &Hub, session: &str, id: &str) {
        let turn = self
            .active
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(id)
            .map(|r| r.turn.clone());
        if let Some(turn) = turn {
            let _ = hub
                .op(session.to_owned(), Op::AbortAutomation(turn))
                .await
                .inspect_err(|e| tracing::debug!("scheduled turn already stopped: {e}"));
        }
    }
}

async fn open_run_session(
    hub: &Hub,
    spec: &AutomationSpec,
    workspace: PathBuf,
    target: &str,
) -> Result<()> {
    match &spec.target {
        AutomationTarget::Standalone {
            worktree,
            model,
            effort,
        } => {
            hub.create_with_id(
                workspace,
                None,
                model.clone(),
                Some(piarc_protocol::policy::PermissionMode::Default),
                worktree.then(WorktreeRequest::default),
                (false, Some(target.to_owned())),
            )
            .await?;
            if let Some(e) = effort {
                hub.op(
                    target.to_owned(),
                    Op::Model(crate::sessions::ModelOp::Effort(*e)),
                )
                .await?;
            }
        }
        AutomationTarget::Thread { .. } => {
            // Resuming an arbitrary closed session could load newly configured extensions.
            // The host receives the isolated-open flag on autonomous recovery as well.
            hub.resume_scoped(target.to_owned(), true).await?;
        }
    }
    Ok(())
}
