//! Live process identity used in addition to the exact native window handle.
use std::path::PathBuf;
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Instance {
    pub pid: u32,
    pub birth: u64,
    pub executable: PathBuf,
}

#[cfg(target_os = "macos")]
pub fn resolve(pid: u32) -> Option<Instance> {
    use std::{ffi::CStr, mem::MaybeUninit, os::unix::ffi::OsStrExt};
    let native = i32::try_from(pid).ok().filter(|n| *n > 0)?;
    let mut info = MaybeUninit::<libc::proc_bsdinfo>::uninit();
    let n = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
    let mut image = [0i8; 4096];
    // Both libproc calls fill fixed local buffers. Recheck the start time after resolving the image.
    let stamp = |info: &mut MaybeUninit<libc::proc_bsdinfo>| unsafe {
        if libc::proc_pidinfo(
            native,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            n,
        ) != n
        {
            return None;
        }
        let status = info.assume_init_ref();
        (status.pbi_pid == pid && status.pbi_uid == libc::geteuid())
            .then_some(status.pbi_start_tvsec * 1_000_000 + status.pbi_start_tvusec)
    };
    let birth = stamp(&mut info)?;
    let length =
        unsafe { libc::proc_pidpath(native, image.as_mut_ptr().cast(), image.len() as u32) };
    if length <= 0 || birth != stamp(&mut info)? {
        return None;
    }
    let bytes = unsafe { CStr::from_ptr(image.as_ptr()) }.to_bytes();
    Some(Instance {
        pid,
        birth,
        executable: std::ffi::OsStr::from_bytes(bytes).into(),
    })
}

#[cfg(target_os = "windows")]
pub fn resolve(pid: u32) -> Option<Instance> {
    use std::os::windows::ffi::OsStringExt;
    use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE};
    use windows::Win32::Security::{
        GetTokenInformation, TOKEN_QUERY, TokenElevation, TokenUIAccess,
    };
    use windows::Win32::System::Threading::{
        GetCurrentProcessId, GetProcessTimes, OpenProcess, OpenProcessToken, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
    };
    use windows::core::PWSTR;
    #[link(name = "kernel32")]
    extern "system" {
        fn ProcessIdToSessionId(pid: u32, session: *mut u32) -> i32;
    }
    struct Owned(HANDLE);
    impl Drop for Owned {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
    // Opening this handle fixes the process object while its image, token and creation time are checked.
    unsafe {
        let (mut ours, mut theirs) = (0, 0);
        if ProcessIdToSessionId(GetCurrentProcessId(), &mut ours) == 0
            || ProcessIdToSessionId(pid, &mut theirs) == 0
            || ours != theirs
            || ours == 0
        {
            return None;
        }
        let process = Owned(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?);
        let mut token = HANDLE::default();
        OpenProcessToken(process.0, TOKEN_QUERY, &mut token).ok()?;
        let token = Owned(token);
        for class in [TokenElevation, TokenUIAccess] {
            let (mut value, mut len) = (0u32, 0u32);
            GetTokenInformation(
                token.0,
                class,
                Some((&mut value as *mut u32).cast()),
                4,
                &mut len,
            )
            .ok()?;
            if len != 4 || value != 0 {
                return None;
            }
        }
        let mut born = FILETIME::default();
        GetProcessTimes(
            process.0,
            &mut born,
            &mut FILETIME::default(),
            &mut FILETIME::default(),
            &mut FILETIME::default(),
        )
        .ok()?;
        let mut text = vec![0u16; 32768];
        let mut len = text.len() as u32;
        QueryFullProcessImageNameW(
            process.0,
            PROCESS_NAME_WIN32,
            PWSTR(text.as_mut_ptr()),
            &mut len,
        )
        .ok()?;
        Some(Instance {
            pid,
            birth: u64::from(born.dwHighDateTime) << 32 | u64::from(born.dwLowDateTime),
            executable: std::ffi::OsString::from_wide(&text[..len as usize]).into(),
        })
    }
}

#[cfg(windows)]
fn program_files() -> Option<std::ffi::OsString> {
    use std::os::windows::ffi::OsStringExt;
    use windows::Win32::{
        System::Com::CoTaskMemFree,
        UI::Shell::{FOLDERID_ProgramFiles, KF_FLAG_DEFAULT, SHGetKnownFolderPath},
    };
    // SAFETY: SHGetKnownFolderPath allocates a terminated UTF-16 path for this documented known folder.
    // Copy it while the allocation is valid, then release it with its matching allocator.
    unsafe {
        let p = SHGetKnownFolderPath(&FOLDERID_ProgramFiles, KF_FLAG_DEFAULT, None).ok()?;
        let path = std::ffi::OsString::from_wide(p.as_wide());
        CoTaskMemFree(Some(p.as_ptr().cast()));
        Some(path)
    }
}

impl Instance {
    pub fn guarded(&self) -> bool {
        let name = self
            .executable
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or("")
            .to_lowercase();
        let path = self.executable.to_string_lossy().to_lowercase();
        [
            "piarc",
            "terminal",
            "iterm",
            "powershell",
            "windowsterminal",
            "cmd.exe",
            "conhost",
            "finder",
            "explorer.exe",
            "securityagent",
            "loginwindow",
            "system settings",
            "systemsettings",
            "credential",
            "password",
            "keychain",
            "regedit",
            "taskmgr",
            "mmc.exe",
            "osascript",
            "script editor",
            "console.app",
        ]
        .iter()
        .any(|v| name.contains(v) || path.contains(&format!("/{v}.app/")))
    }
    pub fn profile(&self) -> &'static str {
        #[cfg(target_os = "macos")]
        {
            let p = self.executable.to_str().unwrap_or("");
            if p == "/System/Applications/Calculator.app/Contents/MacOS/Calculator" {
                return "calculator";
            }
            if p == "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit" {
                return "textEditor";
            }
            if p == "/System/Applications/Preview.app/Contents/MacOS/Preview" {
                return "viewer";
            }
        }
        #[cfg(windows)]
        {
            // Only OS-installed packaged applications qualify for mutation profiles. An exe
            // with a matching filename in a user-writable directory does not identify a product.
            let p = self.executable.to_string_lossy().to_lowercase();
            if let Some(base) = program_files() {
                let root = std::path::PathBuf::from(base)
                    .join("WindowsApps")
                    .to_string_lossy()
                    .to_lowercase();
                if let Some(relative) = p.strip_prefix(&(root + "\\")) {
                    let package = relative.split('\\').next().unwrap_or("");
                    if package.ends_with("__8wekyb3d8bbwe") {
                        if package.starts_with("microsoft.windowscalculator_")
                            && p.ends_with("\\calculatorapp.exe")
                        {
                            return "calculator";
                        }
                        if package.starts_with("microsoft.windowsnotepad_")
                            && p.ends_with("\\notepad.exe")
                        {
                            return "textEditor";
                        }
                    }
                }
            }
        }
        "observeOnly"
    }
}

#[cfg(target_os = "macos")]
pub fn display(bounds: &cua_driver_contract::WindowBounds) -> Option<(String, f64)> {
    #[repr(C)]
    struct Rect {
        x: f64,
        y: f64,
        w: f64,
        h: f64,
    }
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGGetDisplaysWithRect(
            rect: Rect,
            limit: u32,
            displays: *mut u32,
            count: *mut u32,
        ) -> i32;
        fn CGDisplayCopyDisplayMode(id: u32) -> *const std::ffi::c_void;
        fn CGDisplayModeGetWidth(mode: *const std::ffi::c_void) -> usize;
        fn CGDisplayModeGetPixelWidth(mode: *const std::ffi::c_void) -> usize;
        fn CGDisplayModeRelease(mode: *const std::ffi::c_void);
    }
    let mut ids = [0u32; 2];
    let mut count = 0;
    // SAFETY: the two output buffers match their declared capacity and the copied mode is
    // released after querying it. A multi-display window has no single pixel transform.
    unsafe {
        if CGGetDisplaysWithRect(
            Rect {
                x: bounds.x,
                y: bounds.y,
                w: bounds.width,
                h: bounds.height,
            },
            2,
            ids.as_mut_ptr(),
            &mut count,
        ) != 0
            || count != 1
        {
            return None;
        }
        let mode = CGDisplayCopyDisplayMode(ids[0]);
        if mode.is_null() {
            return None;
        }
        let scale = CGDisplayModeGetPixelWidth(mode) as f64 / CGDisplayModeGetWidth(mode) as f64;
        CGDisplayModeRelease(mode);
        (scale.is_finite() && scale > 0.).then(|| (ids[0].to_string(), scale))
    }
}

#[cfg(windows)]
pub fn display(wid: u64) -> Option<(String, f64)> {
    #[link(name = "user32")]
    extern "system" {
        fn MonitorFromWindow(hwnd: isize, flags: u32) -> isize;
        fn GetDpiForWindow(hwnd: isize) -> u32;
    }
    let hwnd = isize::try_from(wid).ok()?;
    // SAFETY: these APIs accept a borrowed HWND; a destroyed window produces zero.
    unsafe {
        let monitor = MonitorFromWindow(hwnd, 0);
        let dpi = GetDpiForWindow(hwnd);
        (monitor != 0 && dpi != 0).then(|| (format!("{monitor:x}"), f64::from(dpi) / 96.))
    }
}

pub fn principal(instance: &Instance) -> serde_json::Value {
    #[cfg(windows)]
    {
        crate::windows_identity::identify(instance)
    }
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CStr;
        extern "C" {
            fn piarc_computer_signing_id(pid: i32, out: *mut i8, size: usize) -> i32;
        }
        let mut buffer = [0i8; 1024];
        // SAFETY: the function writes a NUL-terminated identifier within the supplied allocation.
        let id = unsafe {
            (piarc_computer_signing_id(instance.pid as i32, buffer.as_mut_ptr(), buffer.len()) == 1)
                .then(|| {
                    CStr::from_ptr(buffer.as_ptr())
                        .to_string_lossy()
                        .into_owned()
                })
        };
        serde_json::json!({"platform":"macos","bundleId":id})
    }
}
