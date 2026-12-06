//! Code intelligence (ADR-0148): the language servers Core runs for the `LSP` tool.
//!
//! One [`LspService`] per Core keeps the instances: one per server and project root (see
//! `piarc_lsp::roots`), started on first use, shared by every session whose file root contains
//! that project, stopped after [`LspLimits::idle`] without use, when their workspace closes and
//! when Core shuts down. A server that exits unexpectedly is restarted on the next use, at most
//! [`LspLimits::restarts`] times in [`LspLimits::restart_window`]; after that it stays failed
//! until the user restarts it or the settings change.
//!
//! Servers run outside the Bash sandbox with the command environment (architecture section
//! 6.10): they load the project's build scripts, so they start only for trusted projects
//! (checked by the caller, `tool_io::lsp`). Every state change is sent to the desktop on
//! [`LSP_ROUTE`] as an [`LspWorkspaceStatus`] of the affected workspace.

pub(crate) mod launch;
#[cfg(test)]
pub(crate) mod mock;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use piarc_lsp::catalog::{Catalog, TYPESCRIPT_VUE, VUE};
use piarc_lsp::client::{Client, ClientConfig};
use piarc_lsp::sweep::Sweep;
use piarc_lsp::{ServerSpec, uri};
use piarc_ports::ProcessSpawner;
use piarc_protocol::lsp::{LspServerState, LspServerStatus, LspWorkspaceStatus};

use crate::events::{Event, EventSender};
use crate::route::RouteKey;

/// The route of code intelligence status (`core/lsp`): an [`LspWorkspaceStatus`] whenever a
/// workspace's servers change.
pub const LSP_ROUTE: &str = "core/lsp";

/// Timing and size limits.
#[derive(Debug, Clone, Copy)]
pub struct LspLimits {
    /// An instance unused this long is stopped.
    pub idle: Duration,
    /// How long `initialize` may take.
    pub start: Duration,
    /// How long `initialize` may take for servers that import builds (jdtls, rust-analyzer).
    pub slow_start: Duration,
    /// How long one request may take.
    pub request: Duration,
    /// How long a query waits for a server to finish loading its project.
    pub ready: Duration,
    /// Unexpected exits allowed in [`LspLimits::restart_window`] before giving up.
    pub restarts: usize,
    /// See [`LspLimits::restarts`].
    pub restart_window: Duration,
    /// Instances running at most; the least recently used is stopped beyond it.
    pub instances: usize,
    /// Documents kept open per instance.
    pub documents: usize,
}

impl Default for LspLimits {
    fn default() -> Self {
        Self {
            idle: Duration::from_secs(15 * 60),
            start: Duration::from_secs(60),
            slow_start: Duration::from_secs(300),
            request: Duration::from_secs(30),
            ready: Duration::from_secs(45),
            restarts: 3,
            restart_window: Duration::from_secs(10 * 60),
            instances: 12,
            documents: 64,
        }
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Where an instance is in its life.
#[derive(Clone)]
enum Phase {
    Stopped,
    Starting,
    Running(Client),
    Failed { reason: String, permanent: bool },
}

/// One server for one project root.
pub(crate) struct Instance {
    pub spec: ServerSpec,
    pub root: PathBuf,
    /// The workspace (session file root) the instance was started for.
    pub workspace: PathBuf,
    phase: Mutex<Phase>,
    start_lock: tokio::sync::Mutex<()>,
    used: Mutex<Instant>,
    crashes: Mutex<Vec<Instant>>,
    /// Set when a command may have changed files: the next query scans for changes first.
    dirty: AtomicBool,
    sweep: Mutex<Option<Sweep>>,
    /// What runs, for the status.
    pub shown: Mutex<Option<String>>,
    /// Set while Core stops it on purpose (the exit is not a crash).
    stopping: AtomicBool,
    /// The Vue server's TypeScript companion (`tsserver/request` goes to it).
    companion: Mutex<Option<Arc<Instance>>>,
}

impl Instance {
    /// The running client, if any.
    pub fn client(&self) -> Option<Client> {
        match &*lock(&self.phase) {
            Phase::Running(c) if c.exit_status().is_none() => Some(c.clone()),
            _ => None,
        }
    }

    /// Pairs a Vue server with its TypeScript companion.
    pub fn set_companion(&self, companion: &Arc<Instance>) {
        *lock(&self.companion) = Some(Arc::clone(companion));
    }

    /// The running companion's client, when the instance has one.
    pub fn companion_client(&self) -> Option<Client> {
        lock(&self.companion).as_ref().and_then(|c| c.client())
    }

    /// Records a use (postpones the idle stop).
    pub fn touch(&self) {
        *lock(&self.used) = Instant::now();
    }

    /// Marks the project as possibly changed outside Core.
    pub fn mark_dirty(&self) {
        self.dirty.store(true, Ordering::Relaxed);
    }

    /// The changes since the last scan when the instance is dirty (scans on the blocking pool).
    pub async fn changes(self: &Arc<Self>) -> Vec<(PathBuf, u8)> {
        if !self.dirty.swap(false, Ordering::Relaxed) {
            return Vec::new();
        }
        let me = Arc::clone(self);
        tokio::task::spawn_blocking(move || {
            let mut slot = lock(&me.sweep);
            match slot.as_mut() {
                Some(sweep) => sweep.changes(&me.root),
                None => {
                    *slot = Some(new_sweep(&me.spec, &me.root));
                    Vec::new()
                }
            }
        })
        .await
        .unwrap_or_default()
    }

    /// Records a file Core changed, so the next scan does not report it again.
    pub fn note_written(&self, path: &Path) {
        if let Some(sweep) = lock(&self.sweep).as_mut() {
            sweep.note(path);
        }
    }

    fn state(&self) -> (LspServerState, Option<String>, Option<String>) {
        match &*lock(&self.phase) {
            Phase::Stopped => (LspServerState::Idle, None, None),
            Phase::Starting => (LspServerState::Starting, None, None),
            Phase::Running(c) => match c.busy() {
                Some(work) => (LspServerState::Indexing, Some(work), c.server_info()),
                None => (LspServerState::Ready, c.health(), c.server_info()),
            },
            Phase::Failed { reason, .. } => (LspServerState::Failed, Some(reason.clone()), None),
        }
    }
}

fn new_sweep(spec: &ServerSpec, root: &Path) -> Sweep {
    let extensions = spec
        .languages
        .iter()
        .flat_map(|l| l.extensions.iter().cloned())
        .collect();
    Sweep::new(root, extensions, spec.root_markers.clone())
}

/// What the service knows of a workspace, refreshed by `tool_io` on each use.
#[derive(Clone)]
pub(crate) struct WorkspaceInfo {
    pub catalog: Catalog,
    pub trusted: bool,
    /// For each server of the workspace's languages: what runs, or why it cannot.
    pub servers: Vec<(ServerSpec, Result<String, launch::Unavailable>)>,
    /// A limit of an available server, by id (the Vue server without its TypeScript
    /// companion), shown as its detail.
    pub notes: HashMap<String, String>,
}

/// The language servers of this Core.
pub struct LspService {
    spawner: Arc<dyn ProcessSpawner>,
    data_dir: PathBuf,
    events: Option<EventSender>,
    limits: LspLimits,
    instances: Mutex<HashMap<String, Arc<Instance>>>,
    workspaces: Mutex<HashMap<String, (PathBuf, WorkspaceInfo)>>,
    reaper: std::sync::Once,
}

impl std::fmt::Debug for LspService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LspService").finish_non_exhaustive()
    }
}

/// How to start an instance.
pub(crate) struct Start {
    pub prepared: launch::Prepared,
    pub settings: serde_json::Value,
}

impl LspService {
    /// A service starting servers with `spawner`, keeping their data under `data_dir/lsp`.
    pub(crate) fn new(
        spawner: Arc<dyn ProcessSpawner>,
        data_dir: PathBuf,
        events: Option<EventSender>,
        limits: LspLimits,
    ) -> Self {
        Self {
            spawner,
            data_dir,
            events,
            limits,
            instances: Mutex::default(),
            workspaces: Mutex::default(),
            reaper: std::sync::Once::new(),
        }
    }

    /// The limits.
    pub(crate) fn limits(&self) -> LspLimits {
        self.limits
    }

    /// Where servers keep their private data.
    pub(crate) fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    /// Records what `tool_io` learned of a workspace and announces it when it changed.
    pub(crate) fn remember(&self, workspace: &Path, info: WorkspaceInfo) {
        let key = uri::key(workspace);
        let changed = {
            let mut map = lock(&self.workspaces);
            let changed = map.get(&key).is_none_or(|(_, old)| {
                old.trusted != info.trusted
                    || old.catalog != info.catalog
                    || old.notes != info.notes
                    || old.servers.len() != info.servers.len()
                    || old
                        .servers
                        .iter()
                        .zip(&info.servers)
                        .any(|(a, b)| a.0.id != b.0.id || a.1 != b.1)
            });
            map.insert(key, (workspace.to_path_buf(), info));
            changed
        };
        if changed {
            self.announce(workspace);
        }
    }

    /// The instance for `spec` at `root` (created stopped when new).
    pub(crate) fn instance(
        &self,
        spec: &ServerSpec,
        root: &Path,
        workspace: &Path,
    ) -> Arc<Instance> {
        let key = format!("{}\n{}", spec.id, uri::key(root));
        let mut map = lock(&self.instances);
        if let Some(existing) = map.get(&key)
            && existing.spec == *spec
        {
            return Arc::clone(existing);
        }
        let instance = Arc::new(Instance {
            spec: spec.clone(),
            root: root.to_path_buf(),
            workspace: workspace.to_path_buf(),
            phase: Mutex::new(Phase::Stopped),
            start_lock: tokio::sync::Mutex::new(()),
            used: Mutex::new(Instant::now()),
            crashes: Mutex::default(),
            dirty: AtomicBool::new(false),
            sweep: Mutex::new(None),
            shown: Mutex::new(None),
            stopping: AtomicBool::new(false),
            companion: Mutex::new(None),
        });
        if let Some(old) = map.insert(key, Arc::clone(&instance))
            && let Some(client) = old.client()
        {
            // The settings changed the server: the old process goes.
            old.stopping.store(true, Ordering::Relaxed);
            tokio::spawn(async move { client.shutdown(Duration::from_secs(3)).await });
        }
        instance
    }

    /// The running client of `instance`, starting it (or restarting it after a crash) first.
    ///
    /// # Errors
    ///
    /// Why it is not running: it failed to start, or failed too often.
    pub(crate) async fn client(
        self: &Arc<Self>,
        instance: &Arc<Instance>,
        start: impl FnOnce() -> Result<Start, launch::Unavailable>,
    ) -> Result<Client, String> {
        instance.touch();
        if let Some(client) = instance.client() {
            return Ok(client);
        }
        let _turn = instance.start_lock.lock().await;
        if let Some(client) = instance.client() {
            return Ok(client);
        }
        if let Phase::Failed {
            reason,
            permanent: true,
        } = &*lock(&instance.phase)
        {
            return Err(reason.clone());
        }
        self.start_reaper();
        let start = start().map_err(|u| u.message().to_owned())?;
        *lock(&instance.shown) = Some(start.prepared.shown.clone());
        *lock(&instance.phase) = Phase::Starting;
        instance.stopping.store(false, Ordering::Relaxed);
        self.announce(&instance.workspace);
        let config = ClientConfig {
            name: format!("{} @ {}", instance.spec.id, instance.root.display()),
            program: start.prepared.program,
            args: start.prepared.args,
            env: start.prepared.env,
            root: instance.root.clone(),
            initialization_options: start.prepared.initialization_options,
            settings: start.settings,
            init_timeout: if instance.spec.slow_start {
                self.limits.slow_start
            } else {
                self.limits.start
            },
            ready: instance.spec.ready,
        };
        match Client::start(self.spawner.as_ref(), config).await {
            Ok(client) => {
                *lock(&instance.phase) = Phase::Running(client.clone());
                self.watch(instance, &client);
                self.announce(&instance.workspace);
                Ok(client)
            }
            Err(error) => {
                let reason = start_failure(&instance.spec, &error);
                let permanent = self.crashed(instance);
                *lock(&instance.phase) = Phase::Failed {
                    reason: reason.clone(),
                    permanent,
                };
                self.announce(&instance.workspace);
                Err(reason)
            }
        }
    }

    /// Whether `instance` failed too often now (recording one more failure).
    fn crashed(&self, instance: &Instance) -> bool {
        let mut crashes = lock(&instance.crashes);
        crashes.push(Instant::now());
        let window = self.limits.restart_window;
        crashes.retain(|t| t.elapsed() < window);
        crashes.len() > self.limits.restarts
    }

    /// Watches the client: an exit Core did not ask for is a crash.
    fn watch(self: &Arc<Self>, instance: &Arc<Instance>, client: &Client) {
        let (service, instance, client) = (Arc::clone(self), Arc::clone(instance), client.clone());
        tokio::spawn(async move {
            while !client.wait_exit(Duration::from_secs(3600)).await {}
            let current =
                matches!(&*lock(&instance.phase), Phase::Running(c) if c.name() == client.name());
            if !current {
                return;
            }
            if instance.stopping.load(Ordering::Relaxed) {
                *lock(&instance.phase) = Phase::Stopped;
            } else {
                let code = client
                    .exit_status()
                    .flatten()
                    .map_or_else(String::new, |c| format!(" with code {c}"));
                let tail = client.log_tail(4);
                let reason = if tail.is_empty() {
                    format!("the server exited{code}")
                } else {
                    format!("the server exited{code}: {tail}")
                };
                tracing::warn!(server = %instance.spec.id, root = %instance.root.display(), "{reason}");
                let permanent = service.crashed(&instance);
                *lock(&instance.phase) = Phase::Failed { reason, permanent };
            }
            service.announce(&instance.workspace);
        });
    }

    /// Stops an instance (`shutdown`, `exit`, then a kill).
    pub(crate) async fn stop(&self, instance: &Arc<Instance>) {
        let client = instance.client();
        instance.stopping.store(true, Ordering::Relaxed);
        if let Some(client) = client {
            client.shutdown(Duration::from_secs(3)).await;
        }
        *lock(&instance.phase) = Phase::Stopped;
        lock(&instance.crashes).clear();
        self.announce(&instance.workspace);
    }

    /// Restarts the instances of server `id` in `workspace` (the user's request): stops them
    /// and forgets their failures; they start again on the next query.
    pub(crate) async fn reset(&self, workspace: &Path, id: &str) {
        for instance in self.of_workspace(workspace) {
            if in_row(id, &instance) {
                self.stop(&instance).await;
            }
        }
        self.announce(workspace);
    }

    /// The instances started for `workspace`.
    pub(crate) fn of_workspace(&self, workspace: &Path) -> Vec<Arc<Instance>> {
        let key = uri::key(workspace);
        lock(&self.instances)
            .values()
            .filter(|i| uri::key(&i.workspace) == key)
            .cloned()
            .collect()
    }

    /// The running instances whose project root contains `path`.
    pub(crate) fn covering(&self, path: &Path) -> Vec<Arc<Instance>> {
        let path = uri::key(path);
        lock(&self.instances)
            .values()
            .filter(|i| {
                let root = uri::key(&i.root);
                path == root || path.starts_with(&format!("{}/", root.trim_end_matches('/')))
            })
            .filter(|i| i.client().is_some())
            .cloned()
            .collect()
    }

    /// Marks the instances under `root` as possibly changed (a command ran there).
    pub(crate) fn mark_dirty_under(&self, root: &Path) {
        let root = uri::key(root);
        for instance in lock(&self.instances).values() {
            let mine = uri::key(&instance.root);
            if mine.starts_with(&root) || root.starts_with(&mine) {
                instance.mark_dirty();
            }
        }
    }

    /// Stops every instance of `workspace` (it closed).
    pub(crate) async fn close_workspace(&self, workspace: &Path) {
        let instances = self.of_workspace(workspace);
        for instance in &instances {
            self.stop(instance).await;
        }
        let key = uri::key(workspace);
        lock(&self.instances).retain(|_, i| uri::key(&i.workspace) != key);
    }

    /// Stops every instance (Core shuts down).
    pub(crate) async fn shutdown(&self) {
        let all: Vec<Arc<Instance>> = lock(&self.instances).drain().map(|(_, i)| i).collect();
        let stops = all.iter().map(|i| {
            i.stopping.store(true, Ordering::Relaxed);
            let client = i.client();
            async move {
                if let Some(client) = client {
                    client.shutdown(Duration::from_secs(2)).await;
                }
            }
        });
        for stop in stops {
            stop.await;
        }
    }

    fn start_reaper(self: &Arc<Self>) {
        let service = Arc::downgrade(self);
        self.reaper.call_once(|| {
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_secs(60)).await;
                    let Some(service) = service.upgrade() else {
                        return;
                    };
                    service.reap().await;
                }
            });
        });
    }

    /// Stops idle instances and, beyond the instance limit, the least recently used.
    async fn reap(&self) {
        let mut running: Vec<(Instant, Arc<Instance>)> = lock(&self.instances)
            .values()
            .filter(|i| i.client().is_some())
            .map(|i| (*lock(&i.used), Arc::clone(i)))
            .collect();
        running.sort_by_key(|(used, _)| std::cmp::Reverse(*used));
        for (index, (used, instance)) in running.iter().enumerate() {
            if used.elapsed() > self.limits.idle || index >= self.limits.instances {
                self.stop(instance).await;
            } else if let Some(client) = instance.client() {
                client.close_unused(self.limits.documents, self.limits.idle);
            }
        }
    }

    /// The status of `workspace`'s servers.
    pub(crate) fn status(&self, workspace: &Path) -> LspWorkspaceStatus {
        let info = lock(&self.workspaces)
            .get(&uri::key(workspace))
            .map(|(_, i)| i.clone());
        let instances = self.of_workspace(workspace);
        let Some(info) = info else {
            return LspWorkspaceStatus {
                workspace: crate::lsp::shown_path(workspace),
                enabled: true,
                trusted: false,
                servers: Vec::new(),
                issues: Vec::new(),
            };
        };
        let mut servers = Vec::new();
        for (spec, resolved) in &info.servers {
            let mine: Vec<&Arc<Instance>> =
                instances.iter().filter(|i| in_row(&spec.id, i)).collect();
            let mut roots: Vec<String> =
                mine.iter().map(|i| relative(workspace, &i.root)).collect();
            roots.sort();
            roots.dedup();
            let (state, detail, version) = if !spec.enabled {
                (LspServerState::Disabled, None, None)
            } else if !info.trusted {
                (LspServerState::Untrusted, None, None)
            } else if let Err(why) = resolved {
                match why {
                    launch::Unavailable::Missing(m) => {
                        (LspServerState::Missing, Some(m.clone()), None)
                    }
                    launch::Unavailable::Unusable(m) => {
                        (LspServerState::Failed, Some(m.clone()), None)
                    }
                }
            } else {
                let (state, detail, _) = mine
                    .iter()
                    .map(|i| i.state())
                    .max_by_key(|(s, _, _)| rank(*s))
                    .unwrap_or((LspServerState::Idle, None, None));
                // The row's own server names the version, not a companion.
                let own = mine.iter().filter(|i| i.spec.id == spec.id);
                let version = own.chain(mine.iter()).find_map(|i| i.state().2);
                (state, detail, version)
            };
            let note = matches!(
                state,
                LspServerState::Idle | LspServerState::Starting | LspServerState::Ready
            )
            .then(|| info.notes.get(&spec.id).cloned())
            .flatten();
            let detail = detail.or(note);
            servers.push(LspServerStatus {
                id: spec.id.clone(),
                name: spec.name.clone(),
                languages: spec.languages.iter().map(|l| l.id.clone()).collect(),
                state,
                roots,
                detail,
                version: version.map(|v| short_version(&v)),
                install: (state == LspServerState::Missing && !spec.install.is_empty())
                    .then(|| spec.install.clone()),
                program: resolved.as_ref().ok().cloned(),
                custom: !spec.built_in,
            });
        }
        LspWorkspaceStatus {
            workspace: shown_path(workspace),
            enabled: info.catalog.enabled,
            trusted: info.trusted,
            servers,
            issues: info.catalog.issues.clone(),
        }
    }

    /// Sends the workspace's status on [`LSP_ROUTE`].
    pub(crate) fn announce(&self, workspace: &Path) {
        let Some(events) = &self.events else { return };
        let status = self.status(workspace);
        if let Ok(event) = Event::from_json(RouteKey::lsp(), &status) {
            let _ = events.try_send(event);
        }
    }
}

/// The order states are shown in when several instances of one server run.
/// Whether `instance` belongs to the status row `id`: the Vue row also covers the Vue server's
/// TypeScript companion, which has no row of its own.
fn in_row(id: &str, instance: &Instance) -> bool {
    instance.spec.id == id || (id == VUE && instance.spec.id == TYPESCRIPT_VUE)
}

fn rank(state: LspServerState) -> u8 {
    match state {
        LspServerState::Failed => 6,
        LspServerState::Starting => 5,
        LspServerState::Indexing => 4,
        LspServerState::Ready => 3,
        _ => 1,
    }
}

/// A server's name and version for display (gopls reports its whole build information).
fn short_version(info: &str) -> String {
    if let Some((name, rest)) = info.split_once(' ')
        && rest.trim_start().starts_with('{')
        && let Ok(build) = serde_json::from_str::<serde_json::Value>(rest)
        && let Some(version) = build.get("Version").and_then(|v| v.as_str())
    {
        return format!("{name} {version}");
    }
    info.chars().take(80).collect()
}

/// A path as the desktop shows it (no `\\?\`).
pub(crate) fn shown_path(path: &Path) -> String {
    uri::plain(path).display().to_string()
}

/// `root` relative to `workspace` with `/` separators (`.` for the workspace itself).
pub(crate) fn relative(workspace: &Path, root: &Path) -> String {
    let (w, r) = (uri::plain(workspace), uri::plain(root));
    match r.strip_prefix(&w) {
        Ok(rel) if rel.as_os_str().is_empty() => ".".into(),
        Ok(rel) => rel.to_string_lossy().replace('\\', "/"),
        Err(_) => shown_path(root),
    }
}

/// The reason a server failed to start, with a hint for known causes.
fn start_failure(spec: &ServerSpec, error: &piarc_lsp::Error) -> String {
    let text = error.to_string();
    if spec.id == "rust-analyzer" && text.contains("Unknown binary 'rust-analyzer") {
        return "the rust-analyzer component is not installed for this toolchain; install it with: rustup component add rust-analyzer".into();
    }
    if spec.id == "jdtls" && text.contains("code 13") {
        return format!(
            "jdtls did not start: this jdtls version may need a newer Java (set lsp.servers.jdtls.env.JAVA_HOME to a recent JDK). {text}"
        );
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_and_roots_read_well() {
        assert_eq!(
            short_version("gopls {\"GoVersion\":\"go1.27\",\"Version\":\"v0.24.0\"}"),
            "gopls v0.24.0"
        );
        assert_eq!(short_version("rust-analyzer 0.3.1"), "rust-analyzer 0.3.1");
        let w = std::env::temp_dir().join("w");
        assert_eq!(relative(&w, &w), ".");
        assert_eq!(relative(&w, &w.join("apps").join("web")), "apps/web");
    }
}
