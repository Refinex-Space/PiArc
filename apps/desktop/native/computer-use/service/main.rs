//! PiArc's private SDK adapter. Only its fixed command set can reach the native worker.
mod hosted;
mod icons;
mod identity;
mod scene;
#[cfg(windows)]
mod windows_identity;
#[cfg(windows)]
mod windows_peer;
use cua_driver_contract::{AppInfo, ListAppsInput, ListWindowsInput};
use cua_driver_sdk::{
    ConfiguredDriverOptions, CuaDriver, CuaDriverSession, EmbeddedEnvironmentVariable,
    PrivateWorkerOptions, RuntimeAuthorizationOptions, SessionPermissionMode,
    TrustedSessionOptions,
};
use identity::Instance;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::{self, BufRead, Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
};
use uuid::Uuid;

const PROTOCOL: u32 = 1;
const MAX_REQUEST: usize = 32768;
const MAX_REPLY: usize = 12 * 1024 * 1024;
const DRIVER_SHA: &str = env!("PIARC_COMPUTER_DRIVER_SHA256");
/// How long typing in the composer reuses one enumeration of installed apps. Identity, window
/// and action requests never use it: they always read the live process and window lists.
const CATALOG_TTL: std::time::Duration = std::time::Duration::from_secs(30);
type Fault = &'static str;
type Result<T> = std::result::Result<T, Fault>;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Command {
    Status,
    Apps {
        query: String,
    },
    Identity {
        app: String,
    },
    Windows {
        app: String,
        principals: Vec<Value>,
    },
    Observe {
        app: String,
        window: String,
        #[serde(default)]
        image: bool,
        #[serde(default)]
        crop: Option<scene::Crop>,
    },
    Act {
        app: String,
        window: String,
        observation: String,
        action: scene::Action,
        foreground: bool,
        #[serde(default, rename = "checkOnly")]
        check_only: bool,
    },
    Cursor {
        enabled: bool,
    },
}

struct Adapter {
    session: Arc<CuaDriverSession>,
    generation: String,
    windows: HashMap<String, (String, Instance, u64, u32)>,
    observations: HashMap<String, scene::Observation>,
    catalog: Option<(std::time::Instant, Vec<AppInfo>)>,
    icons: HashMap<String, Option<String>>,
}

fn text(value: &str, limit: usize) -> String {
    value
        .chars()
        .filter(|c| !c.is_control())
        .take(limit)
        .collect()
}

fn app_id(app: &AppInfo) -> Option<String> {
    let identity = app.bundle_id.as_deref().unwrap_or("");
    let location = app.launch_path.as_deref().unwrap_or("");
    if identity.is_empty() && location.is_empty() {
        return None;
    }
    Some(format!(
        "{:x}",
        Sha256::digest(format!("{identity}\0{location}"))
    ))
}

impl Adapter {
    async fn apps(&self) -> Result<Vec<AppInfo>> {
        self.session
            .list_apps(ListAppsInput {})
            .await
            .map(|v| v.apps)
            .map_err(|_| "discoveryFailed")
    }
    /// The installed and running apps for catalog search, enumerated at most every CATALOG_TTL.
    async fn catalog(&mut self) -> Result<Vec<AppInfo>> {
        if let Some((at, apps)) = &self.catalog {
            if at.elapsed() < CATALOG_TTL {
                return Ok(apps.clone());
            }
        }
        let apps = self.apps().await?;
        self.catalog = Some((std::time::Instant::now(), apps.clone()));
        Ok(apps)
    }
    /// Icons of the packaged apps among these rows, read once per app id.
    async fn packaged_icons(
        &mut self,
        rows: &[(String, Option<String>)],
    ) -> HashMap<String, String> {
        let missing: Vec<(String, String)> = rows
            .iter()
            .filter(|(id, _)| !self.icons.contains_key(id))
            .filter_map(|(id, launch)| {
                let aumid = icons::packaged_aumid(launch.as_deref()?)?;
                Some((id.clone(), aumid.to_owned()))
            })
            .collect();
        if !missing.is_empty() {
            let read = tokio::task::spawn_blocking(move || {
                missing
                    .into_iter()
                    .map(|(id, aumid)| (id, icons::packaged_png(&aumid)))
                    .collect::<Vec<_>>()
            })
            .await
            .unwrap_or_default();
            if self.icons.len() > 512 {
                self.icons.clear();
            }
            self.icons.extend(read);
        }
        rows.iter()
            .filter_map(|(id, _)| Some((id.clone(), self.icons.get(id)?.clone()?)))
            .collect()
    }
    /// Running targets of one catalog app, including frames of hosted packaged apps.
    async fn targets(&self, app: &str) -> Result<Vec<hosted::Target>> {
        let apps = self.apps().await?;
        let hosted = tokio::task::spawn_blocking(hosted::scan)
            .await
            .map_err(|_| "discoveryFailed")?;
        Ok(hosted::targets(
            &apps,
            |a| app_id(a).as_deref() == Some(app),
            &hosted,
        ))
    }
    async fn run(&mut self, call: Command) -> Result<Value> {
        match call {
            Command::Status => {
                #[cfg(target_os = "macos")]
                let permissions = {
                    let value = cua_driver_sdk::current_mac_os_permission_status();
                    json!({"accessibility":value.accessibility,"screenRecording":value.screen_recording})
                };
                #[cfg(target_os = "windows")]
                let permissions =
                    json!({"ordinaryDesktop":identity::resolve(std::process::id()).is_some()});
                Ok(
                    json!({"protocol":PROTOCOL,"generation":self.generation,"permissions":permissions}),
                )
            }
            Command::Apps { query } => {
                if query.len() > 256 {
                    return Err("invalidRequest");
                }
                let needle = query.to_lowercase();
                let hosted = tokio::task::spawn_blocking(hosted::scan)
                    .await
                    .map_err(|_| "discoveryFailed")?;
                let mut rows: Vec<_> = self
                    .catalog()
                    .await?
                    .into_iter()
                    .filter_map(|a| {
                        let name = text(&a.name, 120);
                        if !catalog_match(&a, &name, &needle) {
                            return None;
                        }
                        let running = a.running || hosted::is_hosted(&a, &hosted);
                        Some((!running, name, app_id(&a)?, running, a.launch_path.clone()))
                    })
                    .collect();
                rows.sort();
                rows.dedup_by(|a, b| a.2 == b.2);
                rows.truncate(40);
                // The composer shows at most five apps; read icons for the first few rows only.
                let pairs: Vec<_> = rows
                    .iter()
                    .take(8)
                    .map(|r| (r.2.clone(), r.4.clone()))
                    .collect();
                let pngs = self.packaged_icons(&pairs).await;
                Ok(
                    json!({"apps":rows.into_iter().map(|(_,name,id,running,icon)| {
                    let png = pngs.get(&id).cloned();
                    json!({"id":id,"name":name,"running":running,"iconPath":icon,"iconPng":png})
                }).collect::<Vec<_>>()}),
                )
            }
            Command::Identity { app } => {
                let mut principals = Vec::new();
                for t in self.targets(&app).await? {
                    let instance = identity::resolve(t.pid).ok_or("unsupportedDesktop")?;
                    if instance.guarded() {
                        return Err("scopeDenied");
                    }
                    let principal = identity::principal(&instance);
                    if identity::resolve(t.pid).as_ref() != Some(&instance) {
                        return Err("staleWindow");
                    }
                    let principal = json!({"instance":format!("{}:{}",instance.pid,instance.birth),"identity":principal});
                    if !principals.contains(&principal) {
                        principals.push(principal);
                    }
                }
                if principals.is_empty() {
                    return Err("appNotRunning");
                }
                principals.sort_by_key(|p| p["instance"].as_str().unwrap_or("").to_owned());
                Ok(json!({"principals":principals}))
            }
            Command::Windows { app, principals } => {
                let matching = self.targets(&app).await?;
                if matching.is_empty() {
                    return Err("appNotRunning");
                }
                let mut rows = Vec::new();
                for active in matching {
                    let Some(instance) = identity::resolve(active.pid) else {
                        continue;
                    };
                    if instance.guarded() {
                        continue;
                    }
                    let principal = json!({"instance":format!("{}:{}",instance.pid,instance.birth),"identity":identity::principal(&instance)});
                    if !principals.contains(&principal)
                        || identity::resolve(active.pid).as_ref() != Some(&instance)
                    {
                        return Err("staleWindow");
                    }
                    let listed = self
                        .session
                        .list_windows(ListWindowsInput {
                            pid: Some(active.owner),
                            on_screen_only: None,
                        })
                        .await
                        .map_err(|_| "discoveryFailed")?;
                    for w in listed
                        .windows
                        .into_iter()
                        .filter(|w| {
                            w.pid == Some(active.owner)
                                && w.window_id != 0
                                && active.frame.is_none_or(|f| f == w.window_id)
                        })
                        .take(40 - rows.len())
                    {
                        let id = format!(
                            "{:x}",
                            Sha256::digest(format!(
                                "{}:{}:{}:{}",
                                self.generation, instance.pid, instance.birth, w.window_id
                            ))
                        );
                        if self.windows.len() >= 512 && !self.windows.contains_key(&id) {
                            return Err("windowLimit");
                        }
                        self.windows.insert(
                            id.clone(),
                            (app.clone(), instance.clone(), w.window_id, active.owner),
                        );
                        rows.push(json!({"id":id,"title":text(&w.title,160)}));
                    }
                    if rows.len() == 40 {
                        break;
                    }
                }
                Ok(json!({"windows":rows}))
            }
            Command::Observe {
                app,
                window,
                image,
                crop,
            } => self.observe(&app, &window, image, crop).await,
            Command::Act {
                app,
                window,
                observation,
                action,
                foreground,
                check_only,
            } => {
                self.act(&app, &window, &observation, action, foreground, check_only)
                    .await
            }
            Command::Cursor { enabled } => {
                let reply = self
                    .session
                    .call_tool(
                        "set_agent_cursor_enabled".into(),
                        json!({"enabled":enabled}).to_string(),
                    )
                    .await
                    .map_err(|_| "driverUnavailable")?;
                if reply.is_error {
                    Err("cursorUnavailable")
                } else {
                    Ok(json!({"enabled":enabled}))
                }
            }
        }
    }
    async fn live(
        &self,
        app: &str,
        window: &str,
    ) -> Result<(Instance, u64, cua_driver_contract::WindowBounds, u32)> {
        let (selected, instance, wid, owner) = self.windows.get(window).ok_or("staleWindow")?;
        let (instance, wid, owner) = (instance.clone(), *wid, *owner);
        if app != selected || identity::resolve(instance.pid).as_ref() != Some(&instance) {
            return Err("staleWindow");
        }
        // A hosted frame must still host this exact app process under the same owner.
        let actual =
            self.targets(app).await?.into_iter().any(|t| {
                t.pid == instance.pid && t.owner == owner && t.frame.is_none_or(|f| f == wid)
            });
        if !actual {
            return Err("staleWindow");
        }
        let windows = self
            .session
            .list_windows(ListWindowsInput {
                pid: Some(owner),
                on_screen_only: None,
            })
            .await
            .map_err(|_| "staleWindow")?;
        if instance.guarded() {
            return Err("scopeDenied");
        }
        let w = windows
            .windows
            .into_iter()
            .find(|w| w.pid == Some(owner) && w.window_id == wid)
            .ok_or("staleWindow")?;
        Ok((instance, wid, w.bounds, owner))
    }
}

fn verified_driver() -> Result<PathBuf> {
    let image = std::env::current_exe().map_err(|_| "driverUnavailable")?;
    let path = image
        .parent()
        .ok_or("driverUnavailable")?
        .join(if cfg!(windows) {
            "cua-driver.exe"
        } else {
            "cua-driver"
        });
    let mut file = std::fs::File::open(&path).map_err(|_| "driverUnavailable")?;
    let mut digest = Sha256::new();
    io::copy(&mut file, &mut digest).map_err(|_| "integrity")?;
    if format!("{:x}", digest.finalize()) != DRIVER_SHA {
        return Err("integrity");
    }
    Ok(path)
}

/// Whether a catalog row matches the lowercase query: its display name (微信), or the file
/// name of its program without the extension (weixin), as typed in either script.
fn catalog_match(app: &AppInfo, name: &str, needle: &str) -> bool {
    let program = app
        .bundle_id
        .as_deref()
        .filter(|id| id.to_ascii_lowercase().ends_with(".exe"))
        .and_then(|exe| Path::new(exe).file_stem())
        .and_then(|stem| stem.to_str())
        .map(str::to_lowercase);
    name.to_lowercase().contains(needle) || program.is_some_and(|p| p.contains(needle))
}

/// Where the driver's app scan finds Start Menu shortcuts. It reads `%ProgramData%` and
/// `%APPDATA%` (installed_apps.rs); in the private worker nothing else reads `%APPDATA%`.
#[derive(Default)]
struct StartMenuRoots {
    roaming: Option<String>,
    program_data: Option<String>,
}

#[cfg(windows)]
fn start_menu_roots() -> StartMenuRoots {
    use windows::Win32::UI::Shell::{FOLDERID_ProgramData, FOLDERID_RoamingAppData};
    let path = |id| hosted::known_folder(id).and_then(|p| p.to_str().map(str::to_owned));
    StartMenuRoots {
        roaming: path(&FOLDERID_RoamingAppData),
        program_data: path(&FOLDERID_ProgramData),
    }
}

#[cfg(not(windows))]
fn start_menu_roots() -> StartMenuRoots {
    StartMenuRoots::default()
}

/// The worker's environment. Everything it may write (home, temporary and local app data,
/// its own state) is the private temporary home. The two Start Menu roots are the user's real
/// folders, so desktop apps installed through shortcuts appear in the catalog by their names.
fn worker_environment(home: &str, roots: &StartMenuRoots) -> Vec<(&'static str, String)> {
    let mut env = vec![
        ("HOME", home.to_owned()),
        ("TMPDIR", home.to_owned()),
        ("LOCALAPPDATA", home.to_owned()),
        (
            "APPDATA",
            roots.roaming.clone().unwrap_or_else(|| home.to_owned()),
        ),
        ("CUA_DRIVER_RS_HOME", home.to_owned()),
        ("CUA_DRIVER_RS_UPDATE_CHECK", "0".to_owned()),
        ("CUA_TELEMETRY_ENABLED", "false".to_owned()),
        ("CUA_DRIVER_RS_TELEMETRY_ENABLED", "0".to_owned()),
    ];
    if let Some(program_data) = &roots.program_data {
        env.push(("ProgramData", program_data.clone()));
    }
    env
}

#[cfg(test)]
mod catalog_tests {
    use super::{AppInfo, catalog_match};

    #[test]
    fn a_desktop_app_matches_by_its_name_or_its_program_file() {
        let wechat = AppInfo {
            pid: 19136,
            name: "微信".into(),
            running: true,
            active: false,
            bundle_id: Some("D:\\Program Files\\Tencent\\Weixin\\Weixin.exe".into()),
            launch_path: Some("D:\\Program Files\\Tencent\\Weixin\\Weixin.exe".into()),
            kind: Some("desktop".into()),
            last_used: None,
        };
        assert!(catalog_match(&wechat, "微信", "微信"));
        assert!(catalog_match(&wechat, "微信", "weixin"));
        assert!(catalog_match(&wechat, "微信", ""));
        assert!(!catalog_match(&wechat, "微信", "qq"));
        // A packaged app's bundle id is a package family, not a program file.
        let store = AppInfo {
            bundle_id: Some("Microsoft.WindowsCalculator_8wekyb3d8bbwe".into()),
            ..wechat
        };
        assert!(!catalog_match(&store, "Windows 计算器", "microsoft"));
    }
}

#[cfg(test)]
mod environment_tests {
    use super::{StartMenuRoots, worker_environment};

    // Core starts the service with only five variables and the service pointed %APPDATA% at
    // its temporary home, so the driver's Start Menu scan found no desktop apps: 微信 and
    // 逸集控 could not be mentioned and a running WeChat appeared only as "Weixin".
    #[test]
    fn the_app_scan_sees_both_start_menus_but_writes_only_to_the_private_home() {
        let roots = StartMenuRoots {
            roaming: Some("C:\\Users\\u\\AppData\\Roaming".into()),
            program_data: Some("C:\\ProgramData".into()),
        };
        let env = worker_environment("T:\\home", &roots);
        let get = |k: &str| env.iter().find(|(n, _)| *n == k).map(|(_, v)| v.as_str());
        assert_eq!(get("APPDATA"), Some("C:\\Users\\u\\AppData\\Roaming"));
        assert_eq!(get("ProgramData"), Some("C:\\ProgramData"));
        for private in ["HOME", "TMPDIR", "LOCALAPPDATA", "CUA_DRIVER_RS_HOME"] {
            assert_eq!(get(private), Some("T:\\home"), "{private}");
        }
        let unknown = worker_environment("T:\\home", &StartMenuRoots::default());
        assert!(unknown.contains(&("APPDATA", "T:\\home".to_owned())));
        assert!(!unknown.iter().any(|(n, _)| *n == "ProgramData"));
    }
}

fn worker(home: &Path) -> Result<Arc<CuaDriver>> {
    let path = verified_driver()?;
    #[cfg(target_os = "windows")]
    if identity::resolve(std::process::id()).is_none() {
        return Err("unsupportedDesktop");
    }
    let home = home.to_str().ok_or("driverUnavailable")?;
    let environment = worker_environment(home, &start_menu_roots())
        .into_iter()
        .map(|(name, value)| EmbeddedEnvironmentVariable {
            name: name.into(),
            value,
        })
        .collect();
    let mode = SessionPermissionMode::Standard;
    CuaDriver::create_private_worker(PrivateWorkerOptions {
        binary_path: path.to_string_lossy().into_owned(),
        host_bundle_id: "cn.piarc.computer".into(),
        startup_timeout_ms: Some(10000),
        shutdown_timeout_ms: Some(1000),
        inherit_stderr: false,
        environment,
        configured_driver: ConfiguredDriverOptions {
            claude_code_compatibility: false,
            authorization: RuntimeAuthorizationOptions {
                allowed_modes: vec![mode],
                compatibility_mode: mode,
                compatibility_capability_manifest_path: None,
                compatibility_bounded_manifest_path: None,
                unrestricted_acknowledged: false,
                max_session_ttl_seconds: 3600,
                max_idle_ttl_seconds: 600,
            },
        },
    })
    .map_err(|_| "driverUnavailable")
}

fn frame(reader: &mut impl BufRead) -> io::Result<Option<Command>> {
    let mut line = Vec::new();
    if reader
        .take((MAX_REQUEST + 1) as u64)
        .read_until(b'\n', &mut line)?
        == 0
    {
        return Ok(None);
    }
    if line.len() > MAX_REQUEST || line.last() != Some(&b'\n') {
        return Err(io::Error::other("invalid frame"));
    }
    serde_json::from_slice(&line)
        .map(Some)
        .map_err(|_| io::Error::other("invalid command"))
}

fn send(value: &Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(value).map_err(|_| "invalidResult")?;
    if bytes.len() > MAX_REPLY {
        bytes = br#"{"error":"resultLimit"}"#.to_vec();
    }
    bytes.push(b'\n');
    let mut out = io::stdout().lock();
    out.write_all(&bytes)
        .and_then(|()| out.flush())
        .map_err(|_| "disconnected")
}

fn main() {
    #[cfg(target_os = "macos")]
    {
        use std::{ffi::CString, os::unix::ffi::OsStrExt};
        extern "C" {
            fn piarc_computer_pair(path: *const std::ffi::c_char) -> i32;
        }
        let args: Vec<_> = std::env::args_os().skip(1).collect();
        let [flag, socket] = args.as_slice() else {
            std::process::exit(2)
        };
        if flag != "--pair" {
            std::process::exit(2)
        }
        let Ok(path) = CString::new(socket.as_os_str().as_bytes()) else {
            std::process::exit(2)
        };
        // SAFETY: the path is a live C string. The native function authenticates the kernel peer
        // and completes user pairing on the AppKit main thread before exposing the descriptors.
        if unsafe { piarc_computer_pair(path.as_ptr()) } != 0 {
            std::process::exit(1)
        }
    }
    #[cfg(windows)]
    {
        let caller = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.ancestors().nth(3).map(|root| root.join("PiArc.exe")));
        if std::env::args_os().len() != 1
            || !caller.is_some_and(|path| windows_peer::admitted(&path))
        {
            std::process::exit(2)
        }
    }
    let result = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|_| "driverUnavailable")
        .and_then(|rt| rt.block_on(serve()));
    if result.is_err() {
        std::process::exit(1)
    }
}

async fn serve() -> Result<()> {
    let home = std::env::temp_dir().join(format!("piarc-computer-{}", Uuid::new_v4()));
    let mut dir = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        dir.mode(0o700);
    }
    dir.create(&home).map_err(|_| "driverUnavailable")?;
    let result = run_service(&home).await;
    let cleanup = std::fs::remove_dir_all(&home).map_err(|_| "cleanupFailed");
    result.and(cleanup)
}

async fn run_service(home: &Path) -> Result<()> {
    let driver = worker(home)?;
    let result = serve_driver(driver.clone()).await;
    let shutdown = driver.shutdown().await.map_err(|_| "shutdownFailed");
    result.and(shutdown)
}

async fn serve_driver(driver: Arc<CuaDriver>) -> Result<()> {
    let metadata = driver.metadata().await.map_err(|_| "driverUnavailable")?;
    if metadata.driver_version != "0.68.0"
        || !driver.socket_path().is_empty()
        || metadata.pid == std::process::id()
    {
        return Err("driverMismatch");
    }
    let generation = Uuid::new_v4().to_string();
    let session = driver
        .create_trusted_session(TrustedSessionOptions {
            public_session: generation.clone(),
            mode: SessionPermissionMode::Standard,
            ttl_seconds: 3600,
            idle_ttl_seconds: 600,
            capability_manifest_path: None,
            bounded_manifest_path: None,
        })
        .map_err(|_| "driverUnavailable")?;
    let mut adapter = Adapter {
        session,
        generation,
        windows: HashMap::new(),
        observations: HashMap::new(),
        catalog: None,
        icons: HashMap::new(),
    };
    let (tx, mut rx) = tokio::sync::mpsc::channel(1);
    let (ended, mut closed) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let mut input = io::stdin().lock();
        while let Ok(Some(request)) = frame(&mut input) {
            if tx.try_send(request).is_err() {
                break;
            }
        }
        let _ = ended.send(());
    });
    loop {
        let request = tokio::select! {biased; _=&mut closed=>break, next=rx.recv()=>match next{Some(r)=>r,None=>break}};
        let result = tokio::select! {biased; _=&mut closed=>break, r=adapter.run(request)=>r};
        send(&match result {
            Ok(result) => json!({"result":result}),
            Err(code) => json!({"error":code}),
        })?;
    }
    adapter.session.close();
    Ok(())
}
