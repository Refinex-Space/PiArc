//! `SessionActor`: one per open session.
//!
//! - Delivers the session's notifications to the client on the route `session/<id>`, as
//!   `{ "method", "params" }` with the Agent Host's `seq`, strictly in `seq` order. A gap (a
//!   notification lost on the way) holds back what follows, asks the Agent Host for the missing
//!   ones (`session/getEntries`) and delivers them first; when the Agent Host no longer has them
//!   the client gets `session/resync` and should reload the transcript.
//! - Computes the session's status (`running` while a turn runs, `error` after a failed turn or
//!   a lost Agent Host, otherwise `idle`) and unread flag (set when a turn completes), reports
//!   them to the snapshot task and, after every turn, syncs the index and stores them.
//! - Runs the client's requests as tasks: the actor itself never waits on the Agent Host, so its
//!   mailbox keeps draining while a request is in flight.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use piarc_host::{CallRecord, HostSupervisor};
use piarc_protocol::context::SessionGetContextUsage;
use piarc_protocol::history::{GetEntriesParams, SessionEntries, SessionGetEntries};
use piarc_protocol::method::RequestMethod;
use piarc_protocol::models::EffortLevel;
use piarc_protocol::session::{
    ModelRef, SessionAbort, SessionCompact, SessionCompactParams, SessionCreateParams,
    SessionEventNotification, SessionFollowUp, SessionId, SessionInputParams, SessionPrompt,
    SessionPromptParams, SessionSteer, SessionTarget,
};
use serde::Serialize;
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

use super::snapshot::{LiveSession, SessionStatus, SnapshotMsg};
use super::workspace::{SessionLink, WorkspaceHandle};
use super::{Ctx, host_error, new_session_id, path_text};
use crate::composer::UserInput;
use crate::error::{Error, Result};
use crate::events::Event;
use crate::route::RouteKey;

mod changes;
mod goal;
pub(crate) mod notices;
mod prediction;
pub(crate) mod presence;
mod recovery;
mod rewind;
mod side_chat;
mod title;

pub use rewind::CheckpointOp;

/// Messages a session actor's mailbox holds at most; a full mailbox makes the workspace's event
/// consumer wait, which stops reading the Agent Host (backpressure, nothing lost).
const MAILBOX: usize = 1024;

/// A client request on an open session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Op {
    /// A trusted desktop goal command, serialized with session operations.
    Goal(Value),
    /// A scheduled invocation with an exclusive idle-turn reservation.
    AbortAutomation(String),
    Automation(Box<piarc_protocol::automation::AutomationExecuteParams>),
    /// Change the environment of an idle session at the exact selection revision.
    Environment {
        fingerprint: String,
        owner: piarc_store::environments::EnvironmentOwner,
        environment: Option<String>,
        revision: i64,
    },
    /// Starts a turn (the session must be idle).
    Prompt(UserInput),
    /// A steering message for the running turn (starts a turn when idle).
    Steer(UserInput),
    /// A follow-up for after the running turn (starts a turn when idle).
    FollowUp(UserInput),
    /// Compacts the conversation as a turn of its own (`/compact [focus]`; the session must be
    /// idle), with what the summary should focus on.
    Compact(Option<String>),
    /// A transient request from the active composer.
    Prediction {
        /// Source turn.
        turn: String,
        /// Window-owned request.
        request: String,
        /// Cancel flag.
        cancel: bool,
    },
    /// Ask independently of the parent turn and queue.
    SideChatAsk {
        /// UI panel lifetime.
        panel_id: String,
        /// Plain question.
        text: String,
    },
    /// Stop or close the identified panel.
    SideChatControl {
        /// UI panel lifetime.
        panel_id: String,
        /// Discard history too.
        close: bool,
    },
    /// Generates a commit message on the session's auxiliary model channel (ADR-0086).
    CommitMessage(Box<piarc_protocol::session::CommitMessageParams>),
    /// Writes a PR description or reviews a diff on the session's auxiliary channel (ADR-0087).
    GitAssist(Box<piarc_protocol::session::GitAssistParams>),
    /// The session's context usage (`session/getContextUsage`, T27).
    ContextUsage,
    /// Switches the session permission mode and records a transcript entry.
    SetPermissionMode(piarc_protocol::policy::PermissionMode),
    /// Reads or changes the model and effort selection.
    Model(ModelOp),
    /// Interrupts the running turn; the queue comes back.
    Abort,
    /// Edits the queue.
    Queue(QueueOp),
    /// Clears the unread flag.
    MarkRead,
    /// Changes Core's metadata of the session (title, pinned, archived).
    Prefs(piarc_store::SessionPrefsChange),
    /// Checkpoints, rewind, the Changes panel and branches (T28).
    Checkpoint(CheckpointOp),
}

/// Model-related requests on an open session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModelOp {
    /// List the available models with the current model and effort.
    List,
    /// Preview the context and cost of a switch.
    Preview(ModelRef),
    /// Apply a confirmed model switch.
    Set(ModelRef, Option<EffortLevel>),
    /// Change the effort of the selected model.
    Effort(EffortLevel),
}

/// A change to a session's input queue.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QueueOp {
    /// New text of an item.
    Edit {
        /// The item.
        item_id: String,
        /// Its new text.
        text: String,
    },
    /// Removes an item.
    Delete {
        /// The item.
        item_id: String,
    },
    /// Every item's id in the new order.
    Reorder(Vec<String>),
}

pub(crate) enum SessionMsg {
    GoalAssessed((String, u32), Result<Box<goal::Assessment>>),
    GoalAdmission(String, Result<bool>),
    GoalDeadline(String, u32),
    GoalAudited(
        Box<piarc_protocol::goal::GoalAuditParams>,
        Result<piarc_protocol::goal::GoalAudit>,
    ),
    Notification(SessionEventNotification),
    Filled(Result<SessionEntries>),
    Op(Op, oneshot::Sender<Result<Value>>),
    /// A request ended; `took_input` when it was a prompt, steer or follow-up that Core accepted.
    OpDone(OpKind, bool),
    Info(oneshot::Sender<Value>),
    Restored,
    RestoreFailed(Error),
    Uncertain(CallRecord),
    HostLost(String),
    Close(oneshot::Sender<Result<Value>>),
    /// Background-task notices wait for the session (T32).
    Notices,
    NoticesSent,
    /// The title request ended (ADR-0106): the title, or none.
    Titled(Option<String>),
}

/// How a request affects turns: a rewind or branch switch needs the session to itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OpKind {
    /// May start a turn: a prompt, steer or follow-up.
    Starting,
    /// Moves the session's files or conversation: no turn may run or start meanwhile.
    Exclusive,
    Other,
}

impl OpKind {
    fn of(op: &Op) -> Self {
        match op {
            Op::Prompt(_) | Op::Steer(_) | Op::FollowUp(_) | Op::Compact(_) => Self::Starting,
            Op::Automation(_) | Op::Environment { .. } => Self::Exclusive,
            Op::Checkpoint(checkpoint) if checkpoint.needs_idle() => Self::Exclusive,
            Op::Model(ModelOp::Set(_, _) | ModelOp::Effort(_)) => Self::Exclusive,
            _ => Self::Other,
        }
    }
}

/// The handle the hub keeps. Cheap to clone.
#[derive(Clone)]
pub(crate) struct SessionHandle {
    pub id: String,
    pub workspace: PathBuf,
    pub cwd: PathBuf,
    tx: mpsc::Sender<SessionMsg>,
    ws: WorkspaceHandle,
    /// Shared with the workspace's link: the session exists in the Agent Host.
    in_host: Arc<presence::InHost>,
    /// Shared with the actor: a draft session (opened for the new-session view's tools) that
    /// has not taken its first input yet.
    draft: Arc<AtomicBool>,
    io: crate::tool_io::ToolIo,
}

impl SessionHandle {
    /// The running Agent Host of the session's workspace, without starting one.
    pub async fn host(&self) -> Option<piarc_host::HostSupervisor> {
        self.ws.peek().await
    }

    /// Starts the actor of session `id` in `workspace`, working in `cwd`, and registers it with
    /// the workspace and the tool I/O.
    pub fn spawn(
        ctx: &Arc<Ctx>,
        workspace: &WorkspaceHandle,
        id: String,
        cwd: PathBuf,
    ) -> Result<Self> {
        Self::spawn_as(ctx, workspace, id, cwd, false, false)
    }

    /// [`Self::spawn`] for a session this Core creates (`new`: its first message may name it,
    /// ADR-0106), and a draft session when `draft`: listed as one until its first input.
    pub fn spawn_as(
        ctx: &Arc<Ctx>,
        workspace: &WorkspaceHandle,
        id: String,
        cwd: PathBuf,
        draft: bool,
        new: bool,
    ) -> Result<Self> {
        let draft = Arc::new(AtomicBool::new(draft));
        // A session in a worktree has the worktree's files and the workspace's settings (T35).
        let worktree = piarc_git::worktree::containing(&workspace.path, &cwd);
        let files = worktree.clone().unwrap_or_else(|| workspace.path.clone());
        ctx.tool_io
            .open_session_in(&id, &workspace.path, &files, &cwd)
            .map_err(|e| Error::feature(&e))?;
        ctx.tool_io.session_opened(&id);
        let (tx, rx) = mpsc::channel(MAILBOX);
        let last_seq = Arc::new(AtomicU64::new(0));
        let in_host = Arc::new(presence::InHost::default());
        workspace.attach(
            &id,
            SessionLink {
                tx: tx.clone(),
                last_seq: Arc::clone(&last_seq),
                cwd: path_text(&cwd),
                in_host: Arc::clone(&in_host),
            },
        );
        let actor = SessionActor {
            ctx: Arc::clone(ctx),
            id: id.clone(),
            ws: workspace.clone(),
            cwd: cwd.clone(),
            tx: tx.clone(),
            last_seq,
            pending: BTreeMap::new(),
            filling: false,
            prediction_turn: None,
            active_turn: None,
            automated: false,
            status: SessionStatus::Idle,
            error: None,
            unread: false,
            prefs: piarc_store::SessionPrefsChange::default(),
            first_message: None,
            titling: title::Titling::new(new && ctx.config.session_titles),
            worktree_branch: worktree
                .as_deref()
                .and_then(piarc_git::worktree::head_branch),
            worktree,
            ops: 0,
            starting: 0,
            exclusive: false,
            busy: false,
            goal_active: false,
            goal_checking: false,
            goal_deferred: None,
            goal_turn: None,
            goal_notice_generation: 0,
            goal_deadline: None,
            notifying: false,
            notify_again: false,
            cancel: ctx.cancel.child_token(),
            in_host: Arc::clone(&in_host),
            draft: Arc::clone(&draft),
        };
        actor.publish();
        ctx.handle.spawn(actor.run(rx));
        Ok(Self {
            id,
            workspace: workspace.path.clone(),
            cwd,
            tx,
            ws: workspace.clone(),
            in_host,
            draft,
            io: ctx.tool_io.clone(),
        })
    }

    /// Whether it is still a draft (no input taken yet).
    pub fn is_draft(&self) -> bool {
        self.draft.load(Ordering::SeqCst)
    }

    /// Opens the session as new in the Agent Host, under this id.
    pub async fn create(
        &self,
        model: Option<ModelRef>,
        mode: Option<piarc_protocol::policy::PermissionMode>,
        isolated_automation: bool,
    ) -> Result<Value> {
        let started = std::time::Instant::now();
        self.io
            .capture_opening_memory(&self.id)
            .await
            .map_err(|e| Error::feature(&e))?;
        let memory = started.elapsed();
        let supervisor = self.ws.acquire().await?;
        let host_ready = started.elapsed();
        let (default_model, default_effort) = self.io.session_defaults(&self.workspace).await;
        self.io
            .initialize_environment_binding(self.id.clone(), self.workspace.clone())
            .await?;
        let mut params = SessionCreateParams::new(path_text(&self.cwd)).with_model(model);
        params.session_id = Some(SessionId(self.id.clone()));
        params.isolated_automation = isolated_automation;
        if params.model.is_none() {
            params.default_model = default_model;
        }
        params.default_effort = default_effort;
        let opened = match supervisor.create_session(params).await {
            Ok(opened) => opened,
            // The create may have happened: converge on the id Core chose (R1-A3).
            Err(error) if error.outcome_unknown() => supervisor
                .resume_scoped(
                    &SessionId(self.id.clone()),
                    &path_text(&self.cwd),
                    None,
                    isolated_automation,
                )
                .await
                .map_err(host_error)?,
            Err(error) => return Err(host_error(error)),
        };
        // Where a new session's time goes (the new-session view's first tool waits for it).
        tracing::info!(target: "piarc_core::sessions", session = %self.id, draft = self.is_draft(),
            memory_ms = memory.as_millis(), host_ready_ms = host_ready.as_millis(),
            total_ms = started.elapsed().as_millis(), "session opened in the Agent Host");
        self.in_host.set();
        self.notices_waiting();
        if let Some(mode) = mode {
            supervisor
                .set_permission_mode(&SessionId(self.id.clone()), mode)
                .await
                .map_err(host_error)?;
        }
        self.io
            .set_initial_mode(&self.id, mode)
            .await
            .map_err(|e| Error::feature(&e))?;
        Ok(self.opened(opened.restored_messages))
    }

    /// Reopens the session from its file.
    pub async fn resume(&self, isolated: bool) -> Result<Value> {
        let supervisor = self.ws.acquire().await?;
        let opened = supervisor
            .resume_scoped(
                &SessionId(self.id.clone()),
                &path_text(&self.cwd),
                None,
                isolated,
            )
            .await
            .map_err(host_error)?;
        self.in_host.set();
        self.notices_waiting();
        self.io
            .set_initial_mode(&self.id, opened.permission_mode)
            .await
            .map_err(|e| Error::feature(&e))?;
        Ok(self.opened(opened.restored_messages))
    }

    /// The session was opened by someone else (a fork): only report it.
    pub async fn adopt(
        &self,
        mode: Option<piarc_protocol::policy::PermissionMode>,
    ) -> Result<Value> {
        self.io
            .set_initial_mode(&self.id, mode)
            .await
            .map_err(|e| Error::feature(&e))?;
        self.in_host.set();
        self.info().await
    }

    /// Background-task notices wait: the actor sends them (T32).
    pub fn notices_waiting(&self) {
        let _ = self.tx.try_send(SessionMsg::Notices);
    }

    pub async fn info(&self) -> Result<Value> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(SessionMsg::Info(tx))
            .await
            .map_err(|_| Error::ShuttingDown)?;
        rx.await.map_err(|_| Error::ShuttingDown)
    }

    pub async fn op(&self, op: Op) -> Result<Value> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(SessionMsg::Op(op, tx))
            .await
            .map_err(|_| Error::ShuttingDown)?;
        rx.await.map_err(|_| Error::ShuttingDown)?
    }

    /// Closes the session in the Agent Host (when one runs), forgets it and stops the actor.
    pub async fn close(&self) -> Result<Value> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(SessionMsg::Close(tx))
            .await
            .map_err(|_| Error::ShuttingDown)?;
        rx.await.map_err(|_| Error::ShuttingDown)?
    }

    fn opened(&self, restored_messages: u64) -> Value {
        json!({
            "sessionId": self.id,
            "workspace": path_text(&self.workspace),
            "cwd": path_text(&self.cwd),
            "restoredMessages": restored_messages,
        })
    }
}

struct SessionActor {
    ctx: Arc<Ctx>,
    id: String,
    ws: WorkspaceHandle,
    cwd: PathBuf,
    tx: mpsc::Sender<SessionMsg>,
    /// The highest `seq` delivered to the client; everything up to it went out in order.
    last_seq: Arc<AtomicU64>,
    /// Notifications that arrived after a gap, waiting for the gap to be filled.
    pending: BTreeMap<u64, SessionEventNotification>,
    filling: bool,
    prediction_turn: Option<String>,
    active_turn: Option<String>,
    automated: bool,
    status: SessionStatus,
    error: Option<String>,
    unread: bool,
    /// Metadata changed while open, kept until the session closes (the index may not have the
    /// session's row yet: Pi writes the file with the first reply).
    prefs: piarc_store::SessionPrefsChange,
    /// The first message this actor sent (the title until the index has the session).
    first_message: Option<String>,
    /// Whether and with what its first message may still name it (ADR-0106).
    titling: title::Titling,
    /// The worktree it works in (T35), and its branch when the session opened.
    worktree: Option<PathBuf>,
    worktree_branch: Option<String>,
    /// Requests in flight.
    ops: u32,
    /// Prompts, steers and follow-ups in flight (each may start a turn).
    starting: u32,
    /// A rewind or branch switch in flight: no turn may start until it ends (ADR-0044 rule 5).
    exclusive: bool,
    busy: bool,
    /// Background-task notices are being sent; another round follows when more arrived.
    goal_active: bool,
    goal_checking: bool,
    goal_deferred: Option<u64>,
    goal_turn: Option<String>,
    goal_notice_generation: u64,
    goal_deadline: Option<(String, u32, CancellationToken)>,
    notifying: bool,
    notify_again: bool,
    /// Cancelled when the session closes: its requests in flight stop waiting.
    cancel: CancellationToken,
    in_host: Arc<presence::InHost>,
    /// A draft until its first input is accepted (shared with the handle).
    draft: Arc<AtomicBool>,
}

impl SessionActor {
    async fn run(mut self, mut rx: mpsc::Receiver<SessionMsg>) {
        while let Some(msg) = rx.recv().await {
            match msg {
                SessionMsg::Notification(notification) => self.on_notification(notification).await,
                SessionMsg::Filled(entries) => self.on_filled(entries).await,
                control @ (SessionMsg::Op(..)
                | SessionMsg::GoalAudited(..)
                | SessionMsg::GoalAssessed(..)
                | SessionMsg::GoalAdmission(..)
                | SessionMsg::GoalDeadline(..)) => self.control_message(control).await,
                SessionMsg::OpDone(kind, took_input) => {
                    self.finished_op(kind, took_input);
                }
                SessionMsg::Info(reply) => {
                    let _ = reply.send(self.info());
                }
                SessionMsg::Restored => {
                    if self.error.take().is_some() {
                        self.status = SessionStatus::Idle;
                        self.publish();
                    }
                    self.send_notices();
                }
                SessionMsg::Notices => {
                    self.goal_notice_generation = self.goal_notice_generation.wrapping_add(1);
                    self.goal_deferred = None;
                    self.send_notices();
                }
                SessionMsg::NoticesSent => {
                    self.notifying = false;
                    if std::mem::take(&mut self.notify_again) {
                        self.send_notices();
                    }
                }
                SessionMsg::Titled(title) => self.titled(title),
                SessionMsg::RestoreFailed(error) => self.fail(error.to_string()),
                SessionMsg::Uncertain(call) => self.on_uncertain(&call).await,
                SessionMsg::HostLost(message) => {
                    if let Err(e) = self
                        .stop_goal(piarc_protocol::goal::GoalStatus::Interrupted, "hostLost")
                        .await
                    {
                        tracing::error!(%e,"cannot retain goal interruption");
                    }
                    self.active_turn = None;
                    self.fail(message);
                }
                SessionMsg::Close(reply) => {
                    if let Err(e) = self
                        .stop_goal(
                            piarc_protocol::goal::GoalStatus::Interrupted,
                            "sessionClosed",
                        )
                        .await
                    {
                        tracing::error!(%e,"cannot retain goal interruption");
                    }
                    self.update_foreground(false);
                    self.close(reply);
                    return;
                }
            }
            if self.goal_active
                && rx.is_empty()
                && let Err(error) = self.goal_idle().await
            {
                tracing::error!(%error,"cannot schedule goal");
                if let Err(e) = self
                    .stop_goal(
                        piarc_protocol::goal::GoalStatus::Interrupted,
                        "scheduleFailed",
                    )
                    .await
                {
                    tracing::error!(%e,"cannot retain goal failure");
                }
            }
        }
    }

    fn finished_op(&mut self, kind: OpKind, took_input: bool) {
        if kind == OpKind::Starting {
            self.ask_title(took_input);
        }
        if took_input && self.draft.swap(false, Ordering::SeqCst) {
            // Its first message went out: it is an ordinary session from now on.
            self.publish();
        }
        self.ops = self.ops.saturating_sub(1);
        match kind {
            OpKind::Starting => self.starting = self.starting.saturating_sub(1),
            OpKind::Exclusive => self.exclusive = false,
            OpKind::Other => {}
        }
        self.report_busy();
    }
    async fn expire_goal(&mut self, id: String, revision: u32) {
        if self
            .goal_deadline
            .as_ref()
            .is_some_and(|(key, rev, _)| key == &id && *rev == revision)
            && self.goal_active
        {
            self.goal_deadline = None;
            let owned = self.active_turn.is_some() && self.active_turn == self.goal_turn;
            if let Err(e) = self
                .stop_goal(
                    piarc_protocol::goal::GoalStatus::BudgetLimited,
                    "budgetExhausted",
                )
                .await
            {
                tracing::error!(%e,"cannot record goal deadline");
            }
            if owned {
                let (tx, _) = oneshot::channel();
                self.start_op(Op::Abort, tx);
            }
        }
    }
    async fn control_message(&mut self, msg: SessionMsg) {
        match msg {
            SessionMsg::Op(
                Op::Prediction {
                    turn,
                    request,
                    cancel,
                },
                reply,
            ) => self.start_prediction(turn, request, cancel, reply),
            SessionMsg::Op(Op::Goal(input), reply) => {
                let result = self.goal_command(input).await;
                let _ = reply.send(result);
            }
            SessionMsg::GoalAudited(p, result) => {
                if let Err(e) = self.goal_audited(*p, result).await {
                    tracing::error!(%e,"failed to record goal audit");
                }
            }
            SessionMsg::GoalAssessed(expected, result) => {
                if let Err(error) = self.goal_assessed(expected, result).await {
                    tracing::warn!(%error,"goal assessment failed");
                }
            }
            SessionMsg::GoalDeadline(id, revision) => {
                self.expire_goal(id, revision).await;
            }
            SessionMsg::GoalAdmission(turn, answer) => {
                if let Err(error) = self.goal_admission(&turn, answer).await {
                    tracing::error!(%error,"cannot record goal delivery");
                }
            }
            SessionMsg::Op(op, reply) => {
                if self.goal_active && matches!(op, Op::Automation(_)) {
                    let _ = reply.send(Err(Error::feature(&piarc_protocol::ErrorObject::new(
                        piarc_protocol::ErrorKind::SessionBusy,
                        "The session is pursuing a goal",
                        true,
                    ))));
                    return;
                }
                if matches!(&op,Op::Checkpoint(checkpoint) if checkpoint.needs_idle()) {
                    if self.active_turn.is_none()
                        && self.starting == 0
                        && let Err(e) = self.invalidate_goal_branch().await
                    {
                        let _ = reply.send(Err(e));
                        return;
                    }
                } else if self.goal_active
                    && (matches!(op, Op::Abort) || matches!(OpKind::of(&op), OpKind::Exclusive))
                    && let Err(e) = self
                        .stop_goal(piarc_protocol::goal::GoalStatus::Paused, "userOperation")
                        .await
                {
                    let _ = reply.send(Err(e));
                    return;
                }
                self.start_op(op, reply);
            }
            _ => unreachable!("non-control message sent to control handler"),
        }
    }
    fn info(&self) -> Value {
        json!({
            "sessionId": self.id,
            "workspace": path_text(&self.ws.path),
            "cwd": path_text(&self.cwd),
            "status": self.status,
            "activeTurnId": self.active_turn,
        })
    }

    // ---- notifications, in seq order ----

    async fn on_notification(&mut self, notification: SessionEventNotification) {
        let seq = notification.params.header.seq;
        let last = self.last_seq.load(Ordering::Acquire);
        if seq <= last {
            return; // already delivered (a replay overlapping what arrived)
        }
        if self.filling || seq > last + 1 {
            self.pending.insert(seq, notification);
            if !self.filling {
                self.start_fill(last);
            }
            return;
        }
        self.deliver(notification).await;
        self.drain_pending().await;
    }

    fn start_fill(&mut self, since: u64) {
        self.filling = true;
        tracing::warn!(target: "piarc_core::sessions", session = %self.id, since,
            "a session notification is missing; asking the Agent Host for it");
        let (ws, tx, id) = (self.ws.clone(), self.tx.clone(), self.id.clone());
        self.ctx.handle.spawn(async move {
            let entries = match ws.peek().await {
                Some(supervisor) => supervisor
                    .call::<SessionGetEntries>(GetEntriesParams {
                        session_id: SessionId(id),
                        since,
                    })
                    .await
                    .map_err(host_error),
                None => Err(Error::ShuttingDown),
            };
            let _ = tx.send(SessionMsg::Filled(entries)).await;
        });
    }

    async fn on_filled(&mut self, entries: Result<SessionEntries>) {
        self.filling = false;
        let mut complete = false;
        match entries {
            Ok(entries) => {
                complete = entries.complete;
                for entry in entries.entries {
                    let last = self.last_seq.load(Ordering::Acquire);
                    if entry.params.header.seq == last + 1 {
                        self.deliver(entry).await;
                    }
                }
            }
            Err(error) => {
                tracing::warn!(target: "piarc_core::sessions", session = %self.id,
                    "the missing notifications could not be fetched: {error}");
            }
        }
        let last = self.last_seq.load(Ordering::Acquire);
        // Still a hole before what is waiting: those notifications are gone for good.
        if let Some(first) = self
            .pending
            .keys()
            .next()
            .copied()
            .filter(|f| *f > last + 1)
        {
            if complete {
                tracing::warn!(target: "piarc_core::sessions", session = %self.id,
                    "the Agent Host's replay did not reach the waiting notifications");
            }
            self.resync(last, first).await;
        }
        self.drain_pending().await;
    }

    /// The Agent Host no longer has notifications `since + 1 .. next`: the client reloads.
    async fn resync(&mut self, since: u64, next: u64) {
        tracing::warn!(target: "piarc_core::sessions", session = %self.id, since, next,
            "session notifications were lost; the client must reload the transcript");
        self.last_seq.store(next - 1, Ordering::Release);
        let payload = json!({
            "method": "session/resync",
            "params": { "sessionId": self.id, "since": since, "next": next },
        });
        self.emit(&payload).await;
    }

    async fn drain_pending(&mut self) {
        loop {
            let last = self.last_seq.load(Ordering::Acquire);
            let Some(entry) = self.pending.first_entry() else {
                return;
            };
            if *entry.key() <= last {
                entry.remove();
            } else if *entry.key() == last + 1 {
                let next = entry.remove();
                self.deliver(next).await;
            } else {
                return;
            }
        }
    }

    async fn deliver(&mut self, notification: SessionEventNotification) {
        let seq = notification.params.header.seq;
        if notification.method == "turn/completed"
            && let Some(turn) = notification
                .params
                .payload
                .get("turnId")
                .and_then(Value::as_str)
        {
            self.end_recovery_tracking(turn).await;
            if let Err(e) = self.goal_settled(&notification.params.payload).await {
                tracing::error!(%e,"cannot reconcile goal turn");
            }
        }
        if notification.method == "item/completed"
            && notification.params.payload["item"]["type"] == "userMessage"
            && let Some(turn) = notification.params.payload["turnId"].as_str()
            && self.active_turn.as_deref() == Some(turn)
        {
            if let Some(attachments) = notification.params.payload["item"].get("attachments")
                && let Err(e) = self
                    .ctx
                    .tool_io
                    .remember_media_attachments(&self.id, turn, attachments)
                    .await
            {
                tracing::warn!(reason=?e.data.kind,"could not register media references from delivered attachments");
            }
            let (id, turn) = (self.id.clone(), turn.to_owned());
            if let Err(error) = self
                .ctx
                .storage
                .run(move |s| s.user_intent_changed(&id, &turn))
                .await
                .and_then(|r| Ok(r?))
            {
                self.fail(error.to_string());
            }
        }
        self.observe(&notification);
        let payload = json!({ "method": notification.method, "params": notification.params });
        self.emit(&payload).await;
        self.last_seq.store(seq, Ordering::Release);
    }

    /// Updates the session's state from a notification it delivers.
    fn observe(&mut self, notification: &SessionEventNotification) {
        let turn = notification
            .params
            .payload
            .get("turnId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        match notification.method.as_str() {
            "turn/started" => {
                self.ctx.tool_io.computer.invalidate_observations(&self.id);
                if let Some(turn) = &turn {
                    self.ctx.tool_io.turn_started(&self.id, turn);
                }
                self.ctx.tool_io.tasks().turn_started(&self.id);
                self.automated = self.ctx.automations.unattended(&self.id);
                self.active_turn = turn;
                self.status = SessionStatus::Running;
                self.error = None;
            }
            "item/completed" => {
                let item = notification.params.payload.get("item");
                if item.is_some_and(|v| {
                    matches!(v["type"].as_str(), Some("contextCompaction" | "compaction"))
                }) {
                    self.ctx.tool_io.computer.invalidate_observations(&self.id);
                }
                if let Some(id) = item.and_then(|i| i.get("itemId")).and_then(Value::as_str) {
                    self.ctx.tool_io.finish_tool(&self.id, id);
                }
                if let Some(item) = item.filter(|i| i.get("type") == Some(&json!("reminder"))) {
                    self.reminders_delivered(item);
                }
                return;
            }
            "turn/completed" => {
                self.ctx.tool_io.clear_approvals(
                    &self.id,
                    turn.as_deref().map_or(
                        crate::tool_io::policy::Cleanup::Interrupted,
                        crate::tool_io::policy::Cleanup::Completed,
                    ),
                );
                self.active_turn = None;
                self.ctx.tool_io.turn_completed(&self.id);
                self.ctx.tool_io.tasks().turn_completed(&self.id);
                self.send_notices();
                self.prediction_turn = turn.clone().filter(|_| {
                    !self.automated
                        && !self.goal_active
                        && notification.params.payload["status"] == "completed"
                });
                let failed = notification.params.payload.get("status") == Some(&json!("failed"));
                self.status = if failed {
                    SessionStatus::Error
                } else {
                    SessionStatus::Idle
                };
                self.error = failed.then(|| {
                    notification
                        .params
                        .payload
                        .get("errorMessage")
                        .and_then(Value::as_str)
                        .unwrap_or("the turn failed")
                        .to_owned()
                });
                self.unread = true;
                self.persist();
                // `Notification` hooks: the turn is over and the session waits for input.
                let (io, id) = (self.ctx.tool_io.clone(), self.id.clone());
                self.ctx.handle.spawn(async move {
                    io.notification_hooks(&id, "idle_prompt", "PiArc is waiting for your input")
                        .await;
                });
            }
            _ => return,
        }
        self.publish();
        self.report_busy();
    }

    async fn emit(&self, payload: &Value) {
        let route = match RouteKey::session(&self.id) {
            Ok(route) => route,
            Err(error) => {
                tracing::error!(target: "piarc_core::sessions", session = %self.id, "no route: {error}");
                return;
            }
        };
        match Event::from_json(route, payload) {
            // Waits while the client is behind: the backpressure reaches the Agent Host.
            Ok(event) => {
                let _ = self.ctx.events.send(event).await;
            }
            Err(error) => {
                tracing::error!(target: "piarc_core::sessions", session = %self.id, "cannot encode an event: {error}");
            }
        }
    }

    // ---- requests ----

    fn note_user_input(&mut self, text: &str) {
        self.titling.offer(text);
        if self.first_message.is_none() && !text.trim().is_empty() {
            self.first_message = Some(
                text.chars()
                    .take(piarc_store::pi_session::FIRST_MESSAGE_CHARS)
                    .collect(),
            );
            self.publish();
        }
    }
    fn reserve_automation(
        &self,
        params: &piarc_protocol::automation::AutomationExecuteParams,
    ) -> Result<()> {
        let mut runs = self
            .ctx
            .automations
            .active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(run) = runs.get_mut(&params.run_id).filter(|r| {
            r.session == self.id && r.turn == params.turn_id && !r.cancel.is_cancelled()
        }) else {
            return Err(Error::InvalidArgument {
                field: "runId",
                reason: "automation is no longer active".into(),
            });
        };
        run.engaged = true;
        Ok(())
    }
    fn start_op(&mut self, op: Op, reply: oneshot::Sender<Result<Value>>) {
        match op {
            Op::MarkRead => {
                self.unread = false;
                self.publish();
                self.persist();
                let _ = reply.send(Ok(Value::Null));
                return;
            }
            Op::Prefs(change) => {
                merge_prefs(&mut self.prefs, change);
                self.publish();
                self.persist();
                let _ = reply.send(Ok(Value::Null));
                return;
            }
            _ => {}
        }
        let kind = OpKind::of(&op);
        if matches!(kind, OpKind::Starting | OpKind::Exclusive)
            || matches!(op, Op::SetPermissionMode(_) | Op::Abort)
        {
            self.prediction_turn = None;
        }
        let refusal = match kind {
            OpKind::Exclusive if self.active_turn.is_some() || self.starting > 0 => Some(
                "Stop the running turn before rewinding, switching branches or changing the model",
            ),
            OpKind::Exclusive | OpKind::Starting if self.exclusive => {
                Some("Wait for the history or model change to finish")
            }
            _ => None,
        };
        if let Some(message) = refusal {
            let _ = reply.send(Err(Error::feature(&piarc_protocol::ErrorObject::new(
                piarc_protocol::ErrorKind::SessionBusy,
                message,
                true,
            ))));
            return;
        }
        if let Op::Automation(params) = &op
            && let Err(e) = self.reserve_automation(params)
        {
            let _ = reply.send(Err(e));
            return;
        }
        match kind {
            OpKind::Starting => self.starting += 1,
            OpKind::Exclusive => self.exclusive = true,
            OpKind::Other => {}
        }
        if let Op::Prompt(input) | Op::Steer(input) | Op::FollowUp(input) = &op {
            self.note_user_input(&input.text);
        }
        self.ops += 1;
        self.report_busy();
        let request = self.request();
        let tx = self.tx.clone();
        let input = matches!(op, Op::Prompt(_) | Op::Steer(_) | Op::FollowUp(_));
        self.ctx.handle.spawn(async move {
            let result = tokio::select! {
                result = request.run(op) => result,
                () = request.cancel.cancelled() => Err(Error::ShuttingDown),
            };
            let took_input = input && result.is_ok();
            let _ = reply.send(result);
            let _ = tx.send(SessionMsg::OpDone(kind, took_input)).await;
        });
    }

    async fn on_uncertain(&mut self, call: &CallRecord) {
        self.retain_uncertain(call).await;
        let payload = json!({
            "method": "session/uncertain",
            "params": {
                "sessionId": self.id,
                "method": call.method,
                "turnId": call.turn_id,
            },
        });
        self.emit(&payload).await;
        if call.turn_id.is_some() && call.turn_id == self.active_turn {
            self.active_turn = None;
            self.fail("the Agent Host restarted during the turn; its outcome is unknown".into());
        }
    }

    fn fail(&mut self, message: String) {
        self.status = SessionStatus::Error;
        self.error = Some(message);
        self.publish();
        self.report_busy();
    }

    fn close(&mut self, reply: oneshot::Sender<Result<Value>>) {
        self.cancel.cancel();
        self.ws.detach(&self.id);
        self.ctx.tool_io.tasks().session_closed(&self.id);
        self.ctx.tool_io.close_session(&self.id);
        self.ctx
            .snapshots
            .send(SnapshotMsg::SessionClosed(self.id.clone()));
        let (ws, id) = (self.ws.clone(), SessionId(self.id.clone()));
        self.ctx.handle.spawn(async move {
            let result = match ws.peek().await {
                Some(supervisor) => {
                    supervisor
                        .close_session(&id)
                        .await
                        .map(to_value)
                        .or_else(|error| {
                            if error.kind() == piarc_protocol::ErrorKind::SessionNotFound {
                                Ok(json!({ "sessionId": id.0 }))
                            } else {
                                Err(host_error(error))
                            }
                        })
                }
                // No Agent Host runs: the session is open nowhere.
                None => Ok(json!({ "sessionId": id.0 })),
            };
            let _ = reply.send(result);
        });
    }

    /// A request of this session, to run outside the actor.
    fn request(&self) -> Request {
        Request {
            ctx: self.ctx.clone(),
            storage: self.ctx.storage.clone(),
            id: SessionId(self.id.clone()),
            ws: self.ws.clone(),
            tool_io: self.ctx.tool_io.clone(),
            cancel: self.cancel.clone(),
            events: self.ctx.events.clone(),
            in_host: Arc::clone(&self.in_host),
        }
    }

    // ---- state reports ----

    fn publish(&self) {
        self.ctx.snapshots.send(SnapshotMsg::Session(LiveSession {
            id: self.id.clone(),
            workspace: path_text(&self.ws.path),
            cwd: path_text(&self.cwd),
            status: self.status,
            unread: self.unread,
            automated: self.automated,
            error: self.error.clone(),
            prefs: self.prefs.clone(),
            first_message: self.first_message.clone(),
            draft: self.draft.load(Ordering::SeqCst),
            worktree: self
                .worktree
                .as_deref()
                .map(|tree| (path_text(tree), self.worktree_branch.clone())),
        }));
    }

    fn report_busy(&mut self) {
        let busy = self.ops > 0 || self.active_turn.is_some();
        self.update_foreground(self.starting > 0 || self.exclusive || self.active_turn.is_some());
        if busy != self.busy {
            self.busy = busy;
            self.ws.busy(&self.id, busy);
        }
    }

    fn update_foreground(&self, running: bool) {
        let mut active = super::lock(&self.ctx.git.active);
        if running {
            active.insert(self.id.clone(), self.cwd.clone());
        } else {
            active.remove(&self.id);
        }
        let occupied = !active.is_empty();
        self.ctx.foreground.send_if_modified(|prior| {
            if *prior == occupied {
                return false;
            }
            *prior = occupied;
            true
        });
    }

    /// Syncs the index with the session file and stores Core's state of the session.
    fn persist(&self) {
        let storage = self.ctx.storage.clone();
        let snapshots = self.ctx.snapshots.clone();
        let (id, workspace) = (self.id.clone(), path_text(&self.ws.path));
        let (status, unread, prefs) = (self.status, self.unread, self.prefs.clone());
        let worktree = self.worktree.clone();
        self.ctx.handle.spawn(async move {
            if let Err(error) = storage.sync_sessions().await {
                tracing::warn!(target: "piarc_core::sessions", session = %id, "syncing the index failed: {error}");
            }
            let stored = storage
                .run(move |store| {
                    store.set_session_state(&id, &workspace, status.as_str(), unread)?;
                    if let Some(tree) = &worktree {
                        // The branch as checked out now (the agent may have switched it).
                        let branch = piarc_git::worktree::head_branch(tree);
                        store.set_session_worktree(&id, &path_text(tree), branch.as_deref())?;
                    }
                    store.set_session_prefs(&id, &prefs)
                })
                .await;
            if let Ok(Err(error)) = stored {
                tracing::warn!(target: "piarc_core::sessions", "storing the session state failed: {error}");
            }
            snapshots.send(SnapshotMsg::Reload);
        });
    }
}

/// One request on its way to the Agent Host.
struct Request {
    ctx: Arc<Ctx>,
    storage: crate::storage::Storage,
    id: SessionId,
    ws: WorkspaceHandle,
    tool_io: crate::tool_io::ToolIo,
    cancel: CancellationToken,
    events: crate::events::EventSender,
    in_host: Arc<presence::InHost>,
}

impl Request {
    async fn bind_environment(
        &self,
        fingerprint: String,
        owner: piarc_store::environments::EnvironmentOwner,
        environment: Option<String>,
        revision: i64,
    ) -> Result<Value> {
        let project = self.ws.path.clone();
        let id = self.id.0.clone();
        self.storage
            .run(move |s| {
                let identity = crate::environment_identity::fingerprint(&project)?;
                if identity != fingerprint
                    || !s.bind_environment(
                        &id,
                        (&path_text(&project), &identity),
                        &owner,
                        environment.as_deref(),
                        revision,
                        crate::storage::now_ms(),
                    )?
                {
                    return Err(super::environments::denied("configChanged"));
                }
                Ok(Value::Null)
            })
            .await?
    }

    async fn run_once(&self, op: Op) -> Result<Value> {
        // Files only need Core; the conversation steps acquire the Agent Host themselves.
        if let Op::Environment {
            fingerprint,
            owner,
            environment,
            revision,
        } = op
        {
            return self
                .bind_environment(fingerprint, owner, environment, revision)
                .await;
        }
        if let Op::Checkpoint(op) = op {
            return self.checkpoint(op).await;
        }
        // A `/name` input becomes its command's text (T37); `UserPromptSubmit` sees what the
        // user typed, before the Agent Host does.
        let mut op = op;
        let mut expansion = None;
        let mut reference_context = None;
        let hook_context = match &mut op {
            Op::Prompt(input) | Op::Steer(input) | Op::FollowUp(input) => {
                // A settings change since the last input runs its ConfigChange hooks first
                // (T41): a blocked change must not apply to this input's decisions.
                self.tool_io.check_config(&self.id.0).await;
                reference_context = self
                    .tool_io
                    .reference_context(&self.id.0, &input.text, &input.mentions)
                    .await
                    .map_err(|e| Error::feature(&e))?;
                expansion = self
                    .tool_io
                    .expand_command(&self.id.0, &input.text, &input.mentions)
                    .await
                    .map_err(|e| Error::feature(&e))?;
                let context = self.prompt_hooks(&input.text).await;
                if let Some(expanded) = &expansion {
                    input.text.clone_from(&expanded.text);
                    if context.is_err()
                        && let Some(fork) = &expanded.command.fork
                    {
                        self.tool_io
                            .discard_fork_effects(&self.id.0, &fork.session_id);
                    }
                    // A blocked input starts no turn: its grant must not reach the next one.
                    if let (Err(_), Some(grant)) = (&context, expanded.grant) {
                        self.tool_io.revoke_turn_grant(&self.id.0, grant);
                    }
                }
                // The expansion's hook context (T41) comes before the submission's.
                let expansion_context = expansion.as_ref().and_then(|e| e.context.clone());
                match (expansion_context, context?) {
                    (Some(a), Some(b)) => Some(format!("{a}\n\n{b}")),
                    (a, b) => a.or(b),
                }
            }
            _ => None,
        };
        let command = expansion.as_ref().map(|e| e.command.clone());
        let grant = expansion.as_ref().and_then(|e| e.grant);
        let fork = command
            .as_ref()
            .and_then(|c| c.fork.as_ref())
            .map(|f| f.session_id.clone());
        let result = self
            .send(op, hook_context, reference_context, command)
            .await;
        if let Some(child) = fork
            && result.as_ref().map_or(true, |v| {
                v.get("disposition").and_then(Value::as_str) == Some("queued")
            })
        {
            self.tool_io.discard_fork_effects(&self.id.0, &child);
        }
        // A command's `allowed-tools` belong to the turn its input starts or joins: none when
        // the input failed or waits in the queue.
        if let Some(grant) = grant
            && result.as_ref().map_or(true, |value| {
                value.get("disposition").and_then(Value::as_str) == Some("queued")
            })
        {
            self.tool_io.revoke_turn_grant(&self.id.0, grant);
        }
        result
    }

    /// The Agent Host, once it has this session: a request made while Core is still opening
    /// the session there waits for the open (I233).
    async fn host(&self) -> Result<HostSupervisor> {
        self.in_host.wait().await;
        self.ws.acquire().await
    }

    async fn abort_automation(
        &self,
        supervisor: &HostSupervisor,
        turn_id: String,
    ) -> Result<Value> {
        self.call::<piarc_protocol::automation::AutomationAbort>(
            supervisor,
            None,
            piarc_protocol::automation::AutomationAbortParams {
                session_id: self.id.clone(),
                turn_id,
            },
        )
        .await
    }
    async fn run_automation(
        &self,
        supervisor: &HostSupervisor,
        params: piarc_protocol::automation::AutomationExecuteParams,
    ) -> Result<Value> {
        let deadline =
            std::time::Duration::from_secs(u64::from(params.spec.budget.timeout_minutes) * 60 + 5);
        let answer = supervisor
            .session_call_within::<piarc_protocol::automation::AutomationExecute>(
                &self.id, params, deadline,
            )
            .await
            .map_err(host_error)?;
        serde_json::to_value(answer).map_err(|e| Error::Internal {
            reason: e.to_string(),
        })
    }
    async fn send(
        &self,
        op: Op,
        hook_context: Option<String>,
        reference_context: Option<String>,
        command: Option<piarc_protocol::skills::PromptCommand>,
    ) -> Result<Value> {
        let supervisor = self.host().await?;
        // A turn starting now takes every finished task's notice with it (ADR-0049 rule 5).
        if matches!(op, Op::Prompt(_) | Op::Steer(_) | Op::FollowUp(_)) {
            notices::deliver(&supervisor, &self.id.0, &self.tool_io, false).await;
        }
        match op {
            Op::Prompt(input) => {
                self.prompt(&supervisor, input, hook_context, reference_context, command)
                    .await
            }
            Op::Steer(input) => {
                self.input::<SessionSteer>(
                    &supervisor,
                    input,
                    hook_context,
                    reference_context,
                    command,
                )
                .await
            }
            Op::FollowUp(input) => {
                self.input::<SessionFollowUp>(
                    &supervisor,
                    input,
                    hook_context,
                    reference_context,
                    command,
                )
                .await
            }
            Op::Compact(instructions) => {
                let request_id = new_session_id()?;
                let params = SessionCompactParams {
                    session_id: self.id.clone(),
                    request_id: request_id.clone(),
                    instructions: instructions.filter(|text| !text.trim().is_empty()),
                };
                self.call::<SessionCompact>(&supervisor, Some(&request_id), params)
                    .await
            }
            Op::Goal(_) | Op::Prediction { .. } => unreachable!("handled before opening a host"),
            Op::SideChatAsk { panel_id, text } => {
                self.ask_side_chat(&supervisor, panel_id, text).await
            }
            Op::SideChatControl { panel_id, close } => {
                self.control_side_chat(&supervisor, panel_id, close).await
            }
            Op::CommitMessage(params) => self.commit_message(&supervisor, *params).await,
            Op::GitAssist(params) => self.git_assist(&supervisor, *params).await,
            Op::AbortAutomation(turn) => self.abort_automation(&supervisor, turn).await,
            Op::Automation(params) => self.run_automation(&supervisor, *params).await,
            Op::ContextUsage => {
                let params = SessionTarget {
                    session_id: self.id.clone(),
                };
                self.call::<SessionGetContextUsage>(&supervisor, None, params)
                    .await
            }
            Op::SetPermissionMode(mode) => self.set_mode(&supervisor, mode).await,
            Op::Model(change) => self.model(&supervisor, change).await,
            Op::Abort => {
                let target = SessionTarget {
                    session_id: self.id.clone(),
                };
                let stopped = self.call::<SessionAbort>(&supervisor, None, target).await;
                // Pi sets the turn signal before its preflight returns. Releasing the ledger
                // first would race the host marking these tool items as interrupted.
                self.tool_io
                    .clear_approvals(&self.id.0, crate::tool_io::policy::Cleanup::Interrupted);
                // The turn is over: commands it left running stop too.
                self.tool_io.cancel_running(&self.id.0);
                stopped
            }
            Op::Queue(change) => self.queue(&supervisor, change).await,
            // Answered by the actor itself, or above.
            Op::MarkRead | Op::Prefs(_) | Op::Checkpoint(_) | Op::Environment { .. } => {
                Ok(Value::Null)
            }
        }
    }

    /// Runs `UserPromptSubmit` hooks; a block refuses the input with the hook's reason.
    async fn prompt_hooks(&self, text: &str) -> Result<Option<String>> {
        self.tool_io
            .user_prompt_submit(&self.id.0, text, &self.cancel)
            .await
            .map_err(|reason| {
                let mut error = piarc_protocol::ErrorObject::new(
                    piarc_protocol::ErrorKind::PermissionDenied,
                    format!("A UserPromptSubmit hook blocked this input: {reason}"),
                    false,
                );
                error.data.details = Some(json!({ "reason": "hookBlocked", "hookReason": reason }));
                Error::feature(&error)
            })
    }

    async fn prompt(
        &self,
        supervisor: &HostSupervisor,
        input: UserInput,
        hook_context: Option<String>,
        reference_context: Option<String>,
        command: Option<piarc_protocol::skills::PromptCommand>,
    ) -> Result<Value> {
        let request_id = match input.request_id {
            Some(key) => key,
            None => new_session_id()?,
        };
        if let Some(answer) = self.reconcile_input(&request_id).await? {
            return Ok(answer);
        }
        let params = SessionPromptParams {
            session_id: self.id.clone(),
            request_id: request_id.clone(),
            text: input.text,
            mentions: input.mentions,
            attachments: input.attachments,
            hook_context,
            reference_context,
            command,
        };
        self.call::<SessionPrompt>(supervisor, Some(&request_id), params)
            .await
    }

    async fn input<M>(
        &self,
        supervisor: &HostSupervisor,
        input: UserInput,
        hook_context: Option<String>,
        reference_context: Option<String>,
        command: Option<piarc_protocol::skills::PromptCommand>,
    ) -> Result<Value>
    where
        M: RequestMethod<Params = SessionInputParams>,
    {
        let request_id = match input.request_id {
            Some(key) => key,
            None => new_session_id()?,
        };
        let params = SessionInputParams {
            session_id: self.id.clone(),
            request_id: request_id.clone(),
            text: input.text,
            mentions: input.mentions,
            attachments: input.attachments,
            hook_context,
            reference_context,
            command,
        };
        self.call::<M>(supervisor, Some(&request_id), params).await
    }

    async fn call<M: RequestMethod>(
        &self,
        supervisor: &HostSupervisor,
        key: Option<&str>,
        params: M::Params,
    ) -> Result<Value> {
        supervisor
            .session_call::<M>(&self.id, key, params)
            .await
            .map(to_value)
            .map_err(host_error)
    }
}

/// Later changes win field by field.
fn merge_prefs(
    into: &mut piarc_store::SessionPrefsChange,
    change: piarc_store::SessionPrefsChange,
) {
    if change.custom_title.is_some() {
        into.custom_title = change.custom_title;
    }
    if change.pinned.is_some() {
        into.pinned = change.pinned;
    }
    if change.archived.is_some() {
        into.archived = change.archived;
    }
    if change.auto_title.is_some() {
        into.auto_title = change.auto_title;
    }
}

fn to_value<T: Serialize>(value: T) -> Value {
    serde_json::to_value(value).unwrap_or(Value::Null)
}
