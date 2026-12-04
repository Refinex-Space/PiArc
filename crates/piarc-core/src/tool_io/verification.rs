//! Verification is attached after authorization and read back only on the owning history page.
use super::recovery;
use super::{SessionIo, ToolIo, lock};
use crate::error::{Error, Result};
use crate::storage::{Storage, now_ms};
use piarc_fs::Scope;
use piarc_protocol::browser::BrowserRunAnswer;
use piarc_protocol::history::HistoryWindow;
use piarc_protocol::turn::Item;
use piarc_protocol::verification::{
    Applicability as A, PageObservation, TranscriptWindow, VerificationEvidence as Fact,
    VerificationKind as Kind, VerificationStatus as Status,
};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};

pub(super) mod node;

#[derive(Clone)]
pub(crate) struct Attempt {
    storage: Storage,
    record: Arc<Mutex<Fact>>,
    pub(super) runner: Option<node::Selected>,
    io: ToolIo,
}
impl std::fmt::Debug for Attempt {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Attempt")
            .field("id", &self.id())
            .finish_non_exhaustive()
    }
}

fn digest(bytes: &[u8]) -> String {
    piarc_checkpoint::to_hex(&piarc_checkpoint::hash_of(bytes))
}
fn checkout(scope: &Scope) -> Option<String> {
    Some(digest(
        format!("{:?}:{:?}", scope.root(), scope.root_identity()).as_bytes(),
    ))
}
fn place(scope: &Scope, cwd: &Path) -> Option<String> {
    let path = cwd
        .strip_prefix(scope.root())
        .ok()?
        .to_str()?
        .replace('\\', "/");
    (path.len() <= 256).then(|| {
        if path.is_empty() {
            ".".to_owned()
        } else {
            path
        }
    })
}
struct Target<'a> {
    id: &'a str,
    call: &'a str,
    kind: Kind,
    target: &'a str,
    declared: Option<&'a serde_json::Value>,
    allow_node: bool,
    sandboxed: Option<bool>,
}
#[derive(Default)]
struct Sample {
    revision: Option<(String, Option<String>)>,
    files: BTreeMap<String, String>,
    context: String,
}
impl Sample {
    fn digest(&self, paths: &[String]) -> Option<String> {
        let (revision, _) = self.revision.as_ref()?;
        if paths.is_empty() {
            return None;
        }
        let selected = paths
            .iter()
            .map(|p| Some((p, self.files.get(p)?)))
            .collect::<Option<Vec<_>>>()?;
        Some(digest(
            serde_json::json!([revision, self.context, selected])
                .to_string()
                .as_bytes(),
        ))
    }
}
impl SessionIo {
    pub(super) fn root_turn(&self) -> Option<String> {
        self.subagent
            .as_ref()
            .map_or_else(|| lock(&self.turn).clone(), |link| link.root_turn.clone())
    }
}
impl ToolIo {
    pub(super) async fn command_observation(
        &self,
        session: &SessionIo,
        p: &piarc_protocol::exec::ExecRunParams,
        cwd: &Path,
        sandboxed: bool,
        declared: Option<&serde_json::Value>,
    ) -> std::result::Result<Option<Attempt>, piarc_protocol::ErrorObject> {
        let Some(origin) = &p.origin else {
            return Ok(None);
        };
        let target = Target {
            id: &p.session_id.0,
            call: &origin.tool_call_id,
            kind: Kind::Command,
            sandboxed: Some(sandboxed),
            target: &p.command,
            declared,
            allow_node: !p.terminal
                && p.shell.unwrap_or(piarc_protocol::exec::ExecShell::Bash)
                    == piarc_protocol::exec::ExecShell::Bash,
        };
        self.begin_observation(session, cwd, target)
            .await
            .map_err(|e| e.to_error_object())
    }
    pub(super) async fn preparation_observation(
        &self,
        s: &SessionIo,
        plan: &piarc_protocol::preparation::PreparationPlan,
    ) -> Result<Option<Attempt>> {
        self.begin_observation(
            s,
            s.scope.root(),
            Target {
                id: &plan.session_id,
                call: &plan.tool_call_id,
                kind: Kind::Preparation,
                target: &plan.fingerprint,
                sandboxed: None,
                declared: None,
                allow_node: false,
            },
        )
        .await
    }

    pub(super) async fn browser_observation(
        &self,
        session: &SessionIo,
        p: &piarc_protocol::browser::BrowserRunParams,
    ) -> std::result::Result<Option<Attempt>, piarc_protocol::ErrorObject> {
        let target = Target {
            id: &p.session_id.0,
            call: &p.origin.tool_call_id,
            kind: Kind::Browser,
            sandboxed: None,
            target: &p.script,
            declared: None,
            allow_node: false,
        };
        self.begin_observation(session, session.scope.cwd(), target)
            .await
            .map_err(|e| e.to_error_object())
    }
    async fn begin_observation(
        &self,
        session: &SessionIo,
        cwd: &Path,
        input: Target<'_>,
    ) -> Result<Option<Attempt>> {
        let Some(services) = &self.policy else {
            return Ok(None);
        };
        let root = session
            .subagent
            .as_ref()
            .map_or(input.id, |link| link.root_id.as_str());
        let turn = lock(&session.turn).clone();
        let root_turn = session.root_turn();
        let runner = if input.allow_node {
            self.selected_node(&session.scope, input.target, cwd).await
        } else {
            None
        };
        let paths = runner
            .as_ref()
            .and_then(|n| n.paths(&session.scope, cwd, input.declared))
            .unwrap_or_default();
        let sample = self.sample_inputs(input.id, paths.clone()).await?;
        let input_digest = sample.digest(&paths);
        let input_paths = if input_digest.is_some() {
            paths
        } else {
            Vec::new()
        };
        let fact = Fact {
            attempt_id: crate::sessions::new_session_id()?,
            root_session_id: root.into(),
            session_id: input.id.into(),
            turn_id: turn,
            root_turn_id: root_turn,
            tool_call_id: input.call.into(),
            kind: input.kind,
            status: Status::Running,
            applicability: if matches!(input.kind, Kind::Browser | Kind::Preparation) {
                A::ObservationOnly
            } else {
                A::ScopeUnknown
            },
            started_at: now_ms(),
            ended_at: None,
            sandboxed: input.sandboxed,
            platform: format!("{}/{}", std::env::consts::OS, std::env::consts::ARCH),
            target_digest: digest(input.target.as_bytes()),
            checkout_id: checkout(&session.scope),
            cwd: place(&session.scope, cwd),
            environment_digest: runner.as_ref().and_then(node::Selected::identity),
            input_digest,
            git_commit: sample.revision.and_then(|(_, head)| head),
            input_paths,
            task_id: None,
            exit_code: None,
            signal: None,
            tests: None,
            test_status: None,
            checks: Vec::new(),
            waiting_for_user: false,
        };
        let attempt = Attempt {
            storage: services.storage.clone(),
            record: Arc::new(Mutex::new(fact)),
            runner,
            io: self.clone(),
        };
        let declared_inputs = input
            .declared
            .and_then(serde_json::Value::as_array)
            .is_some_and(|a| !a.is_empty());
        let row = lock(&attempt.record).clone();
        self.admit_attempt(services, row, declared_inputs).await?;
        Ok(Some(attempt))
    }

    async fn admit_attempt(
        &self,
        services: &super::policy::Services,
        row: Fact,
        declared_inputs: bool,
    ) -> Result<()> {
        let previous = services
            .storage
            .run(move |s| -> piarc_store::Result<_> {
                if let Some(fact) = s.handed_over_attempt(&row)? {
                    return Ok(Some((Some(fact), false)));
                }
                if declared_inputs && let Some(red) = s.unchanged_failed_test(&row)? {
                    return Ok(Some((Some(red), true)));
                }
                if s.claim_verification(&row)? {
                    return Ok(None);
                }
                let turn = row.turn_id.as_ref().or(row.root_turn_id.as_ref());
                let recorded = match turn {
                    Some(turn) => s.verification_for_call(
                        &row.root_session_id,
                        &row.session_id,
                        turn,
                        &row.tool_call_id,
                    )?,
                    None => None,
                };
                Ok(Some((
                    recorded.filter(|f| f.kind == row.kind && f.target_digest == row.target_digest),
                    false,
                )))
            })
            .await??;
        if let Some((recorded, red)) = previous {
            let mut decision = self.observed_delivery(recorded.as_ref());
            if red {
                decision.reason = piarc_protocol::recovery::RecoveryReason::NoProgress;
                decision.action = piarc_protocol::recovery::RecoveryAction::ChangeInput;
            }
            let kind = if decision.delivery == piarc_protocol::recovery::Delivery::ResultKnown {
                piarc_protocol::ErrorKind::InvalidRequest
            } else {
                piarc_protocol::ErrorKind::Uncertain
            };
            return Err(Error::feature(&recovery::failure(
                kind,
                if red {
                    "The selected tests already failed on the same sampled inputs. Inspect the failure or change the inputs before running them again."
                } else {
                    "This tool call already has a dispatch record. Check the original attempt before taking further action."
                },
                &decision,
            )));
        }
        Ok(())
    }

    async fn sample_inputs(&self, id: &str, paths: Vec<String>) -> Result<Sample> {
        if paths.is_empty() {
            return Ok(Sample::default());
        }
        let Some(session) = self.session(id).ok() else {
            return Ok(Sample::default());
        };
        let scope = session.scope.project_root();
        let rules = self
            .read_deny(&session)
            .await
            .map_err(|e| Error::feature(&e))?;
        let effective = self
            .sandbox_effective(&session)
            .await
            .map_err(|e| Error::feature(&e))?;
        let sandbox = effective.resolved.deny_read_paths();
        let context = digest(
            serde_json::json!([
                std::env::consts::OS,
                std::env::consts::ARCH,
                effective.active(),
                sandbox,
                effective.extra_dirs,
                effective.resolved.allowed_domains,
                effective.resolved.managed_domains_only
            ])
            .to_string()
            .as_bytes(),
        );
        let allowed = paths
            .into_iter()
            .filter(|rel| {
                let path = scope.root().join(rel);
                !rules.as_ref().is_some_and(|r| r.restricted_evidence(&path))
                    && !sandbox.iter().any(|d| path.starts_with(d))
            })
            .collect::<Vec<_>>();
        if allowed.is_empty() {
            return Ok(Sample::default());
        }
        let revision = self.verification_revision(&scope).await;
        let files =
            tokio::task::spawn_blocking(move || piarc_fs::verification_files(&scope, &allowed))
                .await
                .map_err(|e| Error::Internal {
                    reason: format!("verification worker failed: {e}"),
                })?;
        Ok(Sample {
            revision,
            files,
            context,
        })
    }

    async fn verification_revision(&self, scope: &Scope) -> Option<(String, Option<String>)> {
        let mut repository = false;
        for dir in scope.root().ancestors() {
            if dir.join(".git").try_exists().ok()? {
                repository = true;
                break;
            }
        }
        if !repository {
            return Some(("noGit".into(), None));
        }
        let git = self.git_runner(scope.root()).await.ok()?;
        let reader = piarc_git::Reader::open(git, scope.root()).await.ok()??;
        let commit = reader.repo_head().await.ok()?.unwrap_or_default();
        let head = reader
            .run(
                &["symbolic-ref", "-q", "HEAD"],
                piarc_git::ExecOptions::default(),
            )
            .await
            .ok()?;
        if !head.success() && head.code != Some(1) {
            return None;
        }
        Some((
            digest(format!("{commit}/{}", digest(&head.stdout)).as_bytes()),
            (!commit.is_empty()).then_some(commit),
        ))
    }

    /// Add observations from Core only. Host/old history can contribute references, never rows.
    pub(crate) async fn verified_window(
        &self,
        root: &str,
        id: &str,
        history: HistoryWindow,
    ) -> Result<serde_json::Value> {
        self.verified_window_with_reader(root, id, id, history)
            .await
    }

    /// A parent goal can re-check inputs already observed in its own checkout, under the
    /// parent's current read permissions. Receipt ownership stays bound to the actual worker.
    pub(crate) async fn verified_goal_worker_window(
        &self,
        root: &str,
        child: &str,
        history: HistoryWindow,
    ) -> Result<serde_json::Value> {
        self.verified_window_with_reader(root, child, root, history)
            .await
    }
    async fn verified_window_with_reader(
        &self,
        root: &str,
        id: &str,
        reader: &str,
        history: HistoryWindow,
    ) -> Result<serde_json::Value> {
        let services = self.policy.as_ref().ok_or_else(|| Error::Internal {
            reason: "verification storage unavailable".into(),
        })?;
        let (owner, session) = (root.to_owned(), id.to_owned());
        let mut rows = services
            .storage
            .run(move |s| owned_page(s, &owner, &session, history))
            .await??;
        for row in &mut rows.1 {
            if row.task_id.is_some() && matches!(row.status, Status::Running | Status::Interrupted)
            {
                let observed = self.observed_delivery(Some(row));
                if let Some(status) = observed.status {
                    row.status = status;
                    row.exit_code = observed.exit_code;
                }
            }
        }
        if rows.1.iter().any(|r| r.applicability == A::InputsMatch) {
            let scope = self.scope(reader);
            let current_env = if let Some(s) = &scope {
                self.node_environment(s, s.root())
                    .await
                    .and_then(|n| n.identity())
            } else {
                None
            };
            let here = scope.as_ref().and_then(checkout);
            let paths = rows
                .1
                .iter()
                .filter(|r| {
                    r.applicability == A::InputsMatch && here.is_some() && here == r.checkout_id
                })
                .flat_map(|r| r.input_paths.iter().cloned())
                .collect::<BTreeSet<_>>();
            let sample = self
                .sample_inputs(reader, paths.into_iter().collect())
                .await?;
            for row in &mut rows.1 {
                if row.applicability != A::InputsMatch {
                    continue;
                }
                let stamp = sample.digest(&row.input_paths);
                row.applicability = if here.is_some() && here != row.checkout_id {
                    A::NotApplicable
                } else if here.is_none() || stamp.is_none() || current_env.is_none() {
                    A::ScopeUnknown
                } else if row.input_digest != stamp || current_env != row.environment_digest {
                    A::Stale
                } else {
                    A::InputsMatch
                };
            }
        }
        serde_json::to_value(TranscriptWindow {
            history: rows.0,
            verification: rows.1,
        })
        .map_err(|e| Error::Internal {
            reason: e.to_string(),
        })
    }
}

fn preparation_on_page(
    store: &piarc_store::Store,
    root: &str,
    session: &str,
    entry: &piarc_protocol::history::HistoryItem,
) -> piarc_store::Result<Option<Fact>> {
    if let Item::DynamicToolCall {
        tool,
        arguments,
        output: Some(output),
        item_id,
        ..
    } = &entry.item
        && tool == "PrepareWorkspace"
        && let Some(turn) = entry.turn_id.as_ref()
        && let Some(plan) = store.preparation(root, Some((session, &turn.0, &item_id.0)))?
        && serde_json::from_str::<serde_json::Value>(output).is_ok_and(|v| v["id"] == plan.id)
        && arguments.get("action") == Some(&serde_json::json!(plan.action))
        && arguments.get("purpose").and_then(serde_json::Value::as_str) == Some(&plan.purpose)
        && let Some(id) = plan.attempt_id.as_deref()
        && let Some(fact) = store.verification(root, session, id)?
        && fact.kind == Kind::Preparation
        && fact.turn_id.as_ref() == Some(&turn.0)
        && fact.target_digest == digest(plan.fingerprint.as_bytes())
    {
        return Ok(Some(fact));
    }
    Ok(None)
}

fn owned_page(
    store: &piarc_store::Store,
    root: &str,
    session: &str,
    mut history: HistoryWindow,
) -> piarc_store::Result<(HistoryWindow, Vec<Fact>)> {
    let mut rows = Vec::new();
    let mut seen = HashSet::new();
    for entry in &mut history.items {
        let reference = entry.verification_id.take();
        if let Some(fact) = preparation_on_page(store, root, session, entry)?
            && seen.insert(fact.attempt_id.clone())
        {
            entry.verification_id = Some(fact.attempt_id.clone());
            rows.push(fact);
            continue;
        }
        let (kind, target) = match &entry.item {
            Item::CommandExecution { command, .. } => (Kind::Command, command.as_str()),
            Item::Browser { arguments, .. } => {
                let Some(script) = arguments.get("script").and_then(serde_json::Value::as_str)
                else {
                    continue;
                };
                (Kind::Browser, script)
            }
            _ => continue,
        };
        let turn = entry.turn_id.as_ref().map(|t| t.0.as_str());
        let call = &entry.item.item_id().0;
        let fact = match (reference, turn) {
            (Some(id), _) if id.len() <= 64 => store.verification(root, session, &id)?,
            (None, Some(turn))
                if root == session
                    && matches!(
                        entry.item.status(),
                        piarc_protocol::turn::ItemStatus::Interrupted
                            | piarc_protocol::turn::ItemStatus::Failed
                    ) =>
            {
                store.unresolved_verification(session, turn, call)?
            }
            _ => None,
        };
        let Some(fact) = fact else { continue };
        if fact.kind != kind
            || &fact.tool_call_id != call
            || fact.target_digest != digest(target.as_bytes())
            || (root == session && fact.turn_id.as_deref() != turn)
            || seen.contains(&fact.attempt_id)
        {
            continue;
        }
        if let Item::Browser { checks, .. } = &entry.item
            && (checks.len() != fact.checks.len()
                || !checks
                    .iter()
                    .zip(&fact.checks)
                    .all(|(raw, checked)| check_digest(raw) == checked.digest))
        {
            continue;
        }
        if root != session
            && fact.turn_id.is_none()
            && !store.unique_child_verification(root, session, call)?
        {
            continue;
        }
        seen.insert(fact.attempt_id.clone());
        entry.verification_id = Some(fact.attempt_id.clone());
        rows.push(fact);
    }
    Ok((history, rows))
}

fn case_outcome(
    status: Status,
    c: &piarc_protocol::verification::NodeTestCounts,
) -> piarc_protocol::verification::CaseOutcome {
    use piarc_protocol::verification::CaseOutcome;
    if status == Status::Interrupted || c.cancelled > 0 {
        CaseOutcome::Interrupted
    } else if c.failed > 0 {
        CaseOutcome::Failed
    } else if status != Status::Succeeded {
        CaseOutcome::Unknown
    } else if c.passed > 0 {
        CaseOutcome::Passed
    } else {
        CaseOutcome::NoCases
    }
}

fn check_digest(check: &piarc_protocol::browser::BrowserCheck) -> String {
    // The fixed JSON array separates field values. Console/request diagnostics are independent of
    // the assertion and may be absent in an older client.
    let encoded = serde_json::json!([
        check.selector,
        check.expected,
        check.actual,
        check.passed,
        check.origin,
        check.width,
        check.sampled_at
    ]);
    digest(encoded.to_string().as_bytes())
}

impl Attempt {
    pub(super) fn id(&self) -> String {
        lock(&self.record).attempt_id.clone()
    }
    async fn save_terminal(&self) -> Result<()> {
        let fact = lock(&self.record).clone();
        self.storage
            .run(move |s| s.put_verification(&fact, false))
            .await??;
        Ok(())
    }
    pub(super) async fn returned(
        &self,
        result: &mut std::result::Result<
            piarc_protocol::exec::ExecRunResult,
            piarc_protocol::ErrorObject,
        >,
    ) -> Result<()> {
        match result {
            Ok(r) => {
                if let Some(task) = &r.task {
                    self.background(&task.task_id).await?;
                } else {
                    let status = if r.killed || r.signal.is_some() {
                        Status::Interrupted
                    } else if r.outcome == Some(piarc_protocol::exec::CommandOutcome::Success) {
                        Status::Succeeded
                    } else {
                        Status::Failed
                    };
                    self.command_end(status, r.exit_code, r.signal, None)
                        .await?;
                    r.observed_tests = self.runner.as_ref().and_then(node::Selected::counts);
                }
                r.verification_id = Some(self.id());
                Ok(())
            }
            Err(e) => {
                let status = if e
                    .data
                    .details
                    .as_ref()
                    .is_some_and(|d| d["recovery"]["delivery"] == "notDispatched")
                {
                    Status::NotRun
                } else if e.data.kind == piarc_protocol::ErrorKind::Cancelled {
                    Status::Interrupted
                } else {
                    Status::Unknown
                };
                self.command_end(status, None, None, None).await
            }
        }
    }
    pub(super) async fn background(&self, task: &str) -> Result<()> {
        lock(&self.record).task_id = Some(task.into());
        let (id, task) = (self.id(), task.to_owned());
        self.storage
            .run(move |s| s.bind_verification_task(&id, &task))
            .await??;
        Ok(())
    }
    pub(crate) async fn command_end(
        &self,
        status: Status,
        exit: Option<i32>,
        signal: Option<i32>,
        task: Option<&str>,
    ) -> Result<()> {
        let after = self.end_inputs().await?;
        self.finish_command(status, exit, signal, task, after)
    }
    pub(super) async fn end_inputs(&self) -> Result<Option<String>> {
        let (id, paths) = {
            let r = lock(&self.record);
            (r.session_id.clone(), r.input_paths.clone())
        };
        Ok(self
            .io
            .sample_inputs(&id, paths.clone())
            .await?
            .digest(&paths))
    }
    pub(super) fn finish_command(
        &self,
        status: Status,
        exit: Option<i32>,
        signal: Option<i32>,
        task: Option<&str>,
        after: Option<String>,
    ) -> Result<()> {
        let environment = self.runner.as_ref().and_then(node::Selected::identity);
        {
            let mut r = lock(&self.record);
            r.applicability = match (&r.input_digest, &after, &r.environment_digest, &environment) {
                (Some(a), Some(b), Some(c), Some(d)) if a != b || c != d => A::ChangedDuringRun,
                (Some(_), Some(_), Some(_), Some(_)) => A::InputsMatch,
                _ => A::ScopeUnknown,
            };
            r.status = status;
            r.exit_code = exit;
            r.signal = signal;
            r.ended_at = Some(now_ms());
            if let Some(task) = task {
                r.task_id = Some(task.to_owned());
            }
            r.tests = self.runner.as_ref().and_then(node::Selected::counts);
            r.test_status = r.tests.as_ref().map(|c| case_outcome(status, c));
        }
        let fact = lock(&self.record).clone();
        self.storage.with(|s| s.put_verification(&fact, false))??;
        Ok(())
    }

    pub(super) async fn browser_end(&self, answer: Option<&BrowserRunAnswer>) -> Result<()> {
        {
            let mut r = lock(&self.record);
            r.ended_at = Some(now_ms());
            r.status = match answer {
                None => Status::Interrupted,
                Some(a) if a.error.is_some() || a.checks.iter().any(|c| !c.passed) => {
                    Status::Failed
                }
                Some(a) if a.waiting_for_user => Status::WaitingForUser,
                Some(a) if a.checks.is_empty() => Status::NotRun,
                Some(_) => Status::Succeeded,
            };
            if let Some(a) = answer {
                r.waiting_for_user = a.waiting_for_user;
                r.checks = a
                    .checks
                    .iter()
                    .take(16)
                    .enumerate()
                    .map(|(i, c)| PageObservation {
                        index: u32::try_from(i).unwrap_or(u32::MAX),
                        passed: c.passed,
                        width: c.width,
                        sampled_at: c.sampled_at,
                        digest: check_digest(c),
                    })
                    .collect();
            }
        }
        self.save_terminal().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn record(root: &str, id: &str, attempt: &str, turn: Option<&str>) -> Fact {
        serde_json::from_value(
            json!({"attemptId":attempt,"rootSessionId":root,"sessionId":id,"turnId":turn,
            "toolCallId":"same","kind":"command","status":"running","applicability":"scopeUnknown",
            "startedAt":5,"platform":"fixture","targetDigest":digest(b"true")}),
        )
        .unwrap()
    }
    fn history(reference: Option<&str>, turn: &str) -> HistoryWindow {
        serde_json::from_value(json!({"start":0,"total":1,"verification":[{"status":"succeeded"}],"items":[
            {"entryId":"entry","turnId":turn,"verificationId":reference,"item":{"type":"commandExecution","itemId":"same",
                "status":"completed","tool":"Bash","arguments":{"command":"true"},"command":"true"}}]})).unwrap()
    }
    #[test]
    fn forged_references_legacy_history_and_ambiguous_worker_calls_cannot_mint_facts() {
        let s = piarc_store::Store::open_in_memory(0).unwrap();
        let a = record("r", "r", "one", Some("first"));
        s.reserve_verification(&a).unwrap();
        for h in [
            history(None, "first"),
            history(Some("one"), "second"),
            history(Some("forged"), "first"),
        ] {
            let (h, v) = owned_page(&s, "r", "r", h).unwrap();
            assert!(v.is_empty());
            assert!(h.items[0].verification_id.is_none());
        }
        let worker = record("r", "child", "a", None);
        s.reserve_verification(&worker).unwrap();
        let (_, facts) = owned_page(&s, "r", "child", history(Some("a"), "host-label")).unwrap();
        assert_eq!(facts.len(), 1);
        assert!(facts[0].turn_id.is_none());
        s.reserve_verification(&record("r", "child", "b", None))
            .unwrap();
        assert!(
            owned_page(&s, "r", "child", history(Some("a"), "next"))
                .unwrap()
                .1
                .is_empty()
        );
    }
    #[test]
    fn restart_marks_unobserved_termination_and_late_callbacks_cannot_resurrect_deleted_rows() {
        let mut s = piarc_store::Store::open_in_memory(0).unwrap();
        let mut fact = record("r", "r", "a", Some("turn"));
        s.reserve_verification(&fact).unwrap();
        s.interrupt_verification().unwrap();
        let cold = s.verification("r", "r", "a").unwrap().unwrap();
        assert_eq!(cold.status, Status::Interrupted);
        assert!(cold.ended_at.is_none());
        assert!(cold.exit_code.is_none());
        fact.status = Status::Succeeded;
        fact.exit_code = Some(0);
        s.put_verification(&fact, false).unwrap();
        assert_eq!(s.verification("r", "r", "a").unwrap().unwrap(), cold);
        s.remove_session("r").unwrap();
        s.put_verification(&fact, false).unwrap();
        assert!(s.verification("r", "r", "a").unwrap().is_none());
    }
}
