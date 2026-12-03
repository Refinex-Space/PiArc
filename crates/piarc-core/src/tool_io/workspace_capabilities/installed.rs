//! Fixed OS installation locations, independent of stale command PATHs and project configuration.
use std::path::{Path, PathBuf};

pub(super) fn git_paths(override_paths: Option<&[PathBuf]>) -> Vec<PathBuf> {
    if let Some(paths) = override_paths {
        return paths.to_vec();
    }
    #[cfg(windows)]
    return program_files().map(|d| d.join("Git/cmd/git.exe")).collect();
    #[cfg(not(windows))]
    vec![PathBuf::from("/usr/bin/git")]
}

#[cfg(windows)]
pub(super) fn program_files() -> impl Iterator<Item = PathBuf> {
    // A process environment value does not establish a machine installation root.
    let key = windows_registry::LOCAL_MACHINE
        .open(r"SOFTWARE\Microsoft\Windows\CurrentVersion")
        .ok();
    [
        "ProgramFilesDir",
        "ProgramW6432Dir",
        "ProgramFilesDir (x86)",
    ]
    .into_iter()
    .filter_map(move |name| key.as_ref()?.get_string(name).ok())
    .map(PathBuf::from)
    .filter(|dir| dir.is_absolute())
    .filter_map(|dir| piarc_git::canonical(&dir).ok())
}

fn jdk_roots() -> Vec<PathBuf> {
    #[cfg(windows)]
    return program_files()
        .flat_map(|dir| {
            ["Java", "Eclipse Adoptium", "Zulu", "Microsoft"].map(|vendor| dir.join(vendor))
        })
        .collect();
    #[cfg(target_os = "macos")]
    return vec![PathBuf::from("/Library/Java/JavaVirtualMachines")];
    #[cfg(not(any(windows, target_os = "macos")))]
    vec![PathBuf::from("/usr/lib/jvm")]
}

pub(super) fn jdk_programs() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    for root in jdk_roots() {
        let Ok(entries) = std::fs::read_dir(root) else {
            continue;
        };
        for entry in entries.take(64).flatten() {
            let home = if cfg!(target_os = "macos") {
                entry.path().join("Contents/Home")
            } else {
                entry.path()
            };
            paths.push(home.join(if cfg!(windows) {
                "bin/java.exe"
            } else {
                "bin/java"
            }));
        }
    }
    paths.sort();
    paths
}

pub(super) fn system_jdk(program: &Path) -> bool {
    if !jdk_roots().into_iter().any(|dir| program.starts_with(dir)) {
        return false;
    }
    #[cfg(unix)]
    return super::trusted_git(program);
    #[cfg(windows)]
    true
}
