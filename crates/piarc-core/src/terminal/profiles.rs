//! Installed interactive shells for user terminals (ADR-0115). Only identifiers and
//! display names leave Core. The selected executable is resolved again at launch.
use std::path::{Path, PathBuf};

use piarc_protocol::{ErrorKind, ErrorObject, term_frame::CursorStyle};
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
pub(crate) struct Profile {
    pub id: &'static str,
    pub label: String,
    #[serde(skip)]
    pub program: PathBuf,
}

fn executable(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    let Ok(metadata) = path.metadata() else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    metadata.is_file()
}

fn add(list: &mut Vec<Profile>, id: &'static str, label: &str, program: PathBuf) {
    if executable(&program) && !list.iter().any(|p| p.id == id || p.program == program) {
        list.push(Profile {
            id,
            label: label.to_owned(),
            program,
        });
    }
}

/// The system shell is first. Known shells retain the same id when the login shell changes.
pub(crate) fn installed(settings: &Value) -> Vec<Profile> {
    let mut list = Vec::new();
    let mut login = PathBuf::from(piarc_term::default_shell());
    if cfg!(windows)
        && login == Path::new("cmd.exe")
        && let Some(root) = std::env::var_os("SystemRoot")
    {
        login = PathBuf::from(root).join("System32/cmd.exe");
    }
    let name = login
        .file_stem()
        .and_then(|n| n.to_str())
        .unwrap_or("shell");
    let (id, label) = match name.to_ascii_lowercase().as_str() {
        "zsh" => ("zsh", "zsh"),
        "bash" if cfg!(windows) => ("gitBash", "Git Bash"),
        "bash" => ("bash", "bash"),
        "fish" => ("fish", "fish"),
        "cmd" => ("cmd", "cmd"),
        "pwsh" => ("pwsh", "PowerShell 7"),
        "powershell" => ("powershell", "Windows PowerShell"),
        _ => ("login", name),
    };
    add(&mut list, id, label, login.clone());
    platform_shells(&mut list, settings);
    list
}

#[cfg(unix)]
fn platform_shells(list: &mut Vec<Profile>, _: &Value) {
    for (id, path) in [
        ("zsh", "/bin/zsh"),
        ("bash", "/bin/bash"),
        ("fish", "/opt/homebrew/bin/fish"),
        ("fish", "/usr/local/bin/fish"),
        ("fish", "/usr/bin/fish"),
    ] {
        add(list, id, id, PathBuf::from(path));
    }
}

#[cfg(windows)]
fn platform_shells(list: &mut Vec<Profile>, settings: &Value) {
    let env: Vec<_> = std::env::vars_os().collect();
    let explicit = settings
        .pointer("/shell/gitBashPath")
        .and_then(Value::as_str)
        .map(Path::new);
    let shells = piarc_exec::shells::detect(&piarc_exec::shells::Probe::system(&env), explicit);
    if let Some(bash) = shells.bash {
        add(list, "gitBash", "Git Bash", bash);
    }
    if let Some(ps) = shells.powershell {
        if ps
            .file_stem()
            .is_some_and(|s| s.eq_ignore_ascii_case("pwsh"))
        {
            add(list, "pwsh", "PowerShell 7", ps);
        } else {
            add(list, "powershell", "Windows PowerShell", ps);
        }
    }
    if let Some(root) = std::env::var_os("SystemRoot") {
        let system = PathBuf::from(root).join("System32");
        add(list, "cmd", "cmd", system.join("cmd.exe"));
        add(
            list,
            "powershell",
            "Windows PowerShell",
            system.join("WindowsPowerShell/v1.0/powershell.exe"),
        );
        // A Windows install may have wsl.exe without any registered guest.
        let has_distro = windows_registry::CURRENT_USER
            .open(r"Software\Microsoft\Windows\CurrentVersion\Lxss")
            .ok()
            .and_then(|key| {
                key.get_string("DefaultDistribution")
                    .ok()
                    .and_then(|id| key.open(id).ok())
            })
            .and_then(|distro| distro.get_string("DistributionName").ok())
            .is_some_and(|s| !s.is_empty());
        if has_distro {
            add(list, "wsl", "WSL", system.join("wsl.exe"));
        }
    }
}

pub(crate) fn resolve(
    dir: &Path,
    managed: &Value,
    selected: Option<&str>,
) -> Result<(Profile, Option<CursorStyle>), ErrorObject> {
    let settings = crate::client_settings::read(dir).map_err(|error| error.to_error_object())?;
    let get = |key: &str| {
        managed
            .pointer(key)
            .or_else(|| settings.pointer(key))
            .and_then(Value::as_str)
    };
    let preferred = selected.or_else(|| get("/terminal/defaultProfile"));
    let mut profiles = installed(&settings);
    let index = profiles.iter().position(|p| Some(p.id) == preferred);
    if profiles.is_empty() || (selected.is_some() && index.is_none()) {
        return Err(ErrorObject::new(
            ErrorKind::InvalidParams,
            "Terminal profile unavailable",
            false,
        ));
    }
    let style = match get("/terminal/cursorStyle") {
        Some("bar") => Some(CursorStyle::Bar),
        Some("underline") => Some(CursorStyle::Underline),
        Some("block") => Some(CursorStyle::Block),
        _ => None,
    };
    Ok((profiles.swap_remove(index.unwrap_or(0)), style))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stale_default_falls_back_but_an_unavailable_manual_choice_fails() {
        let dir =
            std::env::temp_dir().join(format!("piarc-terminal-profiles-{}", std::process::id()));
        let policy = serde_json::json!({"terminal":{"defaultProfile":"uninstalled","cursorStyle":"underline"}});
        let profiles = installed(&Value::Null);
        let (profile, cursor) = resolve(&dir, &policy, None).unwrap();
        assert_eq!(profile.id, profiles[0].id);
        assert_eq!(cursor, Some(CursorStyle::Underline));
        assert!(resolve(&dir, &policy, Some("../arbitrary")).is_err());
        for profile in profiles {
            let (chosen, _) = resolve(&dir, &policy, Some(profile.id)).unwrap();
            assert_eq!(chosen.program, profile.program);
        }
    }
}
