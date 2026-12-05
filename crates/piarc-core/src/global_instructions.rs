//! PiArc's global instructions (ADR-0145): `AGENTS.md` in the data directory, the one place the
//! user writes conventions for every session of PiArc's built-in Pi. Memory discovery reads it
//! after the user's Claude Code documents; the settings window's "Instructions" page reads and
//! edits it here. Nothing under `~/.pi` is read: the built-in Pi does not share files with a
//! separately installed Pi.
//!
//! - The data directory's root is outside what the Agent Host's sandbox profile may write
//!   (ADR-0056), so neither the Agent Host nor a sandboxed command can rewrite it. Do not move it
//!   under `<data>/pi/`, which the Agent Host can write.
//! - [`migrate`] renames the T22 file `MEMORY.md` once, at start, when there is no `AGENTS.md`.
//! - A save names the SHA-256 of the bytes it was based on (`None` for a file that did not
//!   exist) and is refused with `fileModified` when the file changed since, so an edit in an
//!   editor is never overwritten.
//! - The file keeps its encoding, byte order mark and dominant line ending; a symlink is written
//!   through to its target (dotfile managers link such files), atomically in the target's
//!   directory.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use piarc_fs::encoding::{self, TextEncoding};
use piarc_protocol::ErrorKind;
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::error::{Error, Result};

/// The file's name in the data directory.
pub const FILE_NAME: &str = "AGENTS.md";

/// The name the file had before ADR-0145 (T22); [`migrate`] renames it.
pub const LEGACY_FILE_NAME: &str = "MEMORY.md";

/// The largest file the page reads or writes: the memory reader's limit, so a saved file is
/// always delivered.
pub const MAX_BYTES: usize = 4 * 1024 * 1024;

/// The global instructions file in the data directory `data`.
#[must_use]
pub fn file(data: &Path) -> PathBuf {
    data.join(FILE_NAME)
}

/// What [`migrate`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Migration {
    /// There is no `MEMORY.md`.
    Nothing,
    /// `MEMORY.md` became `AGENTS.md`.
    Renamed,
    /// Both files exist: `MEMORY.md` is left alone and no longer read.
    LegacyKept,
}

/// Renames the data directory's `MEMORY.md` to `AGENTS.md` when only the former exists.
///
/// # Errors
///
/// A file cannot be inspected or renamed.
pub fn migrate(data: &Path) -> io::Result<Migration> {
    let legacy = data.join(LEGACY_FILE_NAME);
    if !present(&legacy)? {
        return Ok(Migration::Nothing);
    }
    let current = file(data);
    if present(&current)? {
        return Ok(Migration::LegacyKept);
    }
    fs::rename(&legacy, &current)?;
    Ok(Migration::Renamed)
}

/// Whether `path` names an entry (a link counts, even a dangling one).
fn present(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if missing(&e) => Ok(false),
        Err(e) => Err(e),
    }
}

fn missing(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
    )
}

/// What the page shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    /// The file the page edits (displayed form).
    pub path: String,
    /// Whether it exists.
    pub exists: bool,
    /// Its text, without a byte order mark; empty for a missing file.
    pub content: String,
    /// SHA-256 (hex) of its bytes, the base of the next save; `None` for a missing file.
    pub hash: Option<String>,
}

fn hash(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn io_error(error: io::Error) -> Error {
    Error::Internal {
        reason: format!("global instructions: {error}"),
    }
}

fn too_large() -> Error {
    Error::InvalidArgument {
        field: "content",
        reason: format!("larger than {MAX_BYTES} bytes"),
    }
}

/// The file's bytes, or `None` when it does not exist.
fn read_bytes(path: &Path) -> Result<Option<Vec<u8>>> {
    match fs::metadata(path) {
        Ok(m) if m.len() > MAX_BYTES as u64 => return Err(too_large()),
        Ok(_) => {}
        Err(e) if missing(&e) => return Ok(None),
        Err(e) => return Err(io_error(e)),
    }
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if missing(&e) => Ok(None),
        Err(e) => Err(io_error(e)),
    }
}

fn text_of(bytes: &[u8]) -> String {
    let text = encoding::decode(encoding::detect(bytes), bytes);
    text.strip_prefix('\u{feff}')
        .map(str::to_owned)
        .unwrap_or(text)
}

/// The page's view of the file.
///
/// # Errors
///
/// The file is larger than [`MAX_BYTES`] or cannot be read.
pub fn view(data: &Path) -> Result<View> {
    let path = file(data);
    let bytes = read_bytes(&path)?;
    Ok(View {
        path: piarc_fs::display(&path),
        exists: bytes.is_some(),
        content: bytes.as_deref().map(text_of).unwrap_or_default(),
        hash: bytes.as_deref().map(hash),
    })
}

/// Saves `content` over the file the view showed; answers the new view.
///
/// # Errors
///
/// `fileModified` when the file is not the one `base` names, `invalidParams` for content
/// larger than [`MAX_BYTES`] or that the file's encoding cannot hold, and an internal error
/// when the directory or the file cannot be written.
pub fn save(data: &Path, content: &str, base: Option<&str>) -> Result<View> {
    let path = file(data);
    let current = read_bytes(&path)?;
    if current.as_deref().map(hash).as_deref() != base {
        return Err(Error::Feature {
            kind: ErrorKind::FileModified,
            retryable: false,
            message: "the global instructions changed on disk after they were read".into(),
            details: None,
        });
    }
    let (coding, ending) = match current.as_deref() {
        Some(bytes) => {
            let coding = encoding::detect(bytes);
            let ending = encoding::dominant_line_ending(&encoding::decode(coding, bytes));
            (coding, ending)
        }
        None => (TextEncoding::NEW_FILE, None),
    };
    let text = encoding::with_line_endings(content, ending.unwrap_or("\n"));
    let bytes = encoding::encode(coding, &text).map_err(|_| Error::InvalidArgument {
        field: "content",
        reason: "has characters the file's encoding cannot hold".into(),
    })?;
    if bytes.len() > MAX_BYTES {
        return Err(too_large());
    }
    // A link is written through, so the user's dotfiles keep pointing at the file.
    let written = match fs::canonicalize(&path) {
        Ok(real) => real,
        Err(e) if missing(&e) => {
            fs::create_dir_all(data).map_err(io_error)?;
            path
        }
        Err(e) => return Err(io_error(e)),
    };
    piarc_config::write::replace_file(&written, &bytes).map_err(|e| Error::Internal {
        reason: format!("global instructions: {e}"),
    })?;
    view(data)
}

#[cfg(test)]
#[path = "global_instructions_tests.rs"]
mod tests;
