//! Noticing file changes made outside Core (a build, `git checkout`, the user's editor) without
//! a file system watcher: a bounded scan of a project's source files and build files compares
//! sizes and modification times with the previous scan and reports what was created, changed
//! or deleted, for `workspace/didChangeWatchedFiles`.
//!
//! Core runs a scan only when something may have changed (a command finished in the session,
//! or the last scan is old) and only before a query, so idle projects cost nothing.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use crate::roots::is_skipped;

/// Files a scan looks at, at most.
pub const MAX_SCAN_FILES: usize = 50_000;

/// One file's identity for change detection.
type Stamp = (u64, Option<SystemTime>);

/// The previous scan of one project root.
#[derive(Debug, Clone, Default)]
pub struct Sweep {
    extensions: Vec<String>,
    names: Vec<String>,
    files: HashMap<PathBuf, Stamp>,
    /// Whether the last scan stopped at [`MAX_SCAN_FILES`].
    pub truncated: bool,
}

impl Sweep {
    /// A sweep over files with `extensions` (lower-case, without the dot) or exact `names`
    /// (build files such as `Cargo.toml`), starting with a scan of `root`.
    #[must_use]
    pub fn new(root: &Path, extensions: Vec<String>, names: Vec<String>) -> Self {
        let mut sweep = Self {
            extensions,
            names,
            files: HashMap::new(),
            truncated: false,
        };
        let (files, truncated) = sweep.scan(root);
        sweep.files = files;
        sweep.truncated = truncated;
        sweep
    }

    /// Scans again and returns the changes since the last scan: `1` created, `2` changed,
    /// `3` deleted (the protocol's `FileChangeType`).
    pub fn changes(&mut self, root: &Path) -> Vec<(PathBuf, u8)> {
        let (now, truncated) = self.scan(root);
        let mut out = Vec::new();
        for (path, stamp) in &now {
            match self.files.get(path) {
                None => out.push((path.clone(), 1)),
                Some(old) if old != stamp => out.push((path.clone(), 2)),
                Some(_) => {}
            }
        }
        if !truncated {
            for path in self.files.keys() {
                if !now.contains_key(path) {
                    out.push((path.clone(), 3));
                }
            }
        }
        self.files = now;
        self.truncated = truncated;
        out.sort();
        out
    }

    /// Records a change Core made itself, so the next scan does not report it again.
    pub fn note(&mut self, path: &Path) {
        if !self.wants(path) {
            return;
        }
        match std::fs::metadata(path) {
            Ok(m) => {
                self.files
                    .insert(path.to_path_buf(), (m.len(), m.modified().ok()));
            }
            Err(_) => {
                self.files.remove(path);
            }
        }
    }

    fn wants(&self, path: &Path) -> bool {
        let Some(name) = path
            .file_name()
            .map(|n| n.to_string_lossy().to_ascii_lowercase())
        else {
            return false;
        };
        if self.names.iter().any(|n| n.eq_ignore_ascii_case(&name)) {
            return true;
        }
        name.rsplit_once('.')
            .is_some_and(|(_, ext)| self.extensions.iter().any(|e| e == ext))
    }

    fn scan(&self, root: &Path) -> (HashMap<PathBuf, Stamp>, bool) {
        let mut files = HashMap::new();
        let mut stack = vec![root.to_path_buf()];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let Ok(kind) = entry.file_type() else {
                    continue;
                };
                let path = entry.path();
                if kind.is_dir() {
                    if !is_skipped(&entry.file_name().to_string_lossy()) {
                        stack.push(path);
                    }
                } else if kind.is_file() && self.wants(&path) {
                    if files.len() >= MAX_SCAN_FILES {
                        return (files, true);
                    }
                    let stamp = entry
                        .metadata()
                        .map(|m| (m.len(), m.modified().ok()))
                        .unwrap_or((0, None));
                    files.insert(path, stamp);
                }
            }
        }
        (files, false)
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    #[test]
    fn scans_report_creations_changes_and_deletions_once() {
        let root = std::env::temp_dir().join(format!("piarc-lsp-sweep-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let _ = fs::create_dir_all(root.join("src"));
        let _ = fs::create_dir_all(root.join("node_modules/x"));
        let _ = fs::write(root.join("src/a.rs"), "a");
        let _ = fs::write(root.join("src/b.rs"), "b");
        let _ = fs::write(root.join("node_modules/x/c.rs"), "c");
        let _ = fs::write(root.join("README.md"), "r");
        let mut sweep = Sweep::new(&root, vec!["rs".into()], vec!["Cargo.toml".into()]);
        assert!(sweep.changes(&root).is_empty());
        let _ = fs::write(root.join("src/a.rs"), "a changed");
        let _ = fs::remove_file(root.join("src/b.rs"));
        let _ = fs::write(root.join("Cargo.toml"), "[package]");
        let changes = sweep.changes(&root);
        let kinds: Vec<(String, u8)> = changes
            .iter()
            .map(|(p, k)| {
                (
                    p.file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                    *k,
                )
            })
            .collect();
        assert_eq!(
            kinds,
            [
                ("Cargo.toml".to_owned(), 1),
                ("a.rs".to_owned(), 2),
                ("b.rs".to_owned(), 3)
            ]
        );
        assert!(sweep.changes(&root).is_empty());
        let _ = fs::write(root.join("src/a.rs"), "written by Core");
        sweep.note(&root.join("src/a.rs"));
        assert!(sweep.changes(&root).is_empty());
        let _ = fs::remove_dir_all(&root);
    }
}
