//! Session actor admission, receipt collection and completion.
use super::{Op, SessionActor, SessionMsg, host_error, path_text};
use crate::{Result, goals, storage::now_ms};
use piarc_protocol::goal::GoalContract;
use piarc_protocol::goal::{
    GoalCriterion, GoalFinding, GoalMethod, GoalPhase, GoalRunParams, GoalStatus as Status,
    GoalTicket, SessionGoal, SessionGoalRun,
};

use piarc_protocol::session::SessionId;
use piarc_protocol::verification::{
    Applicability, CaseOutcome, VerificationEvidence, VerificationStatus,
};
use serde_json::{Value, json};

pub(crate) struct Assessment {
    generation: u64,
    pub(super) goal: SessionGoal,
    pub(super) facts: Vec<VerificationEvidence>,
    pub(super) proposed: Vec<piarc_protocol::goal::AuditObservation>,
}
impl SessionActor {
    pub(super) async fn goal_command(&mut self, input: Value) -> Result<Value> {
        let session = self.id.clone();
        if matches!(input["action"].as_str(), Some("get" | "history")) {
            return self.read_goal(input).await;
        }
        let workspace = path_text(&self.ws.path);
        let root = self.worktree.as_ref().unwrap_or(&self.ws.path).clone();
        let action = input["action"].as_str().unwrap_or_default().to_owned();
        if matches!(
            action.as_str(),
            "start" | "resume" | "review" | "acceptProposal"
        ) && self.exclusive
        {
            return Err(goals::invalid("sessionBusy"));
        }
        if matches!(action.as_str(), "start" | "resume" | "acceptProposal")
            && !self.ctx.trust.state(&self.ws.path).await.is_trusted()
        {
            return Err(goals::invalid("projectTrustRequired"));
        }
        if action == "draft" {
            self.record_first_draft(&input).await?;
        }
        let (mut result, current) = self
            .ctx
            .storage
            .run(move |db| {
                let identity = crate::environment_identity::fingerprint(&root)?;
                let receipt =
                    goals::command(db, &session, &workspace, &identity, &input, now_ms())?;
                Ok::<_, crate::Error>((receipt, db.session_goal(&session)?))
            })
            .await??;
        self.goal_deferred = None;
        let was_active = self.goal_active;
        self.goal_active = current.as_ref().is_some_and(|g| {
            matches!(
                g.status,
                Status::Active | Status::AwaitingApproval | Status::AwaitingUserInput
            )
        });
        if matches!(action.as_str(), "draft" | "start")
            && self.draft.swap(false, std::sync::atomic::Ordering::SeqCst)
        {
            if let Some(title) = result
                .pointer("/contract/objective")
                .and_then(Value::as_str)
            {
                self.note_user_input(title);
            }
            self.publish();
            self.persist();
        }
        self.prediction_turn = None;
        if was_active
            && !self.goal_active
            && self
                .goal_turn
                .as_ref()
                .is_some_and(|t| self.active_turn.as_ref() == Some(t))
        {
            let (tx, _rx) = tokio::sync::oneshot::channel();
            self.start_op(Op::Abort, tx);
        }
        if self.active_turn.is_none()
            && let Some(g) = current.filter(|g| {
                g.status == Status::Paused
                    && g.reason == "revised"
                    && g.findings
                        .iter()
                        .any(|f| f.applicable_revision != g.revision)
            })
        {
            result = self.refresh_revised_goal(g).await?;
        }
        self.goal_changed().await;
        Ok(result)
    }
    async fn refresh_revised_goal(&self, mut g: SessionGoal) -> Result<Value> {
        let (_, facts) = self.request().goal_page(&g).await?;
        let fresh = check(&g, &facts, now_ms());
        let old = g.version;
        g.findings = fresh;
        g.version += 1;
        g.updated_at = now_ms();
        self.ctx
            .storage
            .run(move |db| -> Result<Value> {
                goals::save(db, &g, Some(old), None, false)?;
                Ok(json!(g))
            })
            .await?
    }
    async fn read_goal(&self, input: Value) -> Result<Value> {
        let session = self.id.clone();
        self.ctx
            .storage
            .run(move |db| {
                if input["action"] == "get" {
                    db.session_goal(&session).map(|g| json!(g))
                } else {
                    db.goal_history(&session).map(|v| json!(v))
                }
            })
            .await?
            .map_err(Into::into)
    }
    async fn record_first_draft(&self, input: &Value) -> Result<()> {
        let contract: GoalContract = serde_json::from_value(
            input
                .get("contract")
                .cloned()
                .ok_or_else(|| goals::invalid("missingContract"))?,
        )
        .map_err(|_| goals::invalid("invalidContract"))?;
        goals::validate(&contract)?;
        let key = input["commandId"]
            .as_str()
            .filter(|s| goals::valid_id(s))
            .ok_or_else(|| goals::invalid("invalidCommandId"))?;
        let host = self.ws.peek().await.ok_or(crate::Error::ShuttingDown)?;
        let p = piarc_protocol::goal::GoalDraftInput {
            session_id: self.id.clone(),
            objective: contract.objective,
            command_id: key.into(),
        };
        if !host
            .call::<piarc_protocol::goal::SessionGoalDraft>(p)
            .await
            .map_err(host_error)?
            .accepted
        {
            return Err(goals::invalid("sessionBusy"));
        }
        self.ctx.storage.sync_sessions().await?;
        let (session, workspace) = (self.id.clone(), path_text(&self.ws.path));
        let directory = self.worktree.clone();
        let status = self.status;
        self.ctx
            .storage
            .run(move |db| -> Result<()> {
                if db.session(&session)?.is_none() {
                    return Err(goals::invalid("draftNotIndexed"));
                }
                db.set_session_state(&session, &workspace, status.as_str(), false)?;
                if let Some(tree) = directory {
                    let branch = piarc_git::worktree::head_branch(&tree);
                    db.set_session_worktree(&session, &path_text(&tree), branch.as_deref())?;
                }
                Ok(())
            })
            .await??;
        Ok(())
    }
    pub(super) async fn invalidate_goal_branch(&mut self) -> Result<()> {
        let session = self.id.clone();
        let changed = self
            .ctx
            .storage
            .run(move |db| -> Result<bool> {
                let Some(mut g) = db.session_goal(&session)? else {
                    return Ok(false);
                };
                if matches!(g.status, Status::Archived | Status::Cancelled) {
                    return Ok(false);
                }
                let old = g.version;
                g.findings.clear();
                g.last_audit = None;
                g.proposal = None;
                g.revision += 1;
                goals::set_state(&mut g, Status::Interrupted, "branchChanged", now_ms());
                goals::save(db, &g, Some(old), None, true)?;
                Ok(true)
            })
            .await??;
        self.goal_active = false;
        self.goal_turn = None;
        self.ctx.snapshots.bind_goal_turn(&self.id, None);
        if changed {
            self.goal_changed().await;
        }
        Ok(())
    }
    pub(super) async fn goal_changed(&self) {
        self.emit(&json!({"method":"session/goalChanged","params":{"sessionId":self.id}}))
            .await;
    }
    pub(super) async fn stop_goal(&mut self, status: Status, reason: &'static str) -> Result<()> {
        if !self.goal_active {
            return Ok(());
        }
        let id = self.id.clone();
        self.ctx
            .storage
            .run(move |db| -> Result<()> {
                if let Some(mut g) = db.session_goal(&id)?
                    && matches!(
                        g.status,
                        Status::Active | Status::AwaitingApproval | Status::AwaitingUserInput
                    )
                {
                    let old = g.version;
                    goals::set_state(&mut g, status, reason, now_ms());
                    goals::save(db, &g, Some(old), None, false)?;
                }
                Ok(())
            })
            .await??;
        self.goal_active = false;
        self.ctx.snapshots.bind_goal_turn(&self.id, None);
        self.goal_turn = None;
        self.goal_changed().await;
        Ok(())
    }
    pub(super) async fn goal_admission(&mut self, turn: &str, answer: Result<bool>) -> Result<()> {
        if self.goal_turn.as_deref() != Some(turn) || matches!(answer, Ok(true)) {
            return Ok(());
        }
        if answer.is_err() {
            return self.stop_goal(Status::Interrupted, "deliveryUnknown").await;
        }
        let (session, ticket) = (self.id.clone(), turn.to_owned());
        self.ctx
            .storage
            .run(move |db| -> Result<()> {
                if let Some(mut g) = db.session_goal(&session)?
                    && g.turn_id.as_ref() == Some(&ticket)
                    && g.status == Status::Active
                {
                    let old = g.version;
                    g.turn_id = None;
                    g.executing_since = None;
                    g.turns = g.turns.saturating_sub(1);
                    g.phase = GoalPhase::Continuing;
                    goals::set_state(&mut g, Status::Active, "sessionBusy", now_ms());
                    goals::save(db, &g, Some(old), None, false)?;
                }
                Ok(())
            })
            .await??;
        self.goal_turn = None;
        self.ctx.snapshots.bind_goal_turn(&self.id, None);
        self.goal_deferred = Some(self.last_seq.load(std::sync::atomic::Ordering::Acquire));
        self.goal_changed().await;
        Ok(())
    }
    async fn bound_goal(&self) -> Result<Option<SessionGoal>> {
        let id = self.id.clone();
        let root = self.worktree.as_ref().unwrap_or(&self.ws.path).clone();
        self.ctx
            .storage
            .run(move |db| -> Result<Option<SessionGoal>> {
                let Some(mut g) = db.session_goal(&id)? else {
                    return Ok(None);
                };
                if g.status == Status::Active
                    && crate::environment_identity::fingerprint(&root)
                        .ok()
                        .as_ref()
                        != Some(&g.checkout)
                {
                    let old = g.version;
                    goals::set_state(&mut g, Status::Blocked, "checkoutChanged", now_ms());
                    goals::save(db, &g, Some(old), None, false)?;
                }
                Ok(Some(g))
            })
            .await?
    }
    pub(super) async fn goal_idle(&mut self) -> Result<()> {
        if !self.goal_active
            || self.goal_deferred == Some(self.last_seq.load(std::sync::atomic::Ordering::Acquire))
            || self.goal_checking
            || self.goal_turn.is_some()
            || self.active_turn.is_some()
            || self.starting > 0
            || self.exclusive
            || self.filling
            || self.notifying
            || !self.pending.is_empty()
            || !self.in_host.is_set()
        {
            return Ok(());
        }
        if !self.ctx.trust.state(&self.ws.path).await.is_trusted() {
            return self
                .stop_goal(Status::Blocked, "projectTrustRequired")
                .await;
        }
        let Some(g) = self.bound_goal().await? else {
            self.goal_active = false;
            return Ok(());
        };
        if g.status != Status::Active {
            self.goal_active = false;
            self.goal_changed().await;
            return Ok(());
        }
        if g.turn_id.is_some() {
            return Ok(());
        }
        self.goal_checking = true;
        let req = self.request();
        let tx = self.tx.clone();
        let generation = self.goal_notice_generation;
        let expected = (g.id.clone(), g.revision);
        self.ctx.handle.spawn(async move {
            let result = async {
                let (page, facts) = req.goal_page(&g).await?;
                let proposed = observations(&g, &facts, &page);
                Ok(Assessment {
                    generation,
                    goal: g,
                    facts,
                    proposed,
                })
            }
            .await;
            let _ = tx
                .send(SessionMsg::GoalAssessed(expected, result.map(Box::new)))
                .await;
        });
        Ok(())
    }
    pub(super) async fn goal_assessed(
        &mut self,
        expected: (String, u32),
        result: Result<Box<Assessment>>,
    ) -> Result<()> {
        self.goal_checking = false;
        if !self.goal_active || self.active_turn.is_some() || self.starting > 0 || self.exclusive {
            return Ok(());
        }
        let report = match result {
            Ok(r) => r,
            Err(e) => {
                let id = self.id.clone();
                let same = self
                    .ctx
                    .storage
                    .run(move |db| db.session_goal(&id))
                    .await??
                    .is_some_and(|g| g.id == expected.0 && g.revision == expected.1);
                if same {
                    self.stop_goal(Status::Interrupted, "verificationUnavailable")
                        .await?;
                }
                return Err(e);
            }
        };
        let session = self.id.clone();
        let generation = report.generation;
        let observations = report.proposed.clone();
        let evidence_digest = goals::digest(
            &serde_json::to_vec(&(&report.goal.revision, &observations))
                .map_err(|_| goals::invalid("invalidEvidence"))?,
        );
        let key = evidence_digest.clone();
        let next = self
            .ctx
            .storage
            .run(move |db| -> Result<Option<SessionGoal>> {
                let Some(mut g) = db.session_goal(&session)? else {
                    return Ok(None);
                };
                if g.id != report.goal.id
                    || g.version != report.goal.version
                    || g.status != Status::Active
                    || g.turn_id.is_some()
                {
                    return Ok(None);
                }
                let old = g.version;
                let now = now_ms();
                let worked = db.goal_has_settled_work(&g.id, g.revision)?;
                assess(&mut g, &report, &key, now, worked)?;
                goals::save(db, &g, Some(old), None, false)?;
                Ok(Some(g))
            })
            .await??;
        let Some(g) = next else { return Ok(()) };
        if g.phase == GoalPhase::Settling && generation == self.goal_notice_generation {
            self.goal_deferred = Some(self.last_seq.load(std::sync::atomic::Ordering::Acquire));
        }
        self.dispatch_goal(g, observations, evidence_digest).await
    }
    fn schedule_goal_deadline(&mut self, g: &SessionGoal) {
        if self
            .goal_deadline
            .as_ref()
            .is_some_and(|(id, revision, _)| id == &g.id && *revision == g.revision)
        {
            return;
        }
        if let Some((_, _, old)) = self.goal_deadline.take() {
            old.cancel();
        }
        if g.status != Status::Active {
            return;
        }
        let cancel = self.cancel.child_token();
        let (id, rev) = (g.id.clone(), g.revision);
        self.goal_deadline = Some((id.clone(), rev, cancel.clone()));
        let deadline =
            g.started_at.unwrap_or(g.created_at) + i64::from(g.contract.budget.minutes) * 60000;
        let delay = u64::try_from(deadline.saturating_sub(now_ms())).unwrap_or(0);
        let clock = self.ctx.config.clock.clone();
        let tx = self.tx.clone();
        self.ctx.handle.spawn(async move{tokio::select!{()=cancel.cancelled()=>{},()=clock.sleep(std::time::Duration::from_millis(delay))=>{let _=tx.send(SessionMsg::GoalDeadline(id,rev)).await;}}});
    }
    async fn dispatch_goal(
        &mut self,
        g: SessionGoal,
        observations: Vec<piarc_protocol::goal::AuditObservation>,
        evidence_digest: String,
    ) -> Result<()> {
        self.schedule_goal_deadline(&g);
        self.goal_active = g.status == Status::Active;
        self.goal_changed().await;
        let Some(turn_id) = g.turn_id else {
            return Ok(());
        };
        self.ctx.snapshots.bind_goal_turn(&self.id, Some(&turn_id));
        self.goal_turn = Some(turn_id.clone());
        let id = self.id.clone();
        let tx = self.tx.clone();
        let ws = self.ws.clone();
        let auditing = g.phase == GoalPhase::Evaluating;
        let p = GoalRunParams {
            ticket: GoalTicket {
                session_id: id.clone(),
                goal_id: g.id,
                revision: g.revision,
                turn_id: turn_id.clone(),
            },
            remaining_tokens: g.contract.budget.tokens.saturating_sub(
                g.tokens
                    .saturating_add(g.reserved_tokens)
                    .saturating_add(g.unconfirmed_tokens),
            ),
            deadline: g.started_at.unwrap_or(g.created_at)
                + i64::from(g.contract.budget.minutes) * 60000,
            feedback: g.reason,
            contract: g.contract,
            findings: g.findings,
        };
        self.ctx.handle.spawn(async move {
            if auditing {
                use piarc_protocol::goal::{GoalAuditParams, SessionGoalAudit};
                let params = GoalAuditParams {
                    run: p,
                    digest: evidence_digest,
                    observations,
                };
                let answer = match ws.peek().await {
                    Some(h) => h
                        .session_call_within::<SessionGoalAudit>(
                            &SessionId(id),
                            params.clone(),
                            std::time::Duration::from_secs(35),
                        )
                        .await
                        .map_err(host_error),
                    None => Err(crate::Error::ShuttingDown),
                };
                let _ = tx
                    .send(SessionMsg::GoalAudited(Box::new(params), answer))
                    .await;
                return;
            }
            let answer = match ws.peek().await {
                Some(host) => host
                    .session_call::<SessionGoalRun>(&SessionId(id), Some(&turn_id), p)
                    .await
                    .map(|r| r.accepted)
                    .map_err(host_error),
                None => Err(crate::Error::ShuttingDown),
            };
            let _ = tx.send(SessionMsg::GoalAdmission(turn_id, answer)).await;
        });
        Ok(())
    }
    pub(super) async fn goal_audited(
        &mut self,
        p: piarc_protocol::goal::GoalAuditParams,
        result: Result<piarc_protocol::goal::GoalAudit>,
    ) -> Result<()> {
        if self.goal_turn.as_ref() != Some(&p.run.ticket.turn_id) {
            return Ok(());
        }
        self.ctx.snapshots.bind_goal_turn(&self.id, None);
        self.goal_turn = None;
        let session = self.id.clone();
        self.goal_active = self
            .ctx
            .storage
            .run(move |db| -> Result<bool> {
                let Some(mut g) = db.session_goal(&session)? else {
                    return Ok(false);
                };
                if g.id != p.run.ticket.goal_id
                    || g.turn_id.as_ref() != Some(&p.run.ticket.turn_id)
                    || g.revision != p.run.ticket.revision
                    || g.status != Status::Active
                {
                    return Ok(g.status == Status::Active);
                }
                let old = g.version;
                g.turn_id = None;
                let now = now_ms();
                let candidates: Vec<_> = g
                    .contract
                    .criteria
                    .iter()
                    .filter(|c| c.method == GoalMethod::Semantic)
                    .collect();
                let audit = result.ok().filter(|a| {
                    a.digest == p.digest
                        && !a.model.is_empty()
                        && a.results.len() == candidates.len()
                        && candidates.iter().all(|c| {
                            let matching: Vec<_> = a
                                .results
                                .iter()
                                .filter(|v| v.criterion_id == c.id)
                                .collect();
                            matching.len() == 1 && {
                                let v = matching[0];
                                v.reason.len() <= 1024
                                    && (!v.satisfied || !v.evidence_ids.is_empty())
                                    && v.evidence_ids.len() <= 16
                                    && v.evidence_ids.iter().all(|id| {
                                        p.observations.iter().any(|o| {
                                            &o.id == id
                                                && (c.platform.is_empty()
                                                    || o.platform == c.platform)
                                                && (c.target.is_empty() || o.target == c.target)
                                        })
                                    })
                            }
                        })
                });
                if let Some(a) = audit {
                    g.last_audit = Some(a);
                    goals::set_state(&mut g, Status::Active, "evaluating", now);
                } else {
                    goals::set_state(&mut g, Status::Blocked, "auditUnavailable", now);
                }
                goals::save(db, &g, Some(old), None, false)?;
                Ok(g.status == Status::Active)
            })
            .await??;
        self.goal_changed().await;
        Ok(())
    }
    pub(super) async fn goal_settled(&mut self, p: &serde_json::Map<String, Value>) -> Result<()> {
        let Some(turn) = self
            .goal_turn
            .as_ref()
            .filter(|t| Some(t.as_str()) == p["turnId"].as_str())
            .cloned()
        else {
            return Ok(());
        };
        self.ctx.snapshots.bind_goal_turn(&self.id, None);
        self.goal_turn = None;
        let session = self.id.clone();
        let status = p["status"].as_str().unwrap_or("failed").to_owned();
        let reason = p
            .get("errorKind")
            .and_then(Value::as_str)
            .unwrap_or("provider")
            .to_owned();
        self.goal_active = self
            .ctx
            .storage
            .run(move |db| -> Result<bool> {
                let Some(mut g) = db.session_goal(&session)? else {
                    return Ok(false);
                };
                if g.turn_id.as_ref() != Some(&turn)
                    || !matches!(
                        g.status,
                        Status::Active | Status::AwaitingApproval | Status::AwaitingUserInput
                    )
                {
                    return Ok(false);
                }
                let old = g.version;
                let now = now_ms();
                g.turn_id = None;
                match status.as_str() {
                    "completed" => {
                        g.empty_turns += 1;
                        g.phase = GoalPhase::Evaluating;
                        goals::set_state(&mut g, Status::Active, "evaluating", now);
                    }
                    "interrupted" => goals::set_state(&mut g, Status::Paused, "interrupted", now),
                    _ => goals::set_state(&mut g, Status::Blocked, &reason, now),
                }
                goals::save(db, &g, Some(old), None, false)?;
                Ok(g.status == Status::Active)
            })
            .await??;
        self.goal_changed().await;
        Ok(())
    }
}
fn matches_target(c: &GoalCriterion, f: &VerificationEvidence) -> bool {
    f.target_digest == goals::digest(c.target.as_bytes())
        && (c.platform.is_empty() || f.platform == c.platform)
}
fn check(g: &SessionGoal, facts: &[VerificationEvidence], now: i64) -> Vec<GoalFinding> {
    g.contract
        .criteria
        .iter()
        .filter_map(|c| {
            if c.method != GoalMethod::NodeTest {
                return g
                    .findings
                    .iter()
                    .find(|f| {
                        f.criterion_id == c.id
                            && f.applicable_revision == g.revision
                            && f.source == "human"
                            && c.method == GoalMethod::Human
                    })
                    .cloned();
            }
            let fact = facts
                .iter()
                .filter(|f| {
                    f.root_session_id == g.session_id
                        && f.started_at >= g.created_at
                        && matches_target(c, f)
                })
                .max_by_key(|f| f.started_at)?;
            if fact.status != VerificationStatus::Succeeded
                || fact.applicability != Applicability::InputsMatch
                || fact.exit_code != Some(0)
                || fact.test_status != Some(CaseOutcome::Passed)
                || !fact
                    .tests
                    .as_ref()
                    .is_some_and(|t| t.passed > 0 && t.failed + t.skipped + t.cancelled == 0)
            {
                return None;
            }
            let previous = g
                .findings
                .iter()
                .find(|f| f.criterion_id == c.id && f.evidence_ids.contains(&fact.attempt_id));
            Some(GoalFinding {
                criterion_id: c.id.clone(),
                source: "nodeTest".into(),
                acquired_revision: previous.map_or(g.revision, |f| f.acquired_revision),
                applicable_revision: g.revision,
                evidence_ids: vec![fact.attempt_id.clone()],
                summary: c.target.clone(),
                at: fact.ended_at.unwrap_or(now),
            })
        })
        .collect()
}

fn observation_summary(f: &VerificationEvidence, item: &Value) -> Option<String> {
    Some(
        if let Some(t) = f
            .tests
            .as_ref()
            .filter(|_| f.applicability == Applicability::InputsMatch)
        {
            format!(
                "Test runner reported {} passed, {} failed, {} skipped, {} cancelled.",
                t.passed, t.failed, t.skipped, t.cancelled
            )
        } else if !f.checks.is_empty()
            && let Some(checks) = item["checks"].as_array()
        {
            checks
                .iter()
                .take(4)
                .map(|v| {
                    format!(
                        "Expected {:?}; observed {:?}; match {}.",
                        v["expected"]
                            .as_str()
                            .unwrap_or("")
                            .chars()
                            .take(120)
                            .collect::<String>(),
                        v["actual"]
                            .as_str()
                            .unwrap_or("")
                            .chars()
                            .take(120)
                            .collect::<String>(),
                        v["passed"]
                    )
                })
                .collect::<Vec<_>>()
                .join(" ")
        } else {
            return None;
        },
    )
}

fn observations(
    g: &SessionGoal,
    facts: &[VerificationEvidence],
    page: &Value,
) -> Vec<piarc_protocol::goal::AuditObservation> {
    use piarc_protocol::goal::AuditObservation;
    let mut result = Vec::new();
    let Some(items) = page["items"].as_array() else {
        return result;
    };
    let mut attempts: Vec<_> = facts
        .iter()
        .filter(|f| f.root_session_id == g.session_id && f.started_at >= g.created_at)
        .collect();
    // Parent and worker observations are merged by ownership, not wall-clock order.
    // A newer failure, interruption, or stale input supersedes a prior pass even
    // though that newer result cannot itself supply affirmative audit evidence.
    attempts.sort_by_key(|f| {
        (
            std::cmp::Reverse(f.started_at),
            f.status == VerificationStatus::Succeeded,
        )
    });
    let mut seen = std::collections::HashSet::new();
    for f in attempts {
        if !seen.insert((
            std::mem::discriminant(&f.kind),
            &f.target_digest,
            &f.platform,
            &f.cwd,
            &f.checkout_id,
        )) || f.status != VerificationStatus::Succeeded
            || !matches!(
                f.applicability,
                Applicability::InputsMatch | Applicability::ObservationOnly
            )
        {
            continue;
        }
        if result.len() == 16 {
            break;
        }
        let Some(entry) = items
            .iter()
            .find(|item| item["verificationId"] == f.attempt_id)
        else {
            continue;
        };
        let Some(summary) = observation_summary(f, &entry["item"]) else {
            continue;
        };
        let target = g
            .contract
            .criteria
            .iter()
            .find(|c| !c.target.is_empty() && matches_target(c, f))
            .map_or_else(|| f.target_digest.clone(), |c| c.target.clone());
        result.push(AuditObservation {
            id: f.attempt_id.clone(),
            platform: f.platform.clone(),
            target,
            result: summary,
        });
    }
    result
}

fn update_progress(g: &mut SessionGoal, facts: &[VerificationEvidence]) {
    let signals: std::collections::BTreeSet<_> = facts
        .iter()
        .filter(|f| {
            f.started_at >= g.created_at
                && f.root_session_id == g.session_id
                && g.contract.criteria.iter().any(|c| {
                    matches_target(c, f)
                        || (c.method == GoalMethod::Semantic
                            && c.target.is_empty()
                            && (f.tests.is_some() || !f.checks.is_empty()))
                })
        })
        .map(|f| {
            format!(
                "{}/{:?}/{:?}/{:?}/{:?}",
                f.target_digest, f.status, f.test_status, f.input_digest, f.tests
            )
        })
        .collect();
    if !signals.is_empty() {
        let fingerprint = goals::digest(
            signals
                .into_iter()
                .collect::<Vec<_>>()
                .join("\n")
                .as_bytes(),
        );
        if fingerprint != g.progress_digest {
            g.empty_turns = 0;
            g.progress_digest = fingerprint;
        }
    }
}

fn assess(
    g: &mut SessionGoal,
    report: &Assessment,
    key: &str,
    now: i64,
    worked: bool,
) -> Result<()> {
    if g.reserved_tokens > 0 {
        goals::set_state(g, Status::Interrupted, "uncertainBudget", now);
        return Ok(());
    }
    if report.facts.iter().any(|f| {
        f.started_at >= g.created_at
            && f.task_id.is_some()
            && f.status == VerificationStatus::Running
            && g.contract.criteria.iter().any(|c| matches_target(c, f))
    }) {
        g.phase = GoalPhase::Settling;
        g.version += 1;
        g.updated_at = now;
        g.reason = "waitingTask".into();
        return Ok(());
    }
    let previous = g.findings.clone();
    update_progress(g, &report.facts);
    g.findings = check(g, &report.facts, now);
    let semantic = g
        .contract
        .criteria
        .iter()
        .any(|c| c.method == GoalMethod::Semantic);
    if let Some(a) = &g.last_audit
        && a.digest == key
    {
        for v in &a.results {
            if v.satisfied {
                g.findings.push(GoalFinding {
                    criterion_id: v.criterion_id.clone(),
                    source: "semantic".into(),
                    acquired_revision: g.revision,
                    applicable_revision: g.revision,
                    evidence_ids: v.evidence_ids.clone(),
                    summary: v.reason.clone(),
                    at: now,
                });
            }
        }
    }
    if g.findings
        .iter()
        .any(|f| !previous.iter().any(|p| p.criterion_id == f.criterion_id))
    {
        g.empty_turns = 0;
    }
    if g.contract
        .criteria
        .iter()
        .all(|c| g.findings.iter().any(|f| f.criterion_id == c.id))
    {
        goals::set_state(g, Status::Completed, "verified", now);
    } else if worked
        && g.contract
            .criteria
            .iter()
            .filter(|c| c.method != GoalMethod::Human)
            .all(|c| g.findings.iter().any(|f| f.criterion_id == c.id))
    {
        goals::set_state(g, Status::AwaitingReview, "humanReview", now);
    } else if semantic
        && !report.proposed.is_empty()
        && g.last_audit.as_ref().is_none_or(|a| a.digest != key)
    {
        if g.evaluations >= 6 {
            goals::set_state(g, Status::BudgetLimited, "requestBudget", now);
        } else {
            g.evaluations += 1;
            g.phase = GoalPhase::Evaluating;
            g.turn_id = Some(format!("audit-{}", crate::sessions::new_session_id()?));
            g.version += 1;
            g.updated_at = now;
        }
    } else {
        goals::admit(g, now)?;
    }

    Ok(())
}

impl super::Request {
    async fn goal_children(
        &self,
        page: &mut Value,
        facts: &mut Vec<VerificationEvidence>,
        g: &SessionGoal,
        host: &piarc_host::HostSupervisor,
    ) -> Result<()> {
        let id = g.id.clone();
        let allowed = self
            .storage
            .run(move |db| db.goal_delegations(&id))
            .await??;
        let mut children = branch_children(page, &self.id.0, &allowed);
        let mut seen = std::collections::BTreeSet::new();
        while let Some((parent, child)) = children.pop() {
            if seen.len() >= 32 || !seen.insert(child.clone()) {
                continue;
            }
            match self.ctx.transcript_owner(&parent, &child).await {
                Ok(owner) if owner == self.id.0 => {}
                Ok(_) => continue,
                Err(e) if e.kind() == piarc_protocol::ErrorKind::PermissionDenied => continue,
                Err(e) => return Err(e),
            }
            let root = self
                .tool_io
                .scope(&self.id.0)
                .ok_or_else(|| goals::invalid("sessionUnavailable"))?;
            let h = host
                .call::<piarc_protocol::history::SessionHistory>(
                    piarc_protocol::history::HistoryParams {
                        session_id: SessionId(child.clone()),
                        cwd: path_text(root.cwd()),
                        start: None,
                        limit: 1000,
                    },
                )
                .await
                .map_err(host_error)?;
            let child_page = self
                .tool_io
                .verified_goal_worker_window(&self.id.0, &child, h)
                .await?;
            children.extend(branch_children(&child_page, &child, &allowed));
            let rows: Vec<VerificationEvidence> =
                serde_json::from_value(child_page["verification"].clone())
                    .map_err(|_| goals::invalid("invalidEvidence"))?;
            facts.extend(rows);
            if let Some(items) = page["items"].as_array_mut() {
                items.extend(
                    child_page["items"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|v| v["verificationId"].is_string())
                        .cloned(),
                );
            }
        }
        Ok(())
    }
    async fn goal_page(&self, g: &SessionGoal) -> Result<(Value, Vec<VerificationEvidence>)> {
        let host = self.ws.peek().await.ok_or(crate::Error::ShuttingDown)?;
        let window = host
            .call::<piarc_protocol::goal::SessionGoalEvidence>(
                piarc_protocol::goal::GoalEvidenceParams {
                    session_id: self.id.0.clone(),
                    commands: g
                        .contract
                        .criteria
                        .iter()
                        .filter(|c| !c.target.is_empty())
                        .map(|c| c.target.clone())
                        .collect(),
                    references: g
                        .findings
                        .iter()
                        .flat_map(|f| f.evidence_ids.iter().cloned())
                        .take(512)
                        .collect(),
                },
            )
            .await
            .map_err(host_error)?;
        let mut page = self
            .tool_io
            .verified_window(&self.id.0, &self.id.0, window)
            .await?;
        let mut facts: Vec<VerificationEvidence> =
            serde_json::from_value(page["verification"].clone())
                .map_err(|_| goals::invalid("invalidEvidence"))?;
        self.goal_children(&mut page, &mut facts, g, &host).await?;
        Ok((page, facts))
    }
}

fn branch_children(
    page: &Value,
    parent: &str,
    allowed: &std::collections::BTreeSet<(String, String)>,
) -> Vec<(String, String)> {
    page["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let call = entry.pointer("/item/itemId")?.as_str()?;
            let child = entry.pointer("/item/subagent/sessionId")?.as_str()?;
            allowed
                .contains(&(parent.to_owned(), call.to_owned()))
                .then(|| (parent.to_owned(), child.to_owned()))
        })
        .collect()
}

#[cfg(test)]
mod evidence_tests {
    use super::*;

    #[test]
    fn a_newer_unsuccessful_run_disqualifies_the_old_success_for_the_auditor() {
        let mut db = piarc_store::Store::open_in_memory(0).unwrap();
        let contract = GoalContract {
            objective: "Validate the fixture".into(),
            constraints: String::new(),
            criteria: vec![GoalCriterion {
                id: "fixture".into(),
                method: GoalMethod::Semantic,
                text: "The test suite passes".into(),
                target: String::new(),
                platform: String::new(),
            }],
            budget: Default::default(),
        };
        let draft = json!({"action":"draft","contract":contract,"commandId":"create"});
        let g: SessionGoal = serde_json::from_value(
            goals::command(&mut db, "s", "workspace", "checkout", &draft, 100).unwrap(),
        )
        .unwrap();
        let passed: VerificationEvidence = serde_json::from_value(json!({
            "attemptId":"first","rootSessionId":"s","sessionId":"s","toolCallId":"tool",
            "kind":"command","status":"succeeded","applicability":"inputsMatch","startedAt":110,
            "platform":"macos","targetDigest":"suite","exitCode":0,"testStatus":"passed",
            "tests":{"runner":"nodeTest","version":"24","passed":1,"failed":0,"skipped":0,"cancelled":0}
        })).unwrap();
        let page = json!({"items":[{"verificationId":"first"},{"verificationId":"retry"}]});
        assert_eq!(
            observations(&g, std::slice::from_ref(&passed), &page).len(),
            1
        );
        for status in [
            VerificationStatus::Failed,
            VerificationStatus::Interrupted,
            VerificationStatus::Running,
        ] {
            let retry = VerificationEvidence {
                attempt_id: "retry".into(),
                status,
                tests: None,
                started_at: 125,
                ..passed.clone()
            };
            // Worker and parent facts can arrive in either order.
            for facts in [[passed.clone(), retry.clone()], [retry, passed.clone()]] {
                assert!(observations(&g, &facts, &page).is_empty(), "{status:?}");
            }
        }
    }
}
