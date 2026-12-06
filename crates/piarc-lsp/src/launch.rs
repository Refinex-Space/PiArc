//! Turning a configured command into a program that can be started without a shell.
//!
//! - Program names are looked up on the command environment's `PATH` (with `PATHEXT` on
//!   Windows). Relative entries and entries inside the excluded directories (the workspace)
//!   are skipped: a repository must not be able to put its own `rust-analyzer` first.
//! - npm installs servers on Windows as `.cmd` wrappers. Core does not run batch files; the
//!   wrapper's script is read out of it and run with Node instead (the same rule Core follows
//!   for npm itself).
//! - jdtls ships a Python launcher. When the command points into a jdtls distribution, Core
//!   starts its OSGi launcher jar with a Java 21+ runtime directly, which needs no Python.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

/// How to start a resolved program.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Launch {
    /// Run the file.
    Direct(PathBuf),
    /// Run a JavaScript entry point with Node.
    Node(PathBuf),
    /// A jdtls distribution, started with Java.
    Jdtls(PathBuf),
}

/// Finds `name` on `path_var`. An absolute or relative path with separators is returned as is
/// when it exists.
#[must_use]
pub fn find_program(
    name: &str,
    path_var: Option<&OsStr>,
    pathext: Option<&OsStr>,
    exclude: &[&Path],
) -> Option<PathBuf> {
    let candidate = Path::new(name);
    if candidate.components().count() > 1 || candidate.is_absolute() {
        return with_extensions(candidate, pathext)
            .into_iter()
            .find(|p| p.is_file());
    }
    let path_var = path_var?;
    for dir in std::env::split_paths(path_var) {
        if !dir.is_absolute() || exclude.iter().any(|e| dir.starts_with(e)) {
            continue;
        }
        if let Some(found) = with_extensions(&dir.join(name), pathext)
            .into_iter()
            .find(|p| p.is_file())
        {
            return Some(found);
        }
    }
    None
}

fn with_extensions(base: &Path, pathext: Option<&OsStr>) -> Vec<PathBuf> {
    if !cfg!(windows) {
        return vec![base.to_path_buf()];
    }
    if base.extension().is_some() && base.is_file() {
        return vec![base.to_path_buf()];
    }
    let exts = pathext
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD".to_owned());
    let mut out: Vec<PathBuf> = exts
        .split(';')
        .filter(|e| !e.is_empty())
        // Prefer executables and npm's wrappers; PowerShell wrappers are never run.
        .filter(|e| !e.eq_ignore_ascii_case(".ps1"))
        .map(|e| {
            let mut name = base.as_os_str().to_owned();
            name.push(e.to_ascii_lowercase());
            PathBuf::from(name)
        })
        .collect();
    // An extension-less file on Windows is a Unix shell script: never runnable directly.
    out.retain(|p| p.extension().is_some());
    out
}

/// How to start `program`: a Node script for npm's Windows wrappers, Java for jdtls'
/// launchers, the file itself otherwise.
#[must_use]
pub fn launch_of(program: &Path) -> Launch {
    if let Some(home) = jdtls_home(program) {
        return Launch::Jdtls(home);
    }
    let ext = program
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "cmd" | "bat" => match npm_shim_script(program) {
            Some(script) => Launch::Node(script),
            None => Launch::Direct(program.to_path_buf()),
        },
        "js" | "mjs" | "cjs" => Launch::Node(program.to_path_buf()),
        _ => Launch::Direct(program.to_path_buf()),
    }
}

/// Whether `launch` can be started by Core (batch files that are not npm wrappers cannot).
#[must_use]
pub fn runnable(launch: &Launch) -> bool {
    match launch {
        Launch::Direct(p) => !p.extension().is_some_and(|e| {
            e.eq_ignore_ascii_case("cmd")
                || e.eq_ignore_ascii_case("bat")
                || e.eq_ignore_ascii_case("ps1")
        }),
        Launch::Node(_) | Launch::Jdtls(_) => true,
    }
}

/// The script an npm `.cmd` wrapper runs (`"%dp0%\node_modules\pkg\bin\x.js"`).
#[must_use]
pub fn npm_shim_script(shim: &Path) -> Option<PathBuf> {
    let text = std::fs::read_to_string(shim).ok()?;
    let dir = shim.parent()?;
    for piece in text.split('"') {
        let lower = piece.to_ascii_lowercase();
        let Some(rest) = lower.strip_prefix("%dp0%") else {
            continue;
        };
        // The wrapper names Node beside it (`node.exe` after `%dp0%`) and then the package's
        // entry, which may have no extension (`typescript/bin/tsc`).
        let rest = rest.trim_start_matches(['\\', '/']);
        if rest.is_empty() || rest == "node.exe" || rest == "node" {
            continue;
        }
        let relative = piece[5..].trim_start_matches(['\\', '/']);
        let mut path = dir.to_path_buf();
        for part in relative.split(['\\', '/']) {
            match part {
                "" | "." => {}
                ".." => {
                    path.pop();
                }
                part => path.push(part),
            }
        }
        if path.is_file() {
            return Some(path);
        }
    }
    None
}

/// The TypeScript library installed next to an npm-installed server script (a global install
/// puts `typescript` beside `typescript-language-server`): the directory holding
/// `tsserver.js`, for the server's `tsserver.fallbackPath` when the workspace has none.
#[must_use]
pub fn typescript_beside(script: &Path) -> Option<PathBuf> {
    script
        .ancestors()
        .filter(|dir| dir.file_name().is_some_and(|n| n == "node_modules"))
        .map(|modules| modules.join("typescript").join("lib"))
        .find(|lib| lib.join("tsserver.js").is_file())
}

/// The npm package directory a server script belongs to (the nearest `package.json` above it).
#[must_use]
pub fn package_dir(script: &Path) -> Option<PathBuf> {
    script
        .ancestors()
        .skip(1)
        .find(|dir| dir.join("package.json").is_file())
        .map(Path::to_path_buf)
}

/// The jdtls distribution a launcher (`<home>/bin/jdtls`, `.bat`, `.py`) belongs to.
#[must_use]
pub fn jdtls_home(program: &Path) -> Option<PathBuf> {
    let stem = program.file_stem()?.to_string_lossy().to_ascii_lowercase();
    if stem != "jdtls" {
        return None;
    }
    let home = program.parent()?.parent()?;
    equinox_launcher(home).map(|_| home.to_path_buf())
}

/// The OSGi launcher jar of a jdtls distribution.
#[must_use]
pub fn equinox_launcher(home: &Path) -> Option<PathBuf> {
    let mut jars: Vec<PathBuf> = std::fs::read_dir(home.join("plugins"))
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name().is_some_and(|n| {
                let n = n.to_string_lossy();
                n.starts_with("org.eclipse.equinox.launcher_") && n.ends_with(".jar")
            })
        })
        .collect();
    jars.sort();
    jars.pop()
}

/// The configuration directory of a jdtls distribution for this platform.
#[must_use]
pub fn jdtls_config(home: &Path) -> PathBuf {
    let name = if cfg!(windows) {
        "config_win"
    } else if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            "config_mac_arm"
        } else {
            "config_mac"
        }
    } else if cfg!(target_arch = "aarch64") {
        "config_linux_arm"
    } else {
        "config_linux"
    };
    home.join(name)
}

/// The Java arguments that start jdtls with its workspace data in `data`.
#[must_use]
pub fn jdtls_args(home: &Path, data: &Path) -> Option<Vec<OsString>> {
    let launcher = equinox_launcher(home)?;
    let mut args: Vec<OsString> = [
        "-Declipse.application=org.eclipse.jdt.ls.core.id1",
        "-Dosgi.bundles.defaultStartLevel=4",
        "-Declipse.product=org.eclipse.jdt.ls.core.product",
        "-Dosgi.checkConfiguration=true",
        "-Dosgi.configuration.cascaded=true",
        "-Dosgi.sharedConfiguration.area.readOnly=true",
        "-Dlog.level=ERROR",
        "-Xms256m",
        "--add-modules=ALL-SYSTEM",
        "--add-opens",
        "java.base/java.util=ALL-UNNAMED",
        "--add-opens",
        "java.base/java.lang=ALL-UNNAMED",
    ]
    .iter()
    .map(OsString::from)
    .collect();
    let mut shared = OsString::from("-Dosgi.sharedConfiguration.area=");
    shared.push(jdtls_config(home));
    args.insert(5, shared);
    args.push("-jar".into());
    args.push(launcher.into_os_string());
    args.push("-configuration".into());
    args.push(data.join("config").into_os_string());
    args.push("-data".into());
    args.push(data.join("workspace").into_os_string());
    Some(args)
}

/// The major version a JDK declares in its `release` file (`JAVA_VERSION="21.0.2"` → 21;
/// `"1.8.0_402"` → 8).
#[must_use]
pub fn java_release(home: &Path) -> Option<u32> {
    let text = std::fs::read_to_string(home.join("release")).ok()?;
    let line = text.lines().find(|l| l.starts_with("JAVA_VERSION="))?;
    let version = line.trim_start_matches("JAVA_VERSION=").trim_matches('"');
    let mut parts = version.split(['.', '_', '-', '+']);
    let first: u32 = parts.next()?.parse().ok()?;
    if first == 1 {
        parts.next()?.parse().ok()
    } else {
        Some(first)
    }
}

/// The `java` program of a JDK home.
#[must_use]
pub fn java_program(home: &Path) -> PathBuf {
    home.join("bin")
        .join(if cfg!(windows) { "java.exe" } else { "java" })
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("piarc-lsp-launch-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::create_dir_all(&dir);
        dir
    }

    #[test]
    fn npm_wrappers_resolve_to_their_script() {
        let dir = temp("shim");
        let script = dir.join("node_modules/typescript-language-server/lib/cli.mjs");
        let _ = fs::create_dir_all(script.parent().unwrap_or(&dir));
        let _ = fs::write(&script, "");
        let shim = dir.join("typescript-language-server.cmd");
        let _ = fs::write(
            &shim,
            "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST \"%dp0%\\node.exe\" (\r\n  SET \"_prog=%dp0%\\node.exe\"\r\n) ELSE (\r\n  SET \"_prog=node\"\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\typescript-language-server\\lib\\cli.mjs\" %*\r\n",
        );
        assert_eq!(launch_of(&shim), Launch::Node(script.clone()));
        // An entry without an extension (TypeScript's `bin/tsc`).
        let tsc = dir.join("node_modules/typescript/bin/tsc");
        let _ = fs::create_dir_all(tsc.parent().unwrap_or(&dir));
        let _ = fs::write(&tsc, "#!/usr/bin/env node\n");
        let tsc_shim = dir.join("tsc.cmd");
        let _ = fs::write(
            &tsc_shim,
            "IF EXIST \"%dp0%\\node.exe\" (\r\n  SET \"_prog=%dp0%\\node.exe\"\r\n)\r\n\"%_prog%\"  \"%dp0%\\node_modules\\typescript\\bin\\tsc\" %*\r\n",
        );
        assert_eq!(launch_of(&tsc_shim), Launch::Node(tsc));
        let local = dir.join("node_modules/.bin");
        let _ = fs::create_dir_all(&local);
        let local_shim = local.join("tls.cmd");
        let _ = fs::write(
            &local_shim,
            "\"%_prog%\"  \"%dp0%\\..\\typescript-language-server\\lib\\cli.mjs\" %*\r\n",
        );
        assert_eq!(launch_of(&local_shim), Launch::Node(script.clone()));
        let tsserver = dir.join("node_modules/typescript/lib/tsserver.js");
        let _ = fs::create_dir_all(tsserver.parent().unwrap_or(&dir));
        let _ = fs::write(&tsserver, "");
        assert_eq!(
            typescript_beside(&script),
            tsserver.parent().map(Path::to_path_buf)
        );
        let _ = fs::write(
            dir.join("node_modules/typescript-language-server/package.json"),
            "{}",
        );
        assert_eq!(
            package_dir(&script),
            Some(dir.join("node_modules/typescript-language-server"))
        );
        let other = dir.join("tool.bat");
        let _ = fs::write(&other, "@echo off\r\npython x.py\r\n");
        assert!(!runnable(&launch_of(&other)));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn jdtls_launchers_and_java_releases_are_recognised() {
        let dir = temp("jdtls");
        let _ = fs::create_dir_all(dir.join("bin"));
        let _ = fs::create_dir_all(dir.join("plugins"));
        let _ = fs::write(dir.join("bin/jdtls.bat"), "");
        let _ = fs::write(
            dir.join("plugins/org.eclipse.equinox.launcher_1.7.0.jar"),
            "",
        );
        assert_eq!(
            launch_of(&dir.join("bin/jdtls.bat")),
            Launch::Jdtls(dir.clone())
        );
        let args = jdtls_args(&dir, Path::new("data")).unwrap_or_default();
        assert!(args.iter().any(|a| a == "-jar"));
        let _ = fs::write(
            dir.join("release"),
            "IMPLEMENTOR=\"Azul\"\nJAVA_VERSION=\"21.0.4\"\n",
        );
        assert_eq!(java_release(&dir), Some(21));
        let _ = fs::write(dir.join("release"), "JAVA_VERSION=\"1.8.0_402\"\n");
        assert_eq!(java_release(&dir), Some(8));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn path_lookups_skip_relative_and_excluded_entries() {
        let dir = temp("path");
        let inside = dir.join("repo/bin");
        let outside = dir.join("tools");
        let _ = fs::create_dir_all(&inside);
        let _ = fs::create_dir_all(&outside);
        let name = if cfg!(windows) { "srv.exe" } else { "srv" };
        let _ = fs::write(inside.join(name), "");
        let _ = fs::write(outside.join(name), "");
        let path = std::env::join_paths([PathBuf::from("rel"), inside.clone(), outside.clone()])
            .unwrap_or_default();
        let found = find_program("srv", Some(&path), None, &[&dir.join("repo")]);
        assert_eq!(found, Some(outside.join(name)));
        let _ = fs::remove_dir_all(&dir);
    }
}
