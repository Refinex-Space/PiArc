//! Entity snapshots (architecture section 7.6): the workspace list on `core/workspaces` and the
//! session list on `core/sessions`, each with its own `revision`.
//!
//! One task builds and sends every snapshot, so revisions go out strictly increasing and in
//! order: a client keeps the snapshot with the highest revision and drops older ones, and an
//! older snapshot can never arrive after a newer one of the same list. Changes that arrive
//! together are folded into one snapshot.
//!
//! Lists merge two sources: the database (recent workspaces, the session index) and the live
//! state the actors report (open workspaces and their Agent Host, open sessions, their status
//! and unread flag). Live state wins for the fields it has.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use piarc_protocol::policy::{ApprovalRequest, PermissionMode};
use serde::Serialize;
use tokio::sync::mpsc;

use crate::events::{Event, EventSender};
use crate::route::RouteKey;
use crate::storage::Storage;

/// Where a workspace's Agent Host stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum HostState {
    /// The workspace is not open.
    Closed,
    /// Starting, or reopening the sessions that were open.
    Starting,
    /// Connected and every open session restored.
    Ready,
    /// Stopped after every session stayed idle past the threshold; restarts on demand.
    Reclaimed,
    /// Restarting after a crash.
    Restarting,
    /// Could not be started, or failed too often.
    Unavailable,
}

/// A session's state as Core computes it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SessionStatus {
    /// No turn running.
    Idle,
    /// A turn is running.
    Running,
    /// The last turn failed, or the session could not be opened or reopened.
    Error,
}

impl SessionStatus {
    /// The text stored in the `sessions` table.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Running => "running",
            Self::Error => "error",
        }
    }
}

/// One workspace of `core/workspaces`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceView {
    /// Canonical path.
    pub path: String,
    /// Name to show.
    pub display_name: String,
    /// The repository's main checkout (the trust key).
    pub main_checkout: String,
    /// Whether it is open.
    pub open: bool,
    /// Its Agent Host.
    pub host: HostState,
    /// When it was last opened (Unix ms).
    pub last_opened_at: i64,
}

/// What an open session's actor reports.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LiveSession {
    pub id: String,
    pub workspace: String,
    pub cwd: String,
    pub status: SessionStatus,
    pub unread: bool,
    pub automated: bool,
    pub error: Option<String>,
    /// Metadata the client changed while the session is open; written to the index once it
    /// has the session's row.
    pub prefs: piarc_store::SessionPrefsChange,
    /// The first message sent in this session, for its title until the index has one (Pi
    /// writes the file only with the first reply).
    pub first_message: Option<String>,
    /// Its worktree directory and the branch checked out there when it opened (T35).
    pub worktree: Option<(String, Option<String>)>,
    /// A draft session that has not taken its first input.
    pub draft: bool,
}

/// A session's worktree in `core/sessions` (T35).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeView {
    /// Its name (the directory's name).
    pub name: String,
    /// Its directory.
    pub path: String,
    /// Its branch, when known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// When an archived session's worktree is due for cleanup (Unix ms).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cleanup_at: Option<i64>,
    /// The cleanup found uncommitted changes: the user removes or keeps it.
    pub confirm_cleanup: bool,
    /// It was removed (its branch stays; reopening the session adds it again).
    pub removed: bool,
}

impl WorktreeView {
    fn new(path: &str) -> Self {
        Self {
            name: std::path::Path::new(path)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default(),
            path: path.to_owned(),
            branch: None,
            cleanup_at: None,
            confirm_cleanup: false,
            removed: false,
        }
    }
}

/// One session of `core/sessions`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionView {
    /// Session id.
    pub id: String,
    /// The workspace it belongs to.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    /// Its working directory.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// Current permission mode.
    pub permission_mode: PermissionMode,
    /// Requests awaiting the user's answer, in arrival order.
    pub approvals: Vec<ApprovalRequest>,
    /// Number of pending approvals the user can answer (cards the Auto mode reviewer is
    /// deciding do not count, T46).
    pub pending_approvals: usize,
    /// Auto mode's state when the session is in it (T46).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_review: Option<piarc_protocol::policy::AutoReviewStatus>,
    /// Its name, else its first message.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Core's state of it.
    pub status: SessionStatus,
    /// A turn completed since the client last showed it.
    pub unread: bool,
    /// Last turn was scheduled; its attention is managed by the automation inbox.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub automated: bool,
    /// Pinned to the top of its workspace.
    pub pinned: bool,
    /// Archived: hidden from the default list.
    pub archived: bool,
    /// Open in its workspace's Agent Host (or waiting for it).
    pub open: bool,
    /// `provider/id` of its model.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Messages in its file.
    pub message_count: i64,
    /// Unix ms of its first entry.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<i64>,
    /// Unix ms of its last entry.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<i64>,
    /// The session file it was forked from.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_session: Option<String>,
    /// Why it is in error.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Its worktree (T35).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree: Option<WorktreeView>,
    /// A draft: opened for the new-session view's tools, no input taken yet. Lists of sessions
    /// leave it out; its tools reach it by id.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub draft: bool,
}

pub(crate) enum SnapshotMsg {
    Workspace(WorkspaceView),
    Session(LiveSession),
    SessionClosed(String),
    /// A session's mode, pending approvals and Auto mode status (T46).
    Policy(
        String,
        PermissionMode,
        Vec<ApprovalRequest>,
        Option<piarc_protocol::policy::AutoReviewStatus>,
    ),
    /// A subagent session started under a main session (`Some`) or ended (`None`), T31: its
    /// approvals show in the main session's entry; it has no entry of its own.
    Subagent(String, Option<String>),
    /// Read the database again (after an index sync or a write).
    Reload,
    /// Send both lists again (a client subscribed anew).
    Resend,
}

/// Sends changes to the snapshot task. Cheap to clone.
#[derive(Clone)]
pub(crate) struct Snapshots {
    goal_turns: Arc<std::sync::Mutex<BTreeMap<String, String>>>,
    tx: mpsc::UnboundedSender<SnapshotMsg>,
    activity: Arc<std::sync::Mutex<Activity>>,
    running: Arc<std::sync::Mutex<Vec<RunningSession>>>,
}

/// A session in a turn, as last listed: the Git panel refuses operations that rewrite the
/// files such a session works on (ADR-0085 rule 5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RunningSession {
    pub id: String,
    pub title: Option<String>,
    pub cwd: Option<String>,
    pub workspace: Option<String>,
}

/// The activity counts of `core/activity` (T35): what the menu-bar or tray icon shows, taken
/// from the session list as last sent. Archived sessions do not count.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    /// Sessions in a turn.
    pub running: usize,
    /// Sessions waiting for an approval.
    pub awaiting: usize,
    /// The sessions waiting for an approval (at most [`ACTIVITY_LISTED`]).
    pub awaiting_sessions: Vec<ActivitySession>,
}

/// A session the tray menu lists.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivitySession {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
}

/// Sessions the tray menu lists at most.
pub const ACTIVITY_LISTED: usize = 20;

impl Activity {
    fn of(list: &[SessionView]) -> Self {
        let active = list.iter().filter(|v| !v.archived && !v.draft);
        let waiting: Vec<&SessionView> =
            active.clone().filter(|v| v.pending_approvals > 0).collect();
        Self {
            running: active
                .filter(|v| v.status == SessionStatus::Running)
                .count(),
            awaiting: waiting.len(),
            awaiting_sessions: waiting
                .iter()
                .take(ACTIVITY_LISTED)
                .map(|v| ActivitySession {
                    id: v.id.clone(),
                    title: v.title.clone(),
                    workspace: v.workspace.clone(),
                })
                .collect(),
        }
    }
}

impl Snapshots {
    pub(crate) fn bind_goal_turn(&self, session: &str, turn: Option<&str>) {
        let mut turns = self
            .goal_turns
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(turn) = turn {
            turns.insert(session.into(), turn.into());
        } else {
            turns.remove(session);
        }
    }
    pub fn spawn(
        handle: &tokio::runtime::Handle,
        events: EventSender,
        storage: Storage,
        automations: Option<crate::automations::Service>,
    ) -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        let activity = Arc::new(std::sync::Mutex::new(Activity::default()));
        let running = Arc::new(std::sync::Mutex::new(Vec::new()));
        let goal_turns = Arc::default();
        let task = SnapshotTask {
            goal_turns: Arc::clone(&goal_turns),
            automations,
            rx,
            events,
            storage,
            activity: Arc::clone(&activity),
            running: Arc::clone(&running),
            resend_activity: true,
            workspaces: BTreeMap::new(),
            live: BTreeMap::new(),
            policies: BTreeMap::new(),
            subagents: BTreeMap::new(),
            recent: Vec::new(),
            removed: BTreeSet::new(),
            indexed: Vec::new(),
            workspace_revision: 0,
            session_revision: 0,
        };
        handle.spawn(task.run());
        let snapshots = Self {
            goal_turns,
            tx,
            activity,
            running,
        };
        snapshots.send(SnapshotMsg::Reload);
        snapshots
    }

    pub fn send(&self, msg: SnapshotMsg) {
        // The task ends only when Core shuts down; nothing is left to tell then.
        let _ = self.tx.send(msg);
    }

    /// The sessions in a turn, as last listed.
    pub fn running_sessions(&self) -> Vec<RunningSession> {
        self.running
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// The activity counts as last sent.
    pub fn activity(&self) -> Activity {
        self.activity
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }
}

struct SnapshotTask {
    goal_turns: Arc<std::sync::Mutex<BTreeMap<String, String>>>,
    automations: Option<crate::automations::Service>,
    rx: mpsc::UnboundedReceiver<SnapshotMsg>,
    events: EventSender,
    storage: Storage,
    /// The counts last sent on `core/activity` (shared with [`Snapshots::activity`]).
    activity: Arc<std::sync::Mutex<Activity>>,
    /// The sessions in a turn (shared with [`Snapshots::running_sessions`]).
    running: Arc<std::sync::Mutex<Vec<RunningSession>>>,
    /// Send the counts with the next list even when unchanged (a client subscribed anew).
    resend_activity: bool,
    /// Workspaces the actors reported, by path.
    workspaces: BTreeMap<String, WorkspaceView>,
    /// Open sessions, by id.
    live: BTreeMap<String, LiveSession>,
    policies: BTreeMap<
        String,
        (
            PermissionMode,
            Vec<ApprovalRequest>,
            Option<piarc_protocol::policy::AutoReviewStatus>,
        ),
    >,
    /// Running subagent sessions → their main session.
    subagents: BTreeMap<String, String>,
    recent: Vec<piarc_store::WorkspaceRecord>,
    /// Workspaces the user removed from the list: neither they nor their sessions are listed.
    removed: BTreeSet<String>,
    indexed: Vec<piarc_store::SessionRecord>,
    workspace_revision: u64,
    session_revision: u64,
}

impl SnapshotTask {
    async fn goal_wait(&self, root: &str) -> crate::Result<()> {
        use piarc_protocol::goal::GoalStatus as S;
        let turn = self
            .goal_turns
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(root)
            .cloned();
        let Some(turn) = turn else { return Ok(()) };
        let mut pending = self
            .policies
            .iter()
            .filter(|(id, _)| {
                id.as_str() == root || self.subagents.get(*id).is_some_and(|r| r == root)
            })
            .flat_map(|(_, (_, requests, _))| requests)
            .filter(|r| {
                r.review.as_ref().is_none_or(|review| {
                    review.state != piarc_protocol::policy::ReviewState::Reviewing
                })
            });
        let next = match pending.next() {
            Some(r)
                if matches!(
                    r.kind,
                    piarc_protocol::policy::ApprovalKind::Question
                        | piarc_protocol::policy::ApprovalKind::Elicitation
                ) =>
            {
                S::AwaitingUserInput
            }
            Some(_) => S::AwaitingApproval,
            None => S::Active,
        };
        let id = root.to_owned();
        let changed = self
            .storage
            .run(move |db| -> crate::Result<bool> {
                let Some(mut g) = db.session_goal(&id)? else {
                    return Ok(false);
                };
                if !matches!(
                    g.status,
                    S::Active | S::AwaitingUserInput | S::AwaitingApproval
                ) || g.status == next
                    || g.turn_id.as_ref() != Some(&turn)
                {
                    return Ok(false);
                }
                let old = g.version;
                let now = crate::storage::now_ms();
                if let Some(start) = g.executing_since.take() {
                    g.active_ms = g.active_ms.saturating_add(now.saturating_sub(start).max(0));
                }
                if next == S::Active {
                    g.executing_since = Some(now);
                }
                g.status = next;
                g.version += 1;
                g.updated_at = crate::storage::now_ms();
                g.reason = match next {
                    S::AwaitingUserInput => "waitingForInput",
                    S::AwaitingApproval => "waitingForApproval",
                    _ => "resumed",
                }
                .into();
                crate::goals::save(db, &g, Some(old), None, false)?;
                Ok(true)
            })
            .await??;
        if changed {
            self.events.send(crate::events::Event::from_json(crate::route::RouteKey::session(root)?,&serde_json::json!({"method":"session/goalChanged","params":{"sessionId":root}}))?).await?;
        }
        Ok(())
    }
    async fn run(mut self) {
        while let Some(first) = self.rx.recv().await {
            let mut batch = vec![first];
            while let Ok(more) = self.rx.try_recv() {
                batch.push(more);
            }
            let (mut workspaces, mut sessions, mut reload) = (false, false, false);
            for msg in batch {
                match msg {
                    SnapshotMsg::Workspace(view) => {
                        self.workspaces.insert(view.path.clone(), view);
                        workspaces = true;
                    }
                    SnapshotMsg::Session(live) => {
                        self.live.insert(live.id.clone(), live);
                        sessions = true;
                    }
                    SnapshotMsg::SessionClosed(id) => {
                        self.policies.remove(&id);
                        self.live.remove(&id);
                        sessions = true;
                    }
                    SnapshotMsg::Policy(id, mode, requests, auto) => {
                        if let Some(service) = &self.automations
                            && let Err(e) = service
                                .approval(&id, !requests.is_empty(), &self.events)
                                .await
                        {
                            tracing::warn!("automation approval state: {e}");
                        }
                        let root = self
                            .subagents
                            .get(&id)
                            .cloned()
                            .unwrap_or_else(|| id.clone());
                        self.policies.insert(id, (mode, requests, auto));
                        if let Err(e) = self.goal_wait(&root).await {
                            tracing::error!(%e,"goal approval projection failed");
                        }
                        sessions = true;
                    }
                    SnapshotMsg::Subagent(id, Some(root)) => {
                        self.subagents.insert(id, root);
                        sessions = true;
                    }
                    SnapshotMsg::Subagent(id, None) => {
                        self.subagents.remove(&id);
                        self.policies.remove(&id);
                        sessions = true;
                    }
                    SnapshotMsg::Reload => reload = true,
                    SnapshotMsg::Resend => {
                        (workspaces, sessions) = (true, true);
                        self.resend_activity = true;
                    }
                }
            }
            if reload {
                self.reload().await;
                (workspaces, sessions) = (true, true);
            }
            if workspaces && !self.emit_workspaces().await {
                return;
            }
            if sessions && !self.emit_sessions().await {
                return;
            }
        }
    }

    async fn reload(&mut self) {
        match self
            .storage
            .run(|store| {
                Ok::<_, piarc_store::Error>((
                    store.workspaces()?,
                    store.removed_workspaces()?,
                    store.sessions()?,
                ))
            })
            .await
        {
            Ok(Ok((recent, removed, indexed))) => {
                self.recent = recent;
                self.removed = removed.into_iter().collect();
                self.indexed = indexed;
            }
            Ok(Err(error)) => {
                tracing::warn!(target: "piarc_core::sessions", "cannot read the session index: {error}");
            }
            // The database closed: Core is shutting down.
            Err(_) => {}
        }
    }

    /// Sends the workspace list; false once the event queue is closed.
    async fn emit_workspaces(&mut self) -> bool {
        self.workspace_revision += 1;
        let mut list: BTreeMap<String, WorkspaceView> = self
            .recent
            .iter()
            .map(|record| {
                let view = WorkspaceView {
                    path: record.path.clone(),
                    display_name: record.display_name.clone(),
                    main_checkout: record.main_checkout.clone(),
                    open: false,
                    host: HostState::Closed,
                    last_opened_at: record.last_opened_at,
                };
                (record.path.clone(), view)
            })
            .collect();
        for (path, view) in &self.workspaces {
            if !self.removed.contains(path) {
                list.insert(path.clone(), view.clone());
            }
        }
        let mut workspaces: Vec<WorkspaceView> = list.into_values().collect();
        workspaces.sort_by_key(|w| std::cmp::Reverse(w.last_opened_at));
        let payload = serde_json::json!({
            "revision": self.workspace_revision,
            "workspaces": workspaces,
        });
        self.emit(RouteKey::workspaces(), &payload).await
    }

    /// Sends the session list; false once the event queue is closed.
    async fn emit_sessions(&mut self) -> bool {
        self.session_revision += 1;
        let mut list: Vec<SessionView> = self
            .indexed
            .iter()
            // A subagent's session is reached from its card, not the sidebar (T31).
            .filter(|record| record.meta.subagent_parent.is_none())
            .map(|record| {
                let mut view = indexed_view(record);
                if let Some(live) = self.live.get(&record.id) {
                    apply_live(&mut view, live, Some(record));
                }
                view
            })
            .collect();
        for live in self.live.values() {
            if !self.indexed.iter().any(|record| record.id == live.id) {
                let mut view = empty_view(&live.id);
                apply_live(&mut view, live, None);
                list.push(view);
            }
        }
        // A removed workspace's sessions are grouped under it in the sidebar: none are listed.
        list.retain(|view| {
            view.workspace
                .as_ref()
                .or(view.cwd.as_ref())
                .is_none_or(|path| !self.removed.contains(path))
        });
        for view in &mut list {
            if let Some((mode, requests, auto)) = self.policies.get(&view.id) {
                view.permission_mode = *mode;
                view.pending_approvals = waiting(requests);
                view.approvals.clone_from(requests);
                view.auto_review.clone_from(auto);
            }
            // The approvals its subagents wait for (each card names its subagent).
            for (child, _) in self.subagents.iter().filter(|(_, root)| **root == view.id) {
                if let Some((_, requests, _)) = self.policies.get(child) {
                    view.pending_approvals += waiting(requests);
                    view.approvals.extend(requests.iter().cloned());
                }
            }
        }
        let activity = Activity::of(&list);
        *self
            .running
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = list
            .iter()
            .filter(|v| !v.archived && v.status == SessionStatus::Running)
            .map(|v| RunningSession {
                id: v.id.clone(),
                title: v.title.clone(),
                cwd: v.cwd.clone(),
                workspace: v.workspace.clone(),
            })
            .collect();
        let payload = serde_json::json!({
            "revision": self.session_revision,
            "sessions": list,
        });
        if !self.emit(RouteKey::sessions(), &payload).await {
            return false;
        }
        self.emit_activity(activity).await
    }

    /// Sends the activity counts when they changed (and once at the start).
    async fn emit_activity(&mut self, activity: Activity) -> bool {
        {
            let mut last = self
                .activity
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if *last == activity && !std::mem::take(&mut self.resend_activity) {
                return true;
            }
            self.resend_activity = false;
            last.clone_from(&activity);
        }
        match serde_json::to_value(&activity) {
            Ok(payload) => self.emit(RouteKey::activity(), &payload).await,
            Err(_) => true,
        }
    }

    async fn emit(&self, route: RouteKey, payload: &serde_json::Value) -> bool {
        match Event::from_json(route, payload) {
            Ok(event) => self.events.send(event).await.is_ok(),
            Err(error) => {
                tracing::error!(target: "piarc_core::sessions", "cannot encode a snapshot: {error}");
                true
            }
        }
    }
}

fn indexed_view(record: &piarc_store::SessionRecord) -> SessionView {
    let meta = &record.meta;
    SessionView {
        id: record.id.clone(),
        workspace: record.workspace_path.clone().or_else(|| meta.cwd.clone()),
        cwd: meta.cwd.clone(),
        title: record.title().map(str::to_owned),
        status: if record.status.as_deref() == Some("error") {
            SessionStatus::Error
        } else {
            SessionStatus::Idle
        },
        unread: record.unread,
        automated: false,
        pinned: record.pinned,
        archived: record.archived,
        open: false,
        permission_mode: PermissionMode::Default,
        approvals: Vec::new(),
        pending_approvals: 0,
        auto_review: None,
        model: meta
            .model_provider
            .as_ref()
            .zip(meta.model_id.as_ref())
            .map(|(provider, id)| format!("{provider}/{id}")),
        message_count: meta.message_count,
        created_at: meta.created_at,
        updated_at: meta.updated_at,
        parent_session: meta.parent_session.clone(),
        error: record.index_error.clone(),
        worktree: record.worktree.as_ref().map(|w| WorktreeView {
            branch: w.branch.clone(),
            cleanup_at: w.cleanup_at,
            confirm_cleanup: w.confirm,
            removed: w.removed_at.is_some(),
            ..WorktreeView::new(&w.path)
        }),
        draft: false,
    }
}

/// Cards the user can answer: not those the Auto mode reviewer is still deciding (T46).
fn waiting(requests: &[ApprovalRequest]) -> usize {
    requests
        .iter()
        .filter(|r| {
            r.review
                .as_ref()
                .is_none_or(|review| review.state != piarc_protocol::policy::ReviewState::Reviewing)
        })
        .count()
}

fn empty_view(id: &str) -> SessionView {
    SessionView {
        id: id.to_owned(),
        workspace: None,
        cwd: None,
        title: None,
        status: SessionStatus::Idle,
        unread: false,
        automated: false,
        pinned: false,
        archived: false,
        open: true,
        permission_mode: PermissionMode::Default,
        approvals: Vec::new(),
        pending_approvals: 0,
        auto_review: None,
        model: None,
        message_count: 0,
        created_at: None,
        updated_at: None,
        parent_session: None,
        error: None,
        worktree: None,
        draft: false,
    }
}

/// The title of an open session: the user's (changed while open, else stored), Pi's session
/// name, the generated one (ADR-0106, new, else stored), the first message (stored, else the
/// one this actor sent: Pi writes the file only with the first reply).
fn live_title(record: Option<&piarc_store::SessionRecord>, live: &LiveSession) -> Option<String> {
    let custom = match &live.prefs.custom_title {
        Some(change) => change.clone(),
        None => record.and_then(|r| r.custom_title.clone()),
    };
    custom
        .or_else(|| record.and_then(|r| r.meta.name.clone()))
        .or_else(|| live.prefs.auto_title.clone())
        .or_else(|| record.and_then(|r| r.auto_title.clone()))
        .or_else(|| record.and_then(|r| r.meta.first_message.clone()))
        .or_else(|| live.first_message.clone())
}

/// Live state over the indexed view of `record` (none until the index has the session).
fn apply_live(
    view: &mut SessionView,
    live: &LiveSession,
    record: Option<&piarc_store::SessionRecord>,
) {
    view.workspace = Some(live.workspace.clone());
    view.cwd = Some(live.cwd.clone());
    view.draft = live.draft;
    view.status = live.status;
    view.unread = live.unread;
    view.automated = live.automated;
    view.open = true;
    view.error.clone_from(&live.error);
    view.title = live_title(record, live);
    if let Some(pinned) = live.prefs.pinned {
        view.pinned = pinned;
    }
    if let Some(archived) = live.prefs.archived {
        view.archived = archived;
    }
    if view.worktree.is_none()
        && let Some((path, branch)) = &live.worktree
    {
        view.worktree = Some(WorktreeView {
            branch: branch.clone(),
            ..WorktreeView::new(path)
        });
    }
}
