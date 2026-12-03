//! ADR-0132. The tool records intent. Only a fresh desktop decision can consume it under
//! the repository lock. The database stores outcomes; live peers and deadlines stay in memory.
mod artifact;
mod node;
mod wheel;
pub(super) fn locked_node_version() -> Option<&'static str> {
    artifact::host().map(|(_, version, _)| version)
}
use super::workspace_capabilities::{git_env, identity};
use super::{Peer, SessionIo, ToolIo, lock, to_value};
use crate::tasks::Notice;
use piarc_protocol::preparation::{
    Distribution, PreparationAction, PreparationDecision, PreparationInput,
    PreparationPlan as Plan, PreparationStatus as Status, WorkspacePrepareParams,
    WorkspacePrepareResult,
};
use piarc_protocol::workspace::{GitFact, GitTopology};
use piarc_protocol::{ErrorKind, ErrorObject};
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

const LIFETIME: Duration = Duration::from_secs(10 * 60);
fn invalid(text: &str) -> ErrorObject {
    ErrorObject::new(ErrorKind::InvalidRequest, text, false)
}

#[derive(Clone)]
pub(super) struct Live {
    id: String,
    peer: Peer,
    deadline: Instant,
    root: piarc_fs::DirectoryBinding,
    /// Root and child policies are both checked at real dispatch, even after the child returns.
    origin: Arc<SessionIo>,
}

fn fingerprint(checkout: &str, root: &Path, facts: &GitFact) -> String {
    let tool = facts
        .program
        .path
        .as_deref()
        .and_then(|p| identity(Path::new(p)));
    let operation = json!([
        "gitInit",
        1,
        checkout,
        root,
        tool,
        facts.program.version,
        "main",
        "emptyTemplate",
        "localOnly",
        std::env::consts::OS,
        std::env::consts::ARCH
    ]);
    piarc_checkpoint::to_hex(&piarc_checkpoint::hash_of(operation.to_string().as_bytes()))
}

fn check_purpose(purpose: &str) -> Result<(), ErrorObject> {
    if purpose.trim().is_empty()
        || purpose.chars().count() > 160
        || purpose.chars().any(char::is_control)
    {
        return Err(invalid("The preparation needs a short task purpose."));
    }
    Ok(())
}

struct ProposalFacts {
    checkout: String,
    reply: WorkspacePrepareResult,
    candidate: bool,
    program: String,
    version: String,
    platform: String,
    fingerprint: String,
    distribution: Option<Distribution>,
    wheel: Option<piarc_protocol::preparation::Wheel>,
    download_choice: Option<crate::network::routes::Choice>,
}

fn pending_plan(
    p: WorkspacePrepareParams,
    session: &SessionIo,
    facts: &ProposalFacts,
    turn: String,
) -> Result<Plan, ErrorObject> {
    let id = crate::sessions::new_session_id().map_err(|e| e.to_error_object())?;
    Ok(Plan {
        id,
        action: p.input.action,
        purpose: p.input.purpose,
        root_session_id: session
            .subagent
            .as_ref()
            .map_or_else(|| p.session_id.clone(), |l| l.root_id.clone()),
        session_id: p.session_id,
        turn_id: turn,
        tool_call_id: p.tool_call_id,
        checkout_id: facts.checkout.clone(),
        directory: piarc_fs::display(session.scope.root()),
        program: facts.program.clone(),
        version: facts.version.clone(),
        platform: facts.platform.clone(),
        fingerprint: facts.fingerprint.clone(),
        distribution: facts.distribution.clone(),
        wheel: facts.wheel.clone(),
        observed_installed: None,
        expires_at: crate::storage::now_ms() + 600_000,
        status: Status::Pending,
        ready: false,
        attempt_id: None,
        reason: None,
        top_level: None,
        dirty: None,
    })
}

impl ToolIo {
    async fn proposal_facts(
        &self,
        s: &SessionIo,
        action: PreparationAction,
    ) -> Result<ProposalFacts, ErrorObject> {
        if action == PreparationAction::InstallWheel {
            return self.wheel_proposal(s).await;
        }
        if action == PreparationAction::InstallNode {
            return self.node_proposal(s).await;
        }
        let (checkout, git) = self.preparation_facts(s).await?;
        if action == PreparationAction::ObtainGit {
            let observed = git.installed.as_ref().unwrap_or(&git.program);
            let fingerprint = json!([
                "obtainGit",
                1,
                checkout,
                std::env::consts::OS,
                std::env::consts::ARCH
            ]);
            return Ok(ProposalFacts {
                candidate: observed.availability
                    != piarc_protocol::workspace::Availability::Available
                    && matches!(std::env::consts::OS, "macos" | "windows")
                    && s.subagent.is_none(),
                fingerprint: piarc_checkpoint::to_hex(&piarc_checkpoint::hash_of(
                    fingerprint.to_string().as_bytes(),
                )),
                program: "Git".into(),
                version: String::new(),
                checkout,
                wheel: None,
                distribution: None,
                download_choice: None,
                platform: format!("{}/{}", std::env::consts::OS, std::env::consts::ARCH),
                reply: WorkspacePrepareResult {
                    status: Status::Unavailable,
                    topology: git.topology,
                    availability: observed.availability,
                    program: Some(observed.clone()),
                    existing_root: git.root,
                    dirty: git.dirty,
                    id: None,
                    reason: None,
                },
            });
        }
        Ok(ProposalFacts {
            fingerprint: fingerprint(&checkout, s.scope.root(), &git),
            checkout,
            candidate: git.initialization_candidate,
            program: git.program.path.unwrap_or_default(),
            version: git.program.version.unwrap_or_default(),
            wheel: None,
            distribution: None,
            download_choice: None,
            platform: format!("{}/{}", std::env::consts::OS, std::env::consts::ARCH),
            reply: WorkspacePrepareResult {
                status: Status::Unavailable,
                topology: git.topology,
                availability: git.program.availability,
                program: None,
                existing_root: git.root,
                dirty: git.dirty,
                id: None,
                reason: None,
            },
        })
    }

    async fn read_plan(
        &self,
        owner: &str,
        origin: Option<(String, String, String)>,
    ) -> Result<Option<Plan>, ErrorObject> {
        let owner = owner.to_owned();
        self.services()?
            .storage
            .run(move |s| {
                s.preparation(
                    &owner,
                    origin
                        .as_ref()
                        .map(|(s, t, c)| (s.as_str(), t.as_str(), c.as_str())),
                )
            })
            .await
            .map_err(|e| e.to_error_object())?
            .map_err(|e| e.to_error_object())
    }

    async fn plan_for_target(
        &self,
        owner: &str,
        fingerprint: &str,
    ) -> Result<Option<Plan>, ErrorObject> {
        let (owner, fingerprint) = (owner.to_owned(), fingerprint.to_owned());
        self.services()?
            .storage
            .run(move |store| store.preparation_for_target(&owner, &fingerprint))
            .await
            .map_err(|e| e.to_error_object())?
            .map_err(|e| e.to_error_object())
    }

    async fn save_plan(
        &self,
        plan: &Plan,
        previous: Option<&'static str>,
    ) -> Result<(), ErrorObject> {
        let row = plan.clone();
        let changed = self
            .services()?
            .storage
            .run(move |s| s.save_preparation(&row, previous))
            .await
            .map_err(|e| e.to_error_object())?
            .map_err(|e| e.to_error_object())?;
        if changed {
            Ok(())
        } else {
            Err(invalid("This preparation already received a decision."))
        }
    }

    pub(crate) fn invalidate_preparation(&self, owner: &str) {
        lock(&self.preparations).remove(owner);
    }

    pub(super) async fn propose_preparation(
        &self,
        p: WorkspacePrepareParams,
        peer: &Peer,
    ) -> Result<Value, ErrorObject> {
        check_purpose(&p.input.purpose)?;
        let session = self.session(&p.session_id)?;
        let input = to_value(&p.input)?;
        let (root, _, _) = self.claim_native_tool(
            "PrepareWorkspace",
            &p.session_id,
            &p.tool_call_id,
            input
                .as_object()
                .ok_or_else(|| invalid("Invalid preparation."))?,
            peer,
        )?;
        let turn = session
            .root_turn()
            .ok_or_else(|| invalid("A preparation must belong to the current turn."))?;
        let owner = self.session(&root)?;
        let _proposal = owner.proposal_lock.lock().await;
        let facts = self.proposal_facts(&session, p.input.action).await?;
        let mut result = facts.reply.clone();
        // Only a child in the same physical checkout may offer a plan on its parent’s card.
        if session.scope.root_identity() != owner.scope.root_identity()
            || session.scope.root() != owner.scope.root()
            || !facts.candidate
            || !self.project_trusted(&session).await
            || !self
                .preparation_allowed(&session, &p.input, Path::new(&facts.program))
                .await?
        {
            return to_value(&result);
        }
        let digest = &facts.fingerprint;
        let prior = self
            .read_plan(
                &root,
                Some((p.session_id.clone(), turn.clone(), p.tool_call_id.clone())),
            )
            .await?;
        if let Some(prior) = prior {
            result.status = self.effective_status(&prior);
            result.id = Some(prior.id);
        } else if let Some(prior) = self.plan_for_target(&root, digest).await?.filter(|item| {
            matches!(
                self.effective_status(item),
                Status::Pending
                    | Status::Declined
                    | Status::Unknown
                    | Status::Dispatching
                    | Status::Expired
                    | Status::Failed
            )
        }) {
            result.status = self.effective_status(&prior);
            result.id = Some(prior.id);
        } else {
            let plan = pending_plan(p, &session, &facts, turn)?;
            let id = plan.id.clone();
            let live = Live {
                id: id.clone(),
                peer: peer.clone(),
                origin: Arc::clone(&session),
                deadline: self.config.clock.now() + LIFETIME,
                root: piarc_fs::DirectoryBinding::existing_directory(session.scope.root())
                    .map_err(|e| e.to_error_object())?,
            };
            self.save_plan(&plan, None).await?;
            lock(&self.preparations).insert(root, live);
            result.status = Status::Pending;
            result.id = Some(id);
        }
        to_value(&result)
    }

    fn effective_status(&self, plan: &Plan) -> Status {
        // A manual handoff carries no installation authority across a restart.
        if plan.action == PreparationAction::ObtainGit {
            return plan.status;
        }
        let current = lock(&self.preparations).get(&plan.root_session_id).cloned();
        match plan.status {
            Status::Dispatching
                if current
                    .as_ref()
                    .is_none_or(|p| p.id != plan.id || p.peer.is_closed()) =>
            {
                Status::Unknown
            }
            Status::Pending
                if current.as_ref().is_none_or(|p| {
                    p.id != plan.id || p.peer.is_closed() || self.config.clock.now() >= p.deadline
                }) || crate::storage::now_ms() >= plan.expires_at =>
            {
                Status::Expired
            }
            other => other,
        }
    }

    pub(crate) async fn preparation_card(
        &self,
        hub: &crate::sessions::Hub,
        owner: &str,
        busy: bool,
    ) -> Result<Option<Plan>, ErrorObject> {
        let Some(mut plan) = self.read_plan(owner, None).await? else {
            return Ok(None);
        };
        plan.status = self.effective_status(&plan);
        plan.ready = plan.status == Status::Pending && !busy;
        // A real repository on recovery proves its present topology, not who created it.
        if plan.status == Status::Unknown && plan.action == PreparationAction::InstallNode {
            let target = hub.git_state().lock_for(Path::new(&plan.program));
            let _held = target.lock().await;
            plan = self
                .read_plan(owner, None)
                .await?
                .ok_or_else(|| invalid("Missing preparation."))?;
            plan.status = self.effective_status(&plan);
            if plan.action == PreparationAction::InstallNode && plan.status == Status::Unknown {
                self.reconcile_node(&mut plan).await?;
            }
        }
        if plan.status == Status::Unknown
            && plan.action == PreparationAction::GitInit
            && let Ok(s) = self.session(owner)
            && piarc_fs::display(s.scope.root()) == plan.directory
            && let Ok((_, facts)) = self.preparation_facts(&s).await
        {
            plan.top_level = facts.root;
            plan.dirty = facts.dirty;
        }
        Ok(Some(plan))
    }

    pub(crate) async fn decide_preparation(
        &self,
        hub: &crate::sessions::Hub,
        owner: &str,
        id: &str,
        expected: &str,
        decision: PreparationDecision,
    ) -> Result<Plan, ErrorObject> {
        let mut plan = self
            .read_plan(owner, None)
            .await?
            .filter(|p| p.id == id && p.fingerprint == expected && p.root_session_id == owner)
            .ok_or_else(|| {
                invalid("This preparation does not belong to this conversation or revision.")
            })?;
        let target = Path::new(&plan.directory);
        let key = if matches!(
            plan.action,
            PreparationAction::InstallNode | PreparationAction::InstallWheel
        ) {
            Path::new(&plan.program).to_owned()
        } else {
            target.join(".git")
        };
        let lock_target = hub.git_state().lock_for(&key);
        let _held = lock_target.lock().await;
        plan = self
            .read_plan(owner, None)
            .await?
            .filter(|p| p.id == id && p.fingerprint == expected)
            .ok_or_else(|| invalid("The displayed preparation was replaced."))?;
        let status = self.effective_status(&plan);
        if decision == PreparationDecision::Reconsider {
            return self.reconsider(plan, status).await;
        }
        if status != Status::Pending {
            plan.status = status;
            plan.ready = false;
            return Ok(plan);
        }
        let s = self.session(owner)?;
        if plan.action == PreparationAction::ObtainGit {
            return self.recheck_git(hub, plan, &s, decision).await;
        }
        let live = lock(&self.preparations)
            .get(owner)
            .cloned()
            .ok_or_else(|| invalid("The originating connection has ended."))?;
        if s.root_turn().as_deref() != Some(&plan.turn_id) || live.root.verify().is_err() {
            return self.finish_pending(plan, Status::Changed, false).await;
        }
        if decision == PreparationDecision::Decline {
            return self.finish_pending(plan, Status::Declined, true).await;
        }
        if !hub.busy_sessions(s.scope.root()).is_empty() {
            plan.ready = false;
            return Ok(plan);
        }
        let input = PreparationInput {
            action: plan.action,
            purpose: plan.purpose.clone(),
        };
        let facts = self.proposal_facts(&s, plan.action).await?;
        if !facts.candidate || facts.fingerprint != expected {
            return self.finish_pending(plan, Status::Changed, true).await;
        }
        if !self.project_trusted(&s).await
            || !self
                .preparation_allowed(&s, &input, Path::new(&plan.program))
                .await?
            || !self
                .preparation_allowed(&live.origin, &input, Path::new(&plan.program))
                .await?
        {
            return self.finish_pending(plan, Status::Blocked, true).await;
        }
        if !hub.busy_sessions(s.scope.root()).is_empty() {
            plan.ready = false;
            return Ok(plan);
        }
        if self.effective_status(&plan) != Status::Pending || live.root.verify().is_err() {
            return self.finish_pending(plan, Status::Expired, false).await;
        }
        self.dispatch_preparation(hub, plan, &s, &live).await
    }

    async fn recheck_git(
        &self,
        hub: &crate::sessions::Hub,
        mut plan: Plan,
        s: &SessionIo,
        decision: PreparationDecision,
    ) -> Result<Plan, ErrorObject> {
        if decision == PreparationDecision::Decline {
            return self.finish_pending(plan, Status::Declined, true).await;
        }
        if !hub.busy_sessions(s.scope.root()).is_empty() {
            plan.ready = false;
            return Ok(plan);
        }
        let input = PreparationInput {
            action: plan.action,
            purpose: plan.purpose.clone(),
        };
        if !self.project_trusted(s).await
            || !self
                .preparation_allowed(s, &input, Path::new("Git"))
                .await?
        {
            return self.finish_pending(plan, Status::Blocked, true).await;
        }
        let facts = self.proposal_facts(s, plan.action).await?;
        if facts.checkout != plan.checkout_id || facts.fingerprint != plan.fingerprint {
            return self.finish_pending(plan, Status::Changed, true).await;
        }
        if let Some(program) = facts.reply.program
            && program.availability == piarc_protocol::workspace::Availability::Available
            && let (Some(path), Some(version)) = (program.path, program.version)
        {
            plan.program = path;
            plan.version = version;
            plan.reason = Some("verifiedExistingGit".into());
            return self.finish_pending(plan, Status::Succeeded, true).await;
        }
        plan.reason = Some("gitStillMissing".into());
        self.save_plan(&plan, Some("pending")).await?;
        plan.ready = true;
        Ok(plan)
    }

    async fn reconsider(&self, mut plan: Plan, status: Status) -> Result<Plan, ErrorObject> {
        if !matches!(
            status,
            Status::Declined | Status::Changed | Status::Expired | Status::Blocked | Status::Failed
        ) {
            plan.status = status;
            return Ok(plan);
        }
        let previous = match plan.status {
            Status::Failed => "failed",
            Status::Declined => "declined",
            Status::Changed => "changed",
            Status::Blocked => "blocked",
            Status::Pending => "pending",
            Status::Expired => "expired",
            _ => return Err(invalid("This plan cannot be reopened.")),
        };
        let session = self.session(&plan.root_session_id)?;
        if piarc_fs::display(session.scope.root()) != plan.directory
            || !self.project_trusted(&session).await
        {
            return Err(invalid("This checkout cannot reopen the plan."));
        }
        plan.status = Status::Reconsidered;
        self.save_plan(&plan, Some(previous)).await?;
        self.audit_preparation(&plan).await?;
        self.resume_preparation(&plan);
        Ok(plan)
    }

    async fn dispatch_preparation(
        &self,
        hub: &crate::sessions::Hub,
        mut plan: Plan,
        s: &SessionIo,
        live: &Live,
    ) -> Result<Plan, ErrorObject> {
        let attempt = self
            .preparation_observation(&live.origin, &plan)
            .await
            .map_err(|e| e.to_error_object())?
            .ok_or_else(|| invalid("A durable preparation receipt is required."))?;
        plan.attempt_id = Some(attempt.id());
        plan.status = Status::Dispatching;
        self.save_plan(&plan, Some("pending")).await?;
        let (status, evidence) = if plan.action == PreparationAction::InstallWheel {
            use piarc_protocol::verification::VerificationStatus as V;
            match self.install_wheel(hub, s, &plan, live).await {
                Ok(()) => (Status::Succeeded, V::Succeeded),
                Err(reason) => {
                    plan.reason = Some(reason.into());
                    if reason == "partialPublication" {
                        (Status::Unknown, V::Unknown)
                    } else {
                        (Status::Failed, V::Failed)
                    }
                }
            }
        } else if plan.action == PreparationAction::InstallNode {
            use piarc_protocol::verification::VerificationStatus as V;
            match self.install_node(hub, s, &plan, live).await {
                Ok(()) => (Status::Succeeded, V::Succeeded),
                Err(reason) => {
                    plan.reason = Some(reason.to_owned());
                    if matches!(reason, "activation" | "cancelled") {
                        (Status::Unknown, V::Unknown)
                    } else {
                        (Status::Failed, V::Failed)
                    }
                }
            }
        } else {
            let actual = self.initialize_git(s, &plan, live, hub).await;
            let verified = matches!(actual, Ok((_, Some(_))));
            plan.reason = actual.as_ref().err().map(|e| crate::git::clean(&e.message));
            if let Ok((top, dirty)) = actual {
                plan.top_level = Some(top);
                plan.dirty = dirty;
            }
            if verified {
                (
                    Status::Succeeded,
                    piarc_protocol::verification::VerificationStatus::Succeeded,
                )
            } else {
                (
                    Status::Unknown,
                    piarc_protocol::verification::VerificationStatus::Unknown,
                )
            }
        };
        attempt
            .command_end(evidence, None, None, None)
            .await
            .map_err(|e| e.to_error_object())?;
        plan.status = status;
        self.save_plan(&plan, Some("dispatching")).await?;
        self.audit_preparation(&plan).await?;
        self.invalidate_preparation(&plan.root_session_id);
        if plan.action == PreparationAction::GitInit {
            hub.git_changed(s.scope.root());
        }
        self.resume_preparation(&plan);
        Ok(plan)
    }

    async fn finish_pending(
        &self,
        mut plan: Plan,
        status: Status,
        wake: bool,
    ) -> Result<Plan, ErrorObject> {
        plan.status = status;
        self.save_plan(&plan, Some("pending")).await?;
        self.audit_preparation(&plan).await?;
        self.invalidate_preparation(&plan.root_session_id);
        if wake {
            self.resume_preparation(&plan);
        }
        Ok(plan)
    }

    async fn audit_preparation(&self, p: &Plan) -> Result<(), ErrorObject> {
        self.services()?.record("permission",&p.session_id,Path::new(&p.directory),
            &json!({"tool":"PrepareWorkspace","step":"scopedPreparation","call":p.tool_call_id,"id":p.id,"fingerprint":p.fingerprint,"decision":p.status,"attemptId":p.attempt_id})).await
    }

    fn resume_preparation(&self, p: &Plan) {
        let facts = json!({"preparationResult":p.status,"action":p.action,"originalCall":p.tool_call_id,"attemptId":p.attempt_id,"directory":p.directory,"topLevel":p.top_level,"dirty":p.dirty,"reason":p.reason,"program":p.program,"version":p.version});
        let source = if p.status == Status::Reconsidered {
            format!("{}:reconsider", p.id)
        } else {
            p.id.clone()
        };
        self.tasks.add_notice(
            &p.root_session_id,
            Notice {
                key: format!("preparation:{source}"),
                source,
                kind: piarc_protocol::context::ReminderType::PreparationResult,
                text: facts.to_string(),
                wake: true,
            },
        );
    }

    fn current_delivery(&self, p: &Plan, live: &Live) -> bool {
        !live.peer.is_closed()
            && self.config.clock.now() < live.deadline
            && crate::storage::now_ms() < p.expires_at
            && self
                .session(&p.root_session_id)
                .is_ok_and(|s| s.root_turn().as_deref() == Some(&p.turn_id))
            && lock(&self.preparations)
                .get(&p.root_session_id)
                .is_some_and(|v| v.id == p.id && v.peer.same_connection(&live.peer))
    }

    async fn initialize_git(
        &self,
        s: &SessionIo,
        p: &Plan,
        live: &Live,
        hub: &crate::sessions::Hub,
    ) -> Result<(String, Option<bool>), ErrorObject> {
        let staging = self.config.data_dir.join("preparation-staging");
        std::fs::create_dir_all(&staging).map_err(|_| invalid("Cannot stage the Git metadata."))?;
        let private = staging.join(&p.id);
        std::fs::create_dir(&private)
            .map_err(|_| invalid("Cannot reserve private Git staging."))?;
        let runner = piarc_git::Git::new(
            Arc::new(piarc_exec::ProcessTreeSpawner),
            p.program.clone().into(),
            git_env(&self.command_environment().await),
        );
        let built = runner
            .exec(
                &private,
                &["init", "--template=", "--initial-branch=main", "."],
                piarc_git::ExecOptions::timeout(Duration::from_secs(15)),
            )
            .await;
        if !built.is_ok_and(|o| o.success()) {
            return match std::fs::remove_dir(&private) {
                Ok(()) => Err(invalid("Git could not initialize private metadata.")),
                Err(_) => Err(invalid(
                    "Git initialization left private staging for inspection.",
                )),
            };
        }
        let stage =
            piarc_fs::GitMetadataStage::capture(&private).map_err(|e| e.to_error_object())?;
        let result = async {
            if let Some(observer) = &self.config.observer {
                observer.before_preparation_publish().await;
            }
            let (checkout, facts) = self.preparation_facts(s).await?;
            let input = PreparationInput {
                action: p.action,
                purpose: p.purpose.clone(),
            };
            if !facts.initialization_candidate
                || fingerprint(&checkout, s.scope.root(), &facts) != p.fingerprint
                || !self.current_delivery(p, live)
                || !hub.busy_sessions(s.scope.root()).is_empty()
                || !self.project_trusted(s).await
                || !self
                    .preparation_allowed(s, &input, Path::new(&p.program))
                    .await?
                || !self
                    .preparation_allowed(&live.origin, &input, Path::new(&p.program))
                    .await?
            {
                return Err(invalid("The preparation changed before publication."));
            }
            hub.publish_preparation(s.scope.root(), || {
                if !piarc_git::resolve(s.scope.root())
                    .is_ok_and(|repo| repo.kind == piarc_git::CheckoutKind::NotGit)
                    || !self.current_delivery(p, live)
                {
                    return Err(invalid("The checkout changed before publication."));
                }
                live.root
                    .create_git_metadata(&stage, &format!(".piarc-git-{}.tmp", p.id))
                    .map_err(|e| e.to_error_object())
            })?;
            let (_, facts) = self.preparation_facts(s).await?;
            if facts.topology != GitTopology::Repository
                || facts.root.as_deref() != Some(&p.directory)
                || facts.unborn != Some(true)
                || facts.common_dir.as_deref()
                    != Some(&piarc_fs::display(&s.scope.root().join(".git")))
            {
                return Err(invalid("The created repository needs verification."));
            }
            Ok((p.directory.clone(), facts.dirty))
        }
        .await;
        stage
            .cleanup()
            .map_err(|_| invalid("Private Git staging changed and needs inspection."))?;
        result
    }
}
