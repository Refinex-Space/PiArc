//! A single authority for locally scheduled work. Both AHP proposals and UI use this service.
mod calendar;
mod create;
mod resources;
mod tools;
mod worker;
use crate::error::{Error, Result};
use crate::events::Event;
use crate::sessions::{Ctx, new_session_id};
use calendar::invalid;
use piarc_protocol::automation::*;
use piarc_store::automations::{Change, Ledger, LedgerError};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use tokio::sync::Notify;
pub(crate) use tools::host_command;

#[derive(Clone)]
pub(crate) struct Service {
    ledger: Arc<Mutex<Ledger>>,
    wake: Arc<Notify>,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub(crate) active: Arc<Mutex<HashMap<String, ActiveRun>>>,
}
#[derive(Clone)]
pub(crate) struct ActiveRun {
    pub session: String,
    pub turn: String,
    pub engaged: bool,
    pub fence: i64,
    pub expires: i64,
    pub waiting_since: Option<i64>,
    pub requests: i64,
    pub condition: Option<String>,
    pub identity: String,
    pub write: bool,
    pub resources: AutomationResources,
    pub remaining: u32,
    pub evidence: Vec<String>,
    pub report: Option<piarc_protocol::automation::AutomationAnswer>,
    pub cancel: tokio_util::sync::CancellationToken,
}
impl Service {
    pub(crate) fn open(path: &Path, now: Arc<dyn Fn() -> i64 + Send + Sync>) -> Result<Self> {
        Ok(Self {
            ledger: Arc::new(Mutex::new(Ledger::open(path).map_err(db_error)?)),
            wake: Arc::default(),
            now,
            active: Arc::default(),
        })
    }
    async fn db<T: Send + 'static>(
        &self,
        op: impl FnOnce(&mut Ledger) -> std::result::Result<T, LedgerError> + Send + 'static,
    ) -> Result<T> {
        let ledger = self.ledger.clone();
        tokio::task::spawn_blocking(move || {
            op(&mut ledger.lock().unwrap_or_else(PoisonError::into_inner))
        })
        .await
        .map_err(|_| Error::Internal {
            reason: "automation database worker failed".into(),
        })?
        .map_err(db_error)
    }
    pub(crate) async fn invalidate(&self, ctx: &Ctx) -> Result<()> {
        self.wake.notify_one();
        ctx.events
            .send(Event::from_json(
                crate::route::RouteKey::automations(),
                &json!({"changed":true}),
            )?)
            .await
    }
    pub(crate) async fn approval(
        &self,
        session: &str,
        waiting: bool,
        events: &crate::events::EventSender,
    ) -> Result<()> {
        let now = (self.now)();
        let ticket = {
            let mut runs = self.active.lock().unwrap_or_else(PoisonError::into_inner);
            let Some((id, r)) = runs
                .iter_mut()
                .find(|(_, r)| r.engaged && r.session == session)
            else {
                return Ok(());
            };
            if r.waiting_since.is_some() == waiting {
                return Ok(());
            }
            r.waiting_since = waiting.then_some(now);
            (id.clone(), r.fence)
        };
        if self
            .db(move |db| db.waiting(&ticket.0, ticket.1, waiting, now))
            .await?
        {
            self.wake.notify_one();
            events
                .send(Event::from_json(
                    crate::route::RouteKey::automations(),
                    &json!({"changed":true}),
                )?)
                .await?;
        }
        Ok(())
    }
    pub(crate) fn file_observed(&self, session: &str, call: &str) {
        if let Some(r) = self
            .active
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .values_mut()
            .find(|r| r.session == session && r.engaged && !r.cancel.is_cancelled())
            && r.evidence.len() < 128
        {
            r.evidence.push(format!("file:{call}"))
        }
    }
    pub(crate) async fn permit(
        &self,
        ctx: &Ctx,
        workspace: &Path,
        p: piarc_protocol::automation::AutomationPermitParams,
    ) -> Result<bool> {
        let (fence, limit, identity, selected) = {
            let active = self.active.lock().unwrap_or_else(PoisonError::into_inner);
            let r = active
                .get(&p.run_id)
                .filter(|r| {
                    r.engaged
                        && r.session == p.session_id
                        && r.turn == p.turn_id
                        && (self.now)() <= r.expires
                        && !r.cancel.is_cancelled()
                })
                .ok_or_else(|| invalid("staleInvocation"))?;
            (r.fence, r.requests, r.identity.clone(), r.resources.clone())
        };
        if ctx
            .storage
            .dirs()
            .managed()
            .snapshot()
            .managed
            .value
            .pointer("/automations/enabled")
            == Some(&Value::Bool(false))
        {
            return Err(invalid("managedAutomationDenied"));
        }
        if !ctx.trust.state(workspace).await.is_trusted() {
            return Err(invalid("projectTrustRequired"));
        }
        let dir = workspace.to_owned();
        let dirs = ctx.storage.dirs().clone();
        let actual = ctx.storage.run(move |_| binding(&dir, &dirs)).await??;
        let actual = actual + &resources::resolve(ctx, workspace, &selected).await?.digest;
        if actual != identity {
            return Err(invalid("projectOrProviderChanged"));
        }
        let now = (self.now)();
        self.db(move |db| db.admit_request(&p.run_id, fence, &p.turn_id, &p.model, now, limit))
            .await
    }
    pub(crate) async fn verify_mcp(
        &self,
        ctx: &Ctx,
        workspace: &Path,
        session: &str,
    ) -> Result<()> {
        let ticket = self
            .active
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .values()
            .find(|r| r.session == session && r.engaged)
            .map(|r| (r.resources.clone(), r.identity.clone()));
        let Some((selected, expected)) = ticket else {
            return Ok(());
        };
        if !ctx.trust.state(workspace).await.is_trusted() {
            return Err(invalid("projectTrustRequired"));
        }
        let path = workspace.to_owned();
        let dirs = ctx.storage.dirs().clone();
        let actual = ctx.storage.run(move |_| binding(&path, &dirs)).await??
            + &resources::resolve(ctx, workspace, &selected).await?.digest;
        if actual != expected {
            return Err(invalid("resourceBindingChanged"));
        }
        Ok(())
    }
    pub(crate) async fn retire_thread(&self, ctx: &Ctx, session: String) -> Result<()> {
        let now = (self.now)();
        self.db(move |db| db.retire_thread(&session, now)).await?;
        self.invalidate(ctx).await
    }
    pub(crate) fn unattended(&self, session: &str) -> bool {
        self.active
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .values()
            .any(|run| run.engaged && run.session == session)
    }
}
fn db_error(e: LedgerError) -> Error {
    match e {
        LedgerError::Conflict => invalid("staleRevisionOrUnavailable"),
        _ => Error::Internal {
            reason: e.to_string(),
        },
    }
}
fn encode(v: impl serde::Serialize) -> Result<Value> {
    serde_json::to_value(v).map_err(invalid)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TargetRevision {
    id: String,
    revision: i64,
}
#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Command {
    Resources {
        workspace: String,
    },
    PauseMany {
        workspace: String,
        targets: Vec<TargetRevision>,
        request_id: String,
    },
    Unread {
        workspace: Option<String>,
    },
    List {
        workspace: Option<String>,
        after: Option<String>,
        limit: Option<u32>,
    },
    Get {
        id: String,
    },
    Runs {
        workspace: Option<String>,
        id: Option<String>,
        inbox: Option<bool>,
        before: Option<i64>,
        before_id: Option<String>,
        limit: Option<u32>,
    },
    GetRun {
        run_id: String,
    },
    Preview {
        schedule: AutomationSchedule,
        end: AutomationEnd,
    },
    Create {
        spec: AutomationSpec,
        request_id: String,
    },
    Update {
        id: String,
        revision: i64,
        patch: Value,
        request_id: String,
    },
    Status {
        id: String,
        revision: i64,
        status: String,
        request_id: String,
    },
    RunNow {
        id: String,
        revision: i64,
        request_id: String,
    },
    Cancel {
        run_id: String,
        request_id: String,
    },
    Read {
        run_id: String,
        request_id: String,
    },
    Card {
        session: String,
        call: String,
    },
    Dismiss {
        id: String,
    },
    Proposal {
        id: String,
    },
    Confirm {
        id: String,
        spec: Option<AutomationSpec>,
    },
    Wake,
}
pub(crate) fn patch(value: &mut Value, change: &Value) -> Result<()> {
    let o = value
        .as_object_mut()
        .ok_or_else(|| invalid("expected an object"))?;
    for (k, v) in change
        .as_object()
        .ok_or_else(|| invalid("expected a patch object"))?
    {
        if !o.contains_key(k) {
            return Err(invalid("unknown patch member"));
        }
        if let Some(old) = o.get_mut(k)
            && old.is_object()
            && v.is_object()
            && v.get("kind").is_none_or(|tag| old.get("kind") == Some(tag))
        {
            patch(old, v)?
        } else {
            o.insert(k.clone(), v.clone());
        }
    }
    Ok(())
}
fn binding(project: &Path, dirs: &crate::dirs::DataDirs) -> Result<String> {
    use std::io::Read;
    let mut hash = Sha256::new();
    hash.update(crate::environment_identity::fingerprint(project)?);
    // Changing the model catalog, recipient or active provider account requires reauthorization.
    for (path, json_settings) in [
        (dirs.pi().join("models.json"), false),
        (dirs.user_settings(), true),
    ] {
        let file = match std::fs::File::open(path) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                hash.update([0]);
                continue;
            }
            Err(e) => return Err(invalid(e)),
        };
        let mut buf = Vec::new();
        file.take(2 * 1024 * 1024 + 1)
            .read_to_end(&mut buf)
            .map_err(invalid)?;
        if buf.len() > 2 * 1024 * 1024 {
            return Err(invalid("providerConfigurationTooLarge"));
        }
        if json_settings {
            let doc: Value = serde_json::from_slice(&buf).map_err(invalid)?;
            hash.update(doc["modelProviders"].to_string());
            hash.update(doc["model"].to_string())
        } else {
            hash.update(&buf)
        }
    }
    Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect())
}
async fn validate(ctx: &Ctx, s: &AutomationSpec) -> Result<String> {
    Ok(validated_resources(ctx, s).await?.0)
}

async fn validated_resources(
    ctx: &Ctx,
    s: &AutomationSpec,
) -> Result<(String, resources::Resources)> {
    let managed = ctx.storage.dirs().managed().snapshot();
    if managed.managed.value.pointer("/automations/enabled") == Some(&Value::Bool(false))
        || (s.permission == AutomationPermission::WorktreeEdits
            && managed
                .managed
                .value
                .pointer("/automations/allowWorktreeEdits")
                == Some(&Value::Bool(false)))
    {
        return Err(invalid("managedAutomationDenied"));
    }
    if s.retry_limit.is_some_and(|n| n > 2) {
        return Err(invalid("invalid retry limit"));
    }
    if s.title.trim().is_empty()
        || s.title.chars().count() > 80
        || s.prompt.trim().is_empty()
        || s.prompt.len() > 32768
    {
        return Err(invalid("invalid title or prompt"));
    }
    if s.budget
        .daily_requests
        .is_some_and(|n| !(1..=10000).contains(&n))
        || s.budget
            .monthly_requests
            .is_some_and(|n| !(1..=100000).contains(&n))
    {
        return Err(invalid("invalid rolling request limit"));
    }
    if !(1..=100).contains(&s.budget.requests)
        || !(1..=200).contains(&s.budget.tool_calls)
        || !(1..=120).contains(&s.budget.timeout_minutes)
        || s.budget
            .max_cost_cents
            .is_some_and(|n| !(1..=100000).contains(&n))
    {
        return Err(invalid("invalid execution budget"));
    }
    if s.permission == AutomationPermission::WorktreeEdits
        && !matches!(
            s.target,
            AutomationTarget::Standalone { worktree: true, .. }
        )
    {
        return Err(invalid("writes require a dedicated worktree"));
    }
    let path = PathBuf::from(&s.workspace);
    if !path.is_absolute() {
        return Err(invalid("select an existing project"));
    }
    let dirs = ctx.storage.dirs().clone();
    let owned = s.workspace.clone();
    let target = s.target.clone();
    let parent = ctx
        .storage
        .run(move |store| {
            if store.workspace(&owned)?.is_none() || store.removed_workspaces()?.contains(&owned) {
                return Err(invalid("projectUnavailable"));
            }
            if let AutomationTarget::Thread { session_id } = target {
                let session = store
                    .session(&session_id)?
                    .ok_or_else(|| invalid("threadUnavailable"))?;
                if session.archived
                    || session.workspace_path.as_deref() != Some(owned.as_str())
                    || session.meta.subagent_parent.is_some()
                {
                    return Err(invalid("threadUnavailable"));
                }
            }
            binding(Path::new(&owned), &dirs)
        })
        .await??;
    let selected = resources::resolve(ctx, &path, &s.resources).await?;
    Ok((parent + &selected.digest, selected))
}
pub(crate) async fn command(ctx: &Ctx, mut body: Value) -> Result<Value> {
    let service = &ctx.automations;
    let now = (service.now)();
    if body.get("action").and_then(Value::as_str) == Some("confirm") {
        let Command::Confirm { id, spec } = serde_json::from_value(body).map_err(invalid)? else {
            return Err(invalid("invalid proposal"));
        };
        body = service.db(move |db| db.proposal(&id, now)).await?;
        if let Some(spec) = spec {
            if body["action"] != "create" || body["spec"]["workspace"] != spec.workspace {
                return Err(invalid("invalid proposal amendment"));
            }
            body["spec"] = encode(spec)?;
        }
    }
    let digest: String = Sha256::digest(body.to_string())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if let Some(key) = body.get("requestId").and_then(Value::as_str) {
        if key.len() < 8
            || key.len() > 128
            || !key
                .bytes()
                .all(|x| x.is_ascii_alphanumeric() || b"-_:".contains(&x))
        {
            return Err(invalid("invalid requestId"));
        }
        let (k, h) = (key.to_owned(), digest.clone());
        if let Some(v) = service.db(move |db| db.receipt(&k, &h)).await? {
            return Ok(v);
        }
    }
    let cmd: Command = serde_json::from_value(body).map_err(invalid)?;
    dispatch(ctx, cmd, Mutation { ctx, now, digest }).await
}
async fn dispatch(ctx: &Ctx, cmd: Command, m: Mutation<'_>) -> Result<Value> {
    let service = &ctx.automations;
    let now = m.now;
    match cmd {
        Command::Resources { workspace } => resources::choices(ctx, &workspace).await,
        Command::Unread { workspace } => encode(
            service
                .db(move |db| db.unread_count(workspace.as_deref()))
                .await?,
        ),
        Command::List {
            workspace,
            after,
            limit,
        } => encode(
            service
                .db(move |db| {
                    db.list(
                        workspace.as_deref(),
                        after.as_deref().unwrap_or(""),
                        limit.unwrap_or(50),
                    )
                })
                .await?,
        ),
        Command::Get { id } => encode(service.db(move |db| db.get(&id)).await?),
        Command::Runs {
            workspace,
            id,
            inbox,
            before,
            before_id,
            limit,
        } => encode(
            service
                .db(move |db| {
                    db.history(
                        workspace.as_deref(),
                        id.as_deref(),
                        inbox.unwrap_or(false),
                        (
                            before.unwrap_or(i64::MAX),
                            before_id.as_deref().unwrap_or("~"),
                        ),
                        limit.unwrap_or(50),
                    )
                })
                .await?,
        ),
        Command::GetRun { run_id } => encode(service.db(move |db| db.get_run(&run_id)).await?),
        Command::Preview { schedule, end } => encode(calendar::preview(&schedule, &end, now, 3)?),
        Command::Card { session, call } => {
            service.db(move |db| db.card(&session, &call, now)).await
        }
        Command::Dismiss { id } => {
            service.db(move |db| db.dismiss(&id)).await?;
            service.invalidate(ctx).await?;
            Ok(Value::Null)
        }
        Command::Proposal { id } => service.db(move |db| db.proposal(&id, now)).await,
        Command::Wake => {
            service.wake.notify_one();
            Ok(Value::Null)
        }
        Command::Confirm { .. } => Err(invalid("nested proposal")),
        write => mutate_command(write, m).await,
    }
}
async fn mutate_command(cmd: Command, m: Mutation<'_>) -> Result<Value> {
    let ctx = m.ctx;
    let value = match cmd {
        Command::PauseMany {
            workspace,
            targets,
            request_id,
        } => {
            let targets = targets
                .into_iter()
                .map(|t| (t.id, t.revision))
                .collect::<Vec<_>>();
            let digest = m.digest;
            ctx.automations
                .db(move |db| db.pause_many(&workspace, &targets, &request_id, &digest, m.now))
                .await?
        }
        Command::Create { spec, request_id } => m.create(spec, request_id).await?,
        Command::Update {
            id,
            revision,
            patch: change,
            request_id,
        } => m.update(id, revision, change, request_id).await?,
        Command::Status {
            id,
            revision,
            status,
            request_id,
        } => m.status(id, revision, status, request_id).await?,
        Command::RunNow {
            id,
            revision,
            request_id,
        } => m.run_now(id, revision, request_id).await?,
        Command::Cancel { run_id, request_id } => m.cancel(run_id, request_id).await?,
        Command::Read { run_id, request_id } => m.read(run_id, request_id).await?,
        _ => return Err(invalid("expected automation mutation")),
    };
    ctx.automations.invalidate(ctx).await?;
    Ok(value)
}
struct Mutation<'a> {
    ctx: &'a Ctx,
    now: i64,
    digest: String,
}
impl Mutation<'_> {
    async fn create(self, spec: AutomationSpec, request_id: String) -> Result<Value> {
        let Self { ctx, now, digest } = self;
        let service = &ctx.automations;
        Ok({
            let identity = validate(ctx, &spec).await?;
            let next = calendar::preview(&spec.schedule, &spec.end, now, 1)?
                .first()
                .copied()
                .ok_or_else(|| invalid("noFutureOccurrence"))?;
            let id = new_session_id()?;
            service
                .db(move |db| {
                    db.change(
                        &request_id,
                        &digest,
                        now,
                        Change::Create {
                            id: &id,
                            spec: &spec,
                            identity: &identity,
                            next,
                        },
                    )
                })
                .await?
        })
    }
    async fn update(
        self,
        id: String,
        revision: i64,
        change: Value,
        request_id: String,
    ) -> Result<Value> {
        let Self { ctx, now, digest } = self;
        let service = &ctx.automations;
        Ok({
            let key = id.clone();
            let current = service.db(move |db| db.get(&key)).await?;
            let mut v = encode(&current.spec)?;
            patch(&mut v, &change)?;
            let spec: AutomationSpec = serde_json::from_value(v).map_err(invalid)?;
            if spec.workspace != current.spec.workspace {
                return Err(invalid("create a new definition to change projects"));
            }
            let identity = validate(ctx, &spec).await?;
            let key = id.clone();
            let prior = if spec.resources == current.spec.resources {
                identity.clone()
            } else {
                validate(ctx, &current.spec).await?
            };
            if prior != service.db(move |db| db.identity(&key)).await? {
                return Err(invalid("projectIdentityChanged"));
            }
            let reschedule = spec.schedule != current.spec.schedule || spec.end != current.spec.end;
            let next = if reschedule {
                Some(
                    *calendar::preview(&spec.schedule, &spec.end, now, 1)?
                        .first()
                        .ok_or_else(|| invalid("noFutureOccurrence"))?,
                )
            } else {
                current.next_at
            };
            service
                .db(move |db| {
                    db.change(
                        &request_id,
                        &digest,
                        now,
                        Change::Edit {
                            identity: &identity,
                            id: &id,
                            revision,
                            spec: &spec,
                            next,
                            reschedule,
                        },
                    )
                })
                .await?
        })
    }
    async fn status(
        self,
        id: String,
        revision: i64,
        status: String,
        request_id: String,
    ) -> Result<Value> {
        let Self { ctx, now, digest } = self;
        let service = &ctx.automations;
        Ok({
            if !matches!(
                status.as_str(),
                "active" | "paused" | "archived" | "completed"
            ) {
                return Err(invalid("invalid status"));
            }
            let next = if status == "active" {
                let key = id.clone();
                let d = service.db(move |db| db.get(&key)).await?;
                if d.status != "paused"
                    || d.spec
                        .end
                        .max_runs
                        .is_some_and(|n| d.starts >= i64::from(n))
                {
                    return Err(invalid("cannot resume this definition"));
                }
                validate(ctx, &d.spec).await?;
                Some(
                    *calendar::preview(&d.spec.schedule, &d.spec.end, now, 1)?
                        .first()
                        .ok_or_else(|| invalid("noFutureOccurrence"))?,
                )
            } else {
                None
            };
            service
                .db(move |db| {
                    db.change(
                        &request_id,
                        &digest,
                        now,
                        Change::Status {
                            id: &id,
                            revision,
                            status: &status,
                            next,
                        },
                    )
                })
                .await?
        })
    }
    async fn run_now(self, id: String, revision: i64, request_id: String) -> Result<Value> {
        let Self { ctx, now, digest } = self;
        let service = &ctx.automations;
        Ok({
            let run_id = new_session_id()?;
            service
                .db(move |db| {
                    db.change(
                        &request_id,
                        &digest,
                        now,
                        Change::RunNow {
                            id: &id,
                            revision,
                            run_id: &run_id,
                        },
                    )
                })
                .await?
        })
    }
    async fn cancel(self, run_id: String, request_id: String) -> Result<Value> {
        let Self { ctx, now, digest } = self;
        let service = &ctx.automations;
        Ok({
            let id = run_id.clone();
            let result = service
                .db(move |db| db.change(&request_id, &digest, now, Change::Cancel { run_id: &id }))
                .await?;
            if let Some(r) = service
                .active
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .get(&run_id)
            {
                r.cancel.cancel();
            }
            result
        })
    }
    async fn read(self, run_id: String, request_id: String) -> Result<Value> {
        let Self { ctx, now, digest } = self;
        let service = &ctx.automations;
        Ok({
            service
                .db(move |db| {
                    db.change(&request_id, &digest, now, Change::Read { run_id: &run_id })
                })
                .await?
        })
    }
}
