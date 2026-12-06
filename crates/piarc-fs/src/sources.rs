//! Source files for structural search and rewriting (`AstGrep`, `AstEdit`, ADR-0149).
//!
//! The files of a directory are found as `fs/grep` finds them (hidden files included,
//! `.gitignore` inside Git repositories, `.ignore` and `.rgignore` everywhere, `glob` with
//! ripgrep's meaning, entries in path order) and read through the walk's directory handles
//! (ADR-0036). Which names are wanted is the caller's choice; a file named directly is always
//! read.

use std::io::Read as _;
use std::path::PathBuf;

use crate::error::Result;
use crate::glob::relative;
use crate::grep::glob_override;
use crate::scope::{Scope, display};

/// What was read of a file.
#[derive(Debug)]
pub enum SourceContent {
    /// Its bytes.
    Bytes(Vec<u8>),
    /// It is larger than the limit (its size).
    TooLarge(u64),
    /// It could not be opened or read.
    Unreadable,
}

/// A file found by [`visit_sources`].
#[derive(Debug)]
pub struct SourceFile {
    /// Its path (display form).
    pub path: PathBuf,
    /// Relative to the searched directory, with `/`; a file named directly is its name.
    pub relative: String,
    pub content: SourceContent,
}

/// What [`visit_sources`] searched.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceWalk {
    /// The searched path (display form).
    pub path: String,
    pub is_directory: bool,
}

/// Visits the files under `requested` whose names `wanted` accepts (all of them when
/// `requested` is a file), reading each up to `max_bytes`; `visit` returns `false` to stop.
///
/// # Errors
///
/// The path is outside the scope or does not exist, the glob does not compile
/// (`invalidParams`), or the searched directory changed during the walk.
pub fn visit_sources(
    scope: &Scope,
    requested: &str,
    glob: Option<&str>,
    wanted: &dyn Fn(&str) -> bool,
    max_bytes: u64,
    visit: &mut dyn FnMut(SourceFile) -> bool,
) -> Result<SourceWalk> {
    let bound = scope.bind(requested, crate::access::Access::Read)?;
    let root = bound.path().to_path_buf();
    let is_directory = bound.metadata()?.is_dir();
    if !is_directory {
        let relative = root
            .file_name()
            .map_or_else(String::new, |n| n.to_string_lossy().into_owned());
        let content = read_limited(bound.open_file()?, max_bytes);
        bound.verify()?;
        visit(SourceFile {
            path: PathBuf::from(display(&root)),
            relative,
            content,
        });
        return Ok(SourceWalk {
            path: display(&root),
            is_directory,
        });
    }
    let overrides = glob.map(|g| glob_override(&root, g)).transpose()?;
    crate::walk::visit(
        scope,
        &bound,
        crate::walk::Search::Grep(overrides.as_ref()),
        |entry| {
            if !entry.kind.is_file() {
                return Ok(crate::walk::Visit::Continue);
            }
            let name = entry.name.to_string_lossy();
            if !wanted(&name) {
                return Ok(crate::walk::Visit::Continue);
            }
            let content = entry
                .open_file()
                .map_or(SourceContent::Unreadable, |file| read_limited(file, max_bytes));
            let go_on = visit(SourceFile {
                path: PathBuf::from(display(&entry.path)),
                relative: relative(&root, &entry.path),
                content,
            });
            Ok(if go_on {
                crate::walk::Visit::Continue
            } else {
                crate::walk::Visit::Stop
            })
        },
    )?;
    Ok(SourceWalk {
        path: display(&root),
        is_directory,
    })
}

fn read_limited(file: std::fs::File, max_bytes: u64) -> SourceContent {
    match file.metadata() {
        Ok(meta) if meta.len() > max_bytes => return SourceContent::TooLarge(meta.len()),
        Ok(_) => {}
        Err(_) => return SourceContent::Unreadable,
    }
    let mut bytes = Vec::new();
    match file.take(max_bytes.saturating_add(1)).read_to_end(&mut bytes) {
        Ok(n) if u64::try_from(n).unwrap_or(u64::MAX) > max_bytes => {
            SourceContent::TooLarge(u64::try_from(n).unwrap_or(u64::MAX))
        }
        Ok(_) => SourceContent::Bytes(bytes),
        Err(_) => SourceContent::Unreadable,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::Error;
    use crate::testing::TempTree;

    fn walk(scope: &Scope, requested: &str, glob: Option<&str>, max: u64) -> Vec<String> {
        let mut seen = Vec::new();
        visit_sources(
            scope,
            requested,
            glob,
            &|name| name.ends_with(".ts") || name.ends_with(".rs"),
            max,
            &mut |file| {
                let state = match file.content {
                    SourceContent::Bytes(b) => format!("{} bytes", b.len()),
                    SourceContent::TooLarge(n) => format!("too large {n}"),
                    SourceContent::Unreadable => "unreadable".into(),
                };
                seen.push(format!("{} {state}", file.relative));
                true
            },
        )
        .expect("walk");
        seen
    }

    #[test]
    fn walks_like_grep_and_reads_through_the_walk() {
        let tree = TempTree::new("sources-walk");
        tree.file("ws/.git/HEAD", "ref: refs/heads/main\n");
        tree.file("ws/.gitignore", "dist/\n");
        tree.file("ws/src/a.ts", "let a = 1;\n");
        tree.file("ws/src/b.rs", "fn b() {}\n");
        tree.file("ws/src/notes.md", "a\n");
        tree.file("ws/dist/out.ts", "x\n");
        tree.file("ws/.hidden/c.ts", "c\n");
        tree.file("ws/中文 目录/d.ts", "let d = 4;\n");
        tree.file("ws/big.ts", &"x".repeat(100));
        let root = tree.path("ws");
        let scope = Scope::new(&root, &root).expect("scope");
        assert_eq!(
            walk(&scope, ".", None, 50),
            [
                ".hidden/c.ts 2 bytes",
                "big.ts too large 100",
                "src/a.ts 11 bytes",
                "src/b.rs 10 bytes",
                "中文 目录/d.ts 11 bytes",
            ]
        );
        assert_eq!(walk(&scope, "src", Some("*.rs"), 50), ["b.rs 10 bytes"]);
        assert_eq!(walk(&scope, ".", Some("!**/*.ts"), 50), ["src/b.rs 10 bytes"]);
        // A file named directly is read whatever its name.
        assert_eq!(walk(&scope, "src/notes.md", None, 50), ["notes.md 2 bytes"]);
        drop(scope);
    }

    #[test]
    fn paths_outside_the_scope_need_approval() {
        let tree = TempTree::new("sources-outside");
        tree.file("ws/a.ts", "a\n");
        tree.file("other/b.ts", "b\n");
        let root = tree.path("ws");
        let scope = Scope::new(&root, &root).expect("scope");
        let outside = display(&tree.path("other"));
        let result = visit_sources(&scope, &outside, None, &|_| true, 10, &mut |_| true);
        assert!(matches!(result, Err(Error::NeedsApproval { .. })), "{result:?}");
        drop(scope);
    }
}
