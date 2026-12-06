//! Project roots: the directory a server instance is started for.
//!
//! A root never lies above the boundary (the session's file root): a server started for a
//! workspace sees only that workspace, and two worktrees of one repository get separate
//! instances. Inside the boundary each language picks the root its tools expect, so a
//! repository with several independent projects (two Cargo workspaces, a Go module and a Java
//! build) gets one instance per project, and a multi-module build (a Cargo or Gradle workspace,
//! a Maven reactor, a `go.work`) gets a single instance at the top.

use std::path::{Path, PathBuf};

use crate::catalog::{RootStrategy, ServerSpec};

/// The root for `file` (a file or directory inside `boundary`). Falls back to `boundary` when
/// no marker is found.
#[must_use]
pub fn project_root(spec: &ServerSpec, file: &Path, boundary: &Path) -> PathBuf {
    let start = if file.is_dir() {
        file.to_path_buf()
    } else {
        file.parent()
            .map_or_else(|| boundary.to_path_buf(), Path::to_path_buf)
    };
    let markers: Vec<&str> = spec.root_markers.iter().map(String::as_str).collect();
    let found = match spec.root {
        RootStrategy::Outermost => ancestors(&start, boundary)
            .filter(|dir| has_any(dir, &markers))
            .last(),
        RootStrategy::Nearest => ancestors(&start, boundary).find(|dir| has_any(dir, &markers)),
        RootStrategy::Cargo => cargo_root(&start, boundary),
        RootStrategy::GoWork => ancestors(&start, boundary)
            .filter(|dir| dir.join("go.work").is_file())
            .last()
            .or_else(|| ancestors(&start, boundary).find(|dir| dir.join("go.mod").is_file())),
    };
    found.unwrap_or_else(|| boundary.to_path_buf())
}

/// Whether the workspace root (or its first level of directories) has a marker of `spec`: used
/// to tell which languages a workspace contains without walking it.
#[must_use]
pub fn workspace_has(spec: &ServerSpec, root: &Path) -> bool {
    let markers: Vec<&str> = spec.root_markers.iter().map(String::as_str).collect();
    if has_any(root, &markers) {
        return true;
    }
    let Ok(entries) = std::fs::read_dir(root) else {
        return false;
    };
    entries
        .flatten()
        .take(200)
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter(|e| !is_skipped(&e.file_name().to_string_lossy()))
        .any(|e| has_any(&e.path(), &markers))
}

/// Directory names never searched for markers (dependencies, build output, VCS data).
#[must_use]
pub fn is_skipped(name: &str) -> bool {
    matches!(
        name,
        "node_modules" | "target" | "build" | "dist" | "out" | "vendor" | "__pycache__"
    ) || name.starts_with('.')
}

/// `start` and its ancestors up to and including `boundary`; nothing when `start` is outside.
fn ancestors<'a>(start: &'a Path, boundary: &'a Path) -> impl Iterator<Item = PathBuf> + 'a {
    let inside = start.starts_with(boundary);
    start
        .ancestors()
        .take_while(move |dir| inside && dir.starts_with(boundary))
        .map(Path::to_path_buf)
}

fn has_any(dir: &Path, markers: &[&str]) -> bool {
    markers.iter().any(|m| dir.join(m).exists())
}

fn cargo_root(start: &Path, boundary: &Path) -> Option<PathBuf> {
    if let Some(dir) = ancestors(start, boundary).find(|d| d.join("rust-project.json").is_file()) {
        return Some(dir);
    }
    let nearest = ancestors(start, boundary).find(|d| d.join("Cargo.toml").is_file())?;
    // Cargo's own rule: the first manifest declaring `[workspace]` from the package upwards.
    let workspace = ancestors(&nearest, boundary).find(|d| {
        std::fs::read_to_string(d.join("Cargo.toml"))
            .is_ok_and(|text| text.lines().any(|l| l.trim() == "[workspace]"))
    });
    Some(workspace.unwrap_or(nearest))
}

/// Whether the project at `root` uses Vue: its `package.json` depends on `vue` or `nuxt`.
#[must_use]
pub fn uses_vue(root: &Path) -> bool {
    let Ok(text) = std::fs::read_to_string(root.join("package.json")) else {
        return false;
    };
    let Ok(manifest) = serde_json::from_str::<serde_json::Value>(&text) else {
        return false;
    };
    ["dependencies", "devDependencies", "peerDependencies"]
        .iter()
        .filter_map(|key| manifest.get(key).and_then(serde_json::Value::as_object))
        .any(|deps| deps.contains_key("vue") || deps.contains_key("nuxt"))
}

/// The Python interpreter of a project's virtual environment (`.venv`, `venv`, `env`), when it
/// has one.
#[must_use]
pub fn python_environment(root: &Path) -> Option<PathBuf> {
    for name in [".venv", "venv", "env"] {
        let dir = root.join(name);
        if !dir.join("pyvenv.cfg").is_file() {
            continue;
        }
        for candidate in [
            dir.join("Scripts").join("python.exe"),
            dir.join("bin").join("python"),
        ] {
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::catalog::builtins;

    struct Tree(PathBuf);

    impl Tree {
        fn new(name: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("piarc-lsp-roots-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            let _ = fs::create_dir_all(&dir);
            Self(dir)
        }

        fn file(&self, rel: &str, text: &str) -> PathBuf {
            let path = self.0.join(rel);
            if let Some(parent) = path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let _ = fs::write(&path, text);
            path
        }
    }

    impl Drop for Tree {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn spec(id: &str) -> ServerSpec {
        builtins()
            .into_iter()
            .find(|s| s.id == id)
            .unwrap_or_else(|| builtins().remove(0))
    }

    #[test]
    fn cargo_workspaces_and_independent_crates_get_their_own_roots() {
        let t = Tree::new("cargo");
        t.file("Cargo.toml", "[workspace]\nmembers = [\"crates/*\"]\n");
        let member = t.file("crates/a/src/lib.rs", "");
        t.file("crates/a/Cargo.toml", "[package]\nname = \"a\"\n");
        let tool = t.file("tools/x/src/main.rs", "");
        t.file(
            "tools/x/Cargo.toml",
            "[package]\nname = \"x\"\n[workspace]\n",
        );
        let rust = spec("rust-analyzer");
        assert_eq!(project_root(&rust, &member, &t.0), t.0);
        assert_eq!(project_root(&rust, &tool, &t.0), t.0.join("tools/x"));
    }

    #[test]
    fn roots_never_rise_above_the_boundary() {
        let t = Tree::new("boundary");
        t.file("package.json", "{}");
        let file = t.file("apps/web/src/a.ts", "");
        t.file("apps/web/package.json", "{}");
        let ts = spec("typescript");
        assert_eq!(project_root(&ts, &file, &t.0), t.0);
        let inner = t.0.join("apps/web");
        assert_eq!(project_root(&ts, &file, &inner), inner);
        let outside = std::env::temp_dir().join("elsewhere.ts");
        assert_eq!(project_root(&ts, &outside, &inner), inner);
    }

    #[test]
    fn go_work_wins_over_modules_and_clangd_takes_the_nearest_database() {
        let t = Tree::new("go");
        t.file("go.work", "go 1.22\n");
        let file = t.file("svc/a/main.go", "");
        t.file("svc/a/go.mod", "module a\n");
        assert_eq!(project_root(&spec("gopls"), &file, &t.0), t.0);
        t.file("native/compile_commands.json", "[]");
        let c = t.file("native/src/x.cpp", "");
        assert_eq!(project_root(&spec("clangd"), &c, &t.0), t.0.join("native"));
    }

    #[test]
    fn vue_projects_are_told_by_their_dependencies() {
        let t = Tree::new("vue");
        assert!(!uses_vue(&t.0));
        t.file("package.json", r#"{ "dependencies": { "react": "19" } }"#);
        assert!(!uses_vue(&t.0));
        t.file(
            "package.json",
            r#"{ "devDependencies": { "vue": "^3.5.0" } }"#,
        );
        assert!(uses_vue(&t.0));
    }

    #[test]
    fn languages_are_detected_at_the_top_or_one_level_down() {
        let t = Tree::new("detect");
        t.file("backend/pom.xml", "<project/>");
        t.file("node_modules/x/package.json", "{}");
        assert!(workspace_has(&spec("jdtls"), &t.0));
        assert!(!workspace_has(&spec("typescript"), &t.0));
    }
}
