//! Native desktop control belongs to this Core. The adapter has no model or public listener.
mod transport;

use crate::{Error, Result, client_settings, managed::ManagedSettings};
use piarc_protocol::ErrorKind;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use tokio_util::sync::CancellationToken;
use transport::{Failure, Link};

pub(crate) fn error(code: &'static str) -> Error {
    Error::Feature {
        kind: match code {
            "invalidRequest" => ErrorKind::InvalidParams,
            "cancelled" => ErrorKind::Cancelled,
            "driverTimeout" => ErrorKind::Timeout,
            "runtimeUnavailable" | "notConnected" => ErrorKind::HostUnavailable,
            _ => ErrorKind::PermissionDenied,
        },
        retryable: false,
        message: code.into(),
        details: None,
    }
}

#[derive(Default)]
struct State {
    link: Option<Arc<Link>>,
    paused: bool,
    opening: Option<CancellationToken>,
    retiring: Vec<Arc<Link>>,
    // UI discovery registers display metadata only. A mention grants no OS or product permission.
    apps: HashMap<String, String>,
    targets: HashMap<String, HashMap<String, String>>,
    scope: HashSet<(String, String)>,
    observations: HashMap<(String, String), String>,
    active: HashMap<String, (String, CancellationToken)>,
    foreground: Option<String>,
    writers: HashMap<String, String>,
    window_choices: HashMap<String, (String, String)>,
    previews: HashMap<String, (std::time::Instant, Value)>,
}

impl State {
    fn running(&self, session: &str, run: &str) -> bool {
        self.active
            .get(session)
            .is_some_and(|(id, token)| id == run && !token.is_cancelled())
    }
}

pub(crate) struct Desktop {
    dir: Option<PathBuf>,
    data: PathBuf,
    managed: ManagedSettings,
    state: Mutex<State>,
}
impl Desktop {
    pub fn new(dir: Option<PathBuf>, data: PathBuf, managed: ManagedSettings) -> Self {
        Self {
            dir,
            data,
            managed,
            state: Mutex::default(),
        }
    }
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
    pub fn enabled(&self) -> bool {
        self.managed
            .snapshot()
            .managed
            .value
            .pointer("/computerUse/enabled")
            != Some(&Value::Bool(false))
            && client_settings::read(&self.data)
                .ok()
                .and_then(|v| v.pointer("/computerUse/enabled").and_then(Value::as_bool))
                == Some(true)
    }
    fn cursor(&self) -> bool {
        client_settings::read(&self.data)
            .ok()
            .and_then(|v| v.pointer("/computerUse/cursor").and_then(Value::as_bool))
            != Some(false)
    }
    fn link(&self) -> std::result::Result<Arc<Link>, Failure> {
        if !self.enabled() {
            self.cut();
            return Err("disabled");
        }
        if self.state().paused {
            return Err("paused");
        }
        self.state()
            .link
            .clone()
            .filter(|l| !l.cancel.is_cancelled())
            .ok_or("notConnected")
    }
    fn cut(&self) -> Option<Arc<Link>> {
        let mut state = self.state();
        if let Some(open) = state.opening.take() {
            open.cancel();
        }
        for (_, cancel) in state.active.values() {
            cancel.cancel();
        }
        let link = state.link.take();
        let mut retiring = std::mem::take(&mut state.retiring);
        retiring.retain(|l| !l.retired());
        if let Some(l) = &link {
            l.cancel.cancel();
            retiring.push(l.clone());
        }
        *state = State {
            retiring,
            ..State::default()
        };
        link
    }
    pub async fn stop(&self) {
        if let Some(link) = self.cut() {
            link.stop().await;
        }
    }
    pub async fn pause(&self) {
        let running = {
            let mut s = self.state();
            s.paused = true;
            s.scope.clear();
            s.previews.clear();
            s.window_choices.clear();
            s.observations.clear();
            for (_, token) in s.active.values() {
                token.cancel();
            }
            !s.active.is_empty()
        };
        if running {
            self.stop().await;
            self.state().paused = true;
        }
    }
    pub async fn resume(&self) -> Result<Value> {
        self.state().paused = false;
        self.connect().await
    }
    pub fn forget(&self, session: &str) {
        let mut s = self.state();
        s.previews.remove(session);
        s.window_choices.remove(session);
        s.targets.remove(session);
        s.scope.retain(|(id, _)| id != session);
        s.observations.retain(|(id, _), _| id != session);
        if let Some((_, c)) = s.active.get(session) {
            c.cancel();
        }
    }
    pub fn interrupt(&self, session: &str) {
        let mut s = self.state();
        s.previews.remove(session);
        s.window_choices.remove(session);
        s.scope.retain(|(id, _)| id != session);
        s.observations.retain(|(id, _), _| id != session);
        if let Some((_, c)) = s.active.get(session) {
            c.cancel();
        }
    }
    pub fn select(&self, session: &str, id: &str, label: &str) -> Result<()> {
        if !self.enabled() {
            return Err(error("disabled"));
        }
        let mut state = self.state();
        if state.apps.get(id).is_none_or(|name| name != label) {
            return Err(error("staleApplication"));
        }
        let list = state.targets.entry(session.into()).or_default();
        if list.len() >= 16 && !list.contains_key(id) {
            return Err(error("targetLimit"));
        }
        list.insert(id.into(), label.into());
        Ok(())
    }
    pub fn selected(&self, session: &str) -> Value {
        let s = self.state();
        let mut rows: Vec<_> = s
            .targets
            .get(session)
            .into_iter()
            .flatten()
            .map(|(id, name)| (name, id))
            .collect();
        rows.sort();
        json!({"apps":rows.into_iter().map(|(name,id)|json!({"id":id,"name":name})).collect::<Vec<_>>()})
    }
    pub fn authorized_target(&self, session: &str, app: &str) -> bool {
        self.state()
            .targets
            .get(session)
            .is_some_and(|apps| apps.contains_key(app))
    }
    pub async fn status(&self) -> Value {
        let enabled = self.enabled();
        if !enabled {
            self.cut();
        }
        let (link, opening, stopping) = {
            let s = self.state();
            (
                s.link.clone(),
                s.opening.is_some(),
                s.retiring.iter().any(|l| !l.retired()),
            )
        };
        let report = match link.filter(|l| !l.cancel.is_cancelled()) {
            Some(link) => link.call(json!({"op":"status"})).await.ok(),
            None => None,
        };
        json!({"enabled":enabled,"cursor":self.cursor(),"available":self.dir.as_ref().is_some_and(|d|runtime_present(d)),
               "state":if self.state().paused{"paused"}else if stopping{"stopping"}else if !enabled{"disabled"}else if report.is_some(){"connected"}else if opening{"connecting"}else{"notConnected"},
               "runtime":report})
    }
    pub async fn configure(&self, enabled: bool) -> Result<Value> {
        client_settings::write_user_value(
            &self.data,
            &self.managed,
            "/computerUse/enabled",
            Some(json!(enabled)),
        )?;
        if enabled {
            return self.connect().await;
        }
        self.stop().await;
        Ok(self.status().await)
    }
    pub async fn set_cursor(&self, enabled: bool) -> Result<Value> {
        if let Ok(link) = self.link() {
            link.call(json!({"op":"cursor","enabled":enabled}))
                .await
                .map_err(error)?;
        }
        client_settings::write_user_value(
            &self.data,
            &self.managed,
            "/computerUse/cursor",
            Some(json!(enabled)),
        )?;
        Ok(self.status().await)
    }
    pub async fn connect(&self) -> Result<Value> {
        if !self.enabled() {
            return Err(error("disabled"));
        }
        if self.link().is_ok() {
            return Ok(self.status().await);
        }
        let dir = self
            .dir
            .as_ref()
            .filter(|d| runtime_present(d))
            .ok_or_else(|| error("runtimeUnavailable"))?;
        let start = CancellationToken::new();
        {
            let mut s = self.state();
            if s.opening.is_some()
                || s.retiring.iter().any(|l| !l.retired())
                || s.link
                    .as_ref()
                    .is_some_and(|l| l.cancel.is_cancelled() && !l.retired())
            {
                return Err(error("busy"));
            }
            s.opening = Some(start.clone());
        }
        let opened = Link::open(dir, start.child_token()).await;
        {
            let mut s = self.state();
            if start.is_cancelled() {
                return Err(error("cancelled"));
            }
            s.opening = None;
            let link = opened.map_err(error)?;
            s.scope.clear();
            s.previews.clear();
            s.window_choices.clear();
            s.observations.clear();
            s.apps.clear();
            s.writers.clear();
            s.foreground = None;
            s.link = Some(link);
        }
        let link = self.link().map_err(error)?;
        if let Err(f) = link
            .call(json!({"op":"cursor","enabled":self.cursor()}))
            .await
        {
            self.stop().await;
            return Err(error(f));
        }
        Ok(self.status().await)
    }
    pub async fn search(&self, query: &str) -> Result<Value> {
        if query.len() > 256 {
            return Err(error("invalidRequest"));
        }
        if !self.enabled() {
            return Ok(json!([]));
        }
        let link = match self.link() {
            Ok(l) => l,
            Err("notConnected") => return Ok(json!([])),
            Err(f) => return Err(error(f)),
        };
        let result = link
            .call(json!({"op":"apps","query":query}))
            .await
            .map_err(error)?;
        let rows = result["apps"]
            .as_array()
            .ok_or_else(|| error("invalidResponse"))?;
        let mut state = self.state();
        if link.cancel.is_cancelled() {
            return Err(error("cancelled"));
        }
        if state.apps.len() > 4096 {
            state.apps.clear();
        }
        for r in rows {
            if let (Some(id), Some(name)) = (r["id"].as_str(), r["name"].as_str()) {
                state.apps.insert(id.into(), name.into());
            }
        }
        Ok(json!(rows))
    }
    pub async fn command(
        &self,
        request: Value,
        cancel: &CancellationToken,
    ) -> std::result::Result<Value, Failure> {
        let link = self.link()?;
        tokio::select! {biased; ()=cancel.cancelled()=>{link.cancel.cancel();Err("cancelled")},r=link.call(request)=>r}
    }
}

#[cfg(target_os = "macos")]
fn runtime_present(dir: &Path) -> bool {
    dir.join("PiArc Computer.app/Contents/MacOS/PiArcComputer")
        .is_file()
}
#[cfg(windows)]
fn runtime_present(dir: &Path) -> bool {
    dir.join("piarc-computer-service.exe").is_file()
}
#[cfg(not(any(windows, target_os = "macos")))]
fn runtime_present(_: &Path) -> bool {
    false
}

impl Desktop {
    pub fn ready(&self, project: &Path) -> bool {
        local_project(project) && self.link().is_ok()
    }
    pub fn app_name(&self, id: &str, app: &str) -> Option<String> {
        self.state().targets.get(id)?.get(app).cloned()
    }
    pub fn preview(
        self: &Arc<Self>,
        id: &str,
        app: &str,
        window: &str,
        observation: &str,
        png: &str,
        frame: &Value,
    ) {
        let mut s = self.state();
        s.previews
            .retain(|_, (t, _)| t.elapsed() < std::time::Duration::from_secs(60));
        if s.observations
            .get(&(id.into(), window.into()))
            .is_none_or(|seen| seen != observation)
        {
            return;
        }
        if s.previews.len() < 4 || s.previews.contains_key(id) {
            s.previews.insert(id.into(),(std::time::Instant::now(),json!({"app":app,"window":window,"observation":observation,"png":png,"frame":frame})));
            let owner = Arc::downgrade(self);
            let (id, observation) = (id.to_owned(), observation.to_owned());
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                if let Some(c) = owner.upgrade() {
                    let mut state = c.state();
                    if state
                        .previews
                        .get(&id)
                        .is_some_and(|(_, p)| p["observation"] == observation)
                    {
                        state.previews.remove(&id);
                    }
                }
            });
        }
    }
    pub fn local_preview(&self, id: &str) -> Value {
        if !self.enabled() {
            return Value::Null;
        }
        let mut s = self.state();
        s.previews
            .retain(|_, (t, _)| t.elapsed() < std::time::Duration::from_secs(60));
        s.previews.get(id).map_or(Value::Null, |(_, v)| v.clone())
    }
    pub fn permitted(&self, principals: &[Value]) -> bool {
        let Ok(user) = client_settings::read(&self.data) else {
            return false;
        };
        let managed = self.managed.snapshot();
        principals.iter().all(|p| {
            piarc_config::computer_use::permitted(
                user.pointer("/computerUse/appAccess"),
                managed.managed.value.pointer("/computerUse/appAccess"),
                &p["identity"],
            )
        })
    }
    pub fn scope(&self, id: &str, app: &str) -> bool {
        self.state().scope.contains(&(id.into(), app.into()))
    }
    pub fn choose_window(&self, session: &str, run: &str, summary: &str, title: &str) -> bool {
        let mut s = self.state();
        if !s.running(session, run) {
            return false;
        }
        let title = title
            .chars()
            .map(|ch| {
                if ch.is_control() || matches!(ch,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}') {
                    '�'
                } else {
                    ch
                }
            })
            .collect();
        s.window_choices
            .insert(session.into(), (summary.into(), title));
        true
    }
    pub fn end_window_choice(&self, session: &str, summary: &str) {
        let mut s = self.state();
        if s.window_choices
            .get(session)
            .is_some_and(|(key, _)| key == summary)
        {
            s.window_choices.remove(session);
        }
    }
    pub fn dialog_detail(&self, session: &str, summary: &str) -> String {
        self.state()
            .window_choices
            .get(session)
            .filter(|(key, _)| key == summary)
            .map_or_else(
                || summary.to_owned(),
                |(_, title)| format!("{summary}\n{title}"),
            )
    }
    pub fn remember_scope(&self, id: &str, run: &str, app: &str) -> bool {
        let mut s = self.state();
        if !s.running(id, run) {
            return false;
        }
        s.scope.insert((id.into(), app.into()));
        true
    }
    pub fn invalidate_observations(&self, id: &str) {
        let mut s = self.state();
        s.observations.retain(|(owner, _), _| owner != id);
        s.previews.remove(id);
    }
    pub fn observe_for(&self, id: &str, run: &str, window: &str, observation: &str) -> bool {
        let mut s = self.state();
        if !s.running(id, run) {
            return false;
        }
        if s.previews
            .get(id)
            .is_some_and(|(_, preview)| preview["window"] == window)
        {
            s.previews.remove(id);
        }
        s.observations
            .insert((id.into(), window.into()), observation.into());
        true
    }
    pub fn claim_observation(&self, id: &str, window: &str, observation: &str) -> bool {
        let mut s = self.state();
        let key = (id.into(), window.into());
        if s.observations.get(&key).is_none_or(|v| v != observation) {
            return false;
        }
        s.observations.remove(&key);
        if s.previews
            .get(id)
            .is_some_and(|(_, v)| v["observation"] == observation)
        {
            s.previews.remove(id);
        }
        true
    }
    pub fn start_call(&self, session: &str, call: &str, token: CancellationToken) -> bool {
        let mut s = self.state();
        if s.active.contains_key(session) {
            return false;
        }
        s.active.insert(session.into(), (call.into(), token));
        true
    }
    pub fn end_call(&self, session: &str, call: &str) {
        let mut s = self.state();
        if s.active.get(session).is_some_and(|(c, _)| c == call) {
            s.active.remove(session);
        }
    }
    pub fn write_lease(&self, session: &str, window: &str, foreground: bool) -> bool {
        let mut s = self.state();
        if s.writers.contains_key(window)
            || s.foreground.is_some()
            || foreground && !s.writers.is_empty()
        {
            return false;
        }
        s.writers.insert(window.into(), session.into());
        if foreground {
            s.foreground = Some(session.into())
        }
        true
    }
    pub fn release_write(&self, session: &str, window: &str) {
        let mut s = self.state();
        if s.writers.get(window).is_some_and(|owner| owner == session) {
            s.writers.remove(window);
        }
        if s.foreground.as_deref() == Some(session) {
            s.foreground = None
        }
    }
}

#[cfg(target_os = "macos")]
#[allow(
    unsafe_code,
    reason = "statfs reads the kernel-reported filesystem flags for a validated local path"
)]
fn local_project(path: &Path) -> bool {
    use std::{ffi::CString, mem::MaybeUninit, os::unix::ffi::OsStrExt};
    let Ok(p) = CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    let mut stat = MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: the path and output buffer are valid for the call; success initializes statfs.
    unsafe {
        libc::statfs(p.as_ptr(), stat.as_mut_ptr()) == 0
            && stat.assume_init().f_flags & libc::MNT_LOCAL as u32 != 0
    }
}

#[cfg(windows)]
#[allow(
    unsafe_code,
    reason = "GetDriveTypeW requires a borrowed, NUL-terminated local drive root"
)]
fn local_project(path: &Path) -> bool {
    use std::path::{Component, Prefix};
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return false;
    };
    let (Prefix::Disk(d) | Prefix::VerbatimDisk(d)) = prefix.kind() else {
        return false;
    };
    let root = [u16::from(d), 58, 92, 0];
    // SAFETY: root is a terminated drive-letter root and lives throughout this call.
    let drive = unsafe { windows_sys::Win32::Storage::FileSystem::GetDriveTypeW(root.as_ptr()) };
    matches!(drive, 2 | 3 | 6)
}
#[cfg(not(any(windows, target_os = "macos")))]
fn local_project(_: &Path) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Temp(PathBuf);

    impl Drop for Temp {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).expect("remove isolated desktop settings");
        }
    }
    fn isolated(name: &str) -> (Temp, Desktop) {
        let path = std::env::temp_dir().join(format!(
            "piarc-computer-{name}-{}-{}",
            std::process::id(),
            crate::storage::now_ms()
        ));
        std::fs::create_dir(&path).unwrap();
        let desktop = Desktop::new(None, path.clone(), ManagedSettings::none());
        (Temp(path), desktop)
    }
    #[tokio::test]
    async fn thr20_image_expires_when_its_observation_is_replaced_or_claimed() {
        let (_dir, desktop) = isolated("stale");
        let desktop = Arc::new(desktop);
        desktop.start_call("s", "run", CancellationToken::new());
        client_settings::write_user_value(
            &desktop.data,
            &desktop.managed,
            "/computerUse/enabled",
            Some(json!(true)),
        )
        .unwrap();
        desktop.observe_for("s", "run", "w", "first");
        desktop.preview("s", "app", "w", "first", "fixture", &json!({}));
        assert_eq!(desktop.local_preview("s")["observation"], "first");
        desktop.observe_for("s", "run", "w", "next");
        assert!(desktop.local_preview("s").is_null());
        desktop.preview("s", "app", "w", "next", "fixture", &json!({}));
        assert!(desktop.claim_observation("s", "w", "next"));
        assert!(desktop.local_preview("s").is_null());
    }

    #[test]
    fn thr20_cancelled_call_cannot_recreate_observation_or_consent() {
        let (_dir, desktop) = isolated("cancel");
        let token = CancellationToken::new();
        desktop.start_call("s", "run", token.clone());
        desktop.interrupt("s");
        desktop.observe_for("s", "run", "w", "late");
        desktop.remember_scope("s", "run", "late-instance");
        assert!(!desktop.claim_observation("s", "w", "late"));
        assert!(!desktop.scope("s", "late-instance"));
    }

    #[test]
    fn thr20_desktop_leases_are_scoped_and_stop_invalidates_all_pending_calls() {
        let (_dir, desktop) = isolated("leases");
        let active = CancellationToken::new();
        assert!(desktop.start_call("s", "run", active.clone()));
        assert!(!desktop.start_call("s", "other", CancellationToken::new()));
        assert!(desktop.write_lease("s", "window", false));
        assert!(!desktop.write_lease("other", "window", false));
        assert!(!desktop.write_lease("other", "another", true));
        desktop.release_write("other", "window");
        assert!(!desktop.write_lease("other", "window", false));
        desktop.release_write("s", "window");
        assert!(desktop.write_lease("other", "another", true));
        assert!(!desktop.write_lease("s", "window", false));
        desktop.remember_scope("s", "run", "instance");
        desktop.observe_for("s", "run", "window", "snapshot");
        desktop.cut();
        assert!(active.is_cancelled());
        assert!(!desktop.scope("s", "instance"));
        assert!(!desktop.claim_observation("s", "window", "snapshot"));
    }
}
