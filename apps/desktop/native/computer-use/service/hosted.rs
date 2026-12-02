//! Running targets of one catalog app, including packaged (UWP) apps whose top-level frame
//! belongs to the system ApplicationFrameHost rather than to the app process.
//!
//! The driver's app list only marks a process as running when it owns a visible top-level
//! window. A UWP app such as Calculator owns just the `CoreWindow` child of a frame that
//! `ApplicationFrameHost.exe` owns, so its installed entry stays `running: false`. Identity is
//! still checked on the app process; the driver addresses the frame through its owner.
use cua_driver_contract::AppInfo;

/// A visible frame of the trusted system ApplicationFrameHost and the app process it hosts.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Hosted {
    pub host: u32,
    pub frame: u64,
    pub app: u32,
    pub aumid: String,
}

/// One running instance: `pid` is the process whose identity is checked, `owner` owns the
/// native window the driver addresses. They differ only for a hosted frame, which is then the
/// only window of that instance.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Target {
    pub pid: u32,
    pub owner: u32,
    pub frame: Option<u64>,
}

/// Running targets of the catalog app that `matches` selects.
pub fn targets(
    apps: &[AppInfo],
    matches: impl Fn(&AppInfo) -> bool,
    hosted: &[Hosted],
) -> Vec<Target> {
    let mut out: Vec<Target> = apps
        .iter()
        .filter(|a| a.running && a.pid != 0 && matches(a))
        .map(|a| Target {
            pid: a.pid,
            owner: a.pid,
            frame: None,
        })
        .collect();
    let selected: Vec<&AppInfo> = apps.iter().filter(|a| matches(a)).collect();
    for h in hosted {
        if selected.iter().any(|a| hosts(a, h))
            && !out
                .iter()
                .any(|t| t.pid == h.app && t.frame == Some(h.frame))
        {
            out.push(Target {
                pid: h.app,
                owner: h.host,
                frame: Some(h.frame),
            });
        }
    }
    out
}

/// Whether one of the frames hosts a live process of this installed packaged app.
pub fn is_hosted(app: &AppInfo, hosted: &[Hosted]) -> bool {
    hosted.iter().any(|h| hosts(app, h))
}

fn hosts(app: &AppInfo, h: &Hosted) -> bool {
    let launch = format!("shell:appsFolder\\{}", h.aumid);
    h.app != h.host
        && app.kind.as_deref() == Some("uwp")
        && app
            .launch_path
            .as_deref()
            .is_some_and(|p| p.eq_ignore_ascii_case(&launch))
}

/// Frames of the system ApplicationFrameHost and the packaged process each one hosts.
#[cfg(windows)]
pub fn scan() -> Vec<Hosted> {
    use platform_windows::{
        history::process_executable_path,
        win32::{apps::process_package_identity, list_windows, windows::resolve_uwp_app_pid},
    };
    // Only the system's own frame host may lend a window to an app identity, as in the
    // driver's hosted_app_pid: another process could give its window the frame class.
    let Some(trusted) = system_directory().map(|d| d.join("ApplicationFrameHost.exe")) else {
        return Vec::new();
    };
    let mut hosts = std::collections::HashMap::new();
    list_windows(None)
        .into_iter()
        .filter_map(|w| {
            let trusted_host = *hosts.entry(w.pid).or_insert_with(|| {
                process_executable_path(w.pid).is_some_and(|p| {
                    p.to_string_lossy()
                        .eq_ignore_ascii_case(&trusted.to_string_lossy())
                })
            });
            if !trusted_host {
                return None;
            }
            let app = resolve_uwp_app_pid(w.pid, w.hwnd)?;
            let aumid = process_package_identity(app).app_user_model_id?;
            Some(Hosted {
                host: w.pid,
                frame: w.hwnd,
                app,
                aumid,
            })
        })
        .collect()
}

#[cfg(not(windows))]
pub fn scan() -> Vec<Hosted> {
    Vec::new()
}

#[cfg(windows)]
fn system_directory() -> Option<std::path::PathBuf> {
    known_folder(&windows::Win32::UI::Shell::FOLDERID_System)
}

/// A known folder from the Shell, never from this process's environment.
#[cfg(windows)]
pub fn known_folder(id: &windows::core::GUID) -> Option<std::path::PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use windows::Win32::{
        System::Com::CoTaskMemFree,
        UI::Shell::{KF_FLAG_DEFAULT, SHGetKnownFolderPath},
    };
    // SAFETY: SHGetKnownFolderPath allocates a terminated UTF-16 path for this documented known
    // folder. Copy it while the allocation is valid, then release it with its matching allocator.
    unsafe {
        let p = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None).ok()?;
        let path = std::ffi::OsString::from_wide(p.as_wide());
        CoTaskMemFree(Some(p.as_ptr().cast()));
        Some(path.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CALC: &str = "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App";

    fn app(pid: u32, name: &str, running: bool, kind: &str, launch: Option<&str>) -> AppInfo {
        AppInfo {
            pid,
            name: name.into(),
            running,
            active: false,
            bundle_id: None,
            launch_path: launch.map(Into::into),
            kind: Some(kind.into()),
            last_used: None,
        }
    }

    fn calculator(a: &AppInfo) -> bool {
        a.name == "Calculator"
    }

    // Windows 11 Calculator: the frame (pid 23532) belongs to ApplicationFrameHost, the app
    // process (22432) owns only the CoreWindow child, so the driver listed the installed entry
    // as not running and every Computer call returned appNotRunning.
    #[test]
    fn a_frame_hosted_uwp_app_is_running_on_its_frame() {
        let launch = format!("shell:appsFolder\\{CALC}");
        let apps = [
            app(0, "Calculator", false, "uwp", Some(&launch)),
            app(23532, "ApplicationFrameHost.exe", true, "desktop", None),
        ];
        let hosted = [Hosted {
            host: 23532,
            frame: 264974,
            app: 22432,
            aumid: CALC.into(),
        }];
        assert_eq!(
            targets(&apps, calculator, &hosted),
            vec![Target {
                pid: 22432,
                owner: 23532,
                frame: Some(264974)
            }]
        );
    }

    #[test]
    fn a_frame_hosting_another_app_or_the_host_itself_is_not_a_target() {
        let launch = format!("shell:appsFolder\\{CALC}");
        let apps = [app(0, "Calculator", false, "uwp", Some(&launch))];
        let other = Hosted {
            host: 23532,
            frame: 1,
            app: 30000,
            aumid: "Microsoft.WindowsStore_8wekyb3d8bbwe!App".into(),
        };
        let itself = Hosted {
            host: 23532,
            frame: 2,
            app: 23532,
            aumid: CALC.into(),
        };
        assert!(targets(&apps, calculator, &[other, itself]).is_empty());
        // A desktop entry never borrows a frame, even with a matching launch path text.
        let desktop = [app(0, "Calculator", false, "desktop", Some(&launch))];
        let hosted = [Hosted {
            host: 23532,
            frame: 3,
            app: 22432,
            aumid: CALC.into(),
        }];
        assert!(targets(&desktop, calculator, &hosted).is_empty());
    }

    #[test]
    fn the_catalog_lists_a_hosted_app_as_running() {
        let launch = format!("shell:appsFolder\\{CALC}");
        let entry = app(0, "Calculator", false, "uwp", Some(&launch));
        let frame = Hosted {
            host: 23532,
            frame: 264974,
            app: 22432,
            aumid: CALC.into(),
        };
        assert!(is_hosted(&entry, std::slice::from_ref(&frame)));
        assert!(!is_hosted(&entry, &[]));
    }

    #[test]
    fn an_app_with_its_own_top_level_window_keeps_its_own_pid() {
        let apps = [app(
            4100,
            "Calculator",
            true,
            "desktop",
            Some("C:\\calc.exe"),
        )];
        assert_eq!(
            targets(&apps, calculator, &[]),
            vec![Target {
                pid: 4100,
                owner: 4100,
                frame: None
            }]
        );
    }

    /// Run on an interactive Windows 11 desktop with Calculator open and not minimized:
    /// `cargo test ... --bin piarc-computer-service -- --ignored live_calculator`.
    #[cfg(windows)]
    #[test]
    #[ignore = "needs an interactive Windows desktop with Calculator open"]
    fn live_calculator_frame_and_icon() {
        let frames = scan();
        let calc = frames
            .iter()
            .find(|h| h.aumid == CALC)
            .expect("Calculator frame hosted by ApplicationFrameHost");
        assert_ne!(calc.app, calc.host);
        let png = crate::icons::packaged_png(CALC).expect("Calculator icon");
        assert!(png.len() > 100);
        println!(
            "host={} frame={} app={} pngBase64={}",
            calc.host,
            calc.frame,
            calc.app,
            png.len()
        );
    }
}
