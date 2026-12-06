//! piarc-fs: file read/write, file state table, glob and grep, file watching.
//!
//! # Responsibilities
//!
//! - File reading and writing, and the file state table.
//! - Glob and grep (`ignore`, `grep-searcher`).
//! - File watching (`notify`).
//!
//! # Not responsible for
//!
//! - Snapshot storage and the rewind rules (`piarc-checkpoint`): this crate stores the old
//!   bytes there before each write and puts recorded content back ([`replace`]).
//! - Diff computation (`piarc-diff`).
//! - Permission decisions (`piarc-policy`).
//!
//! # Allowed workspace dependencies
//!
//! The foundation crates `piarc-protocol` and `piarc-ports`, plus the registered one-way exception
//! `piarc-checkpoint`: every write through Core saves the original file content to the snapshot
//! store first (architecture section 6.9). `piarc-checkpoint` never depends on `piarc-fs`.
//!
//! The authoritative rules are in `crates/deps-rules.json`, enforced by
//! `scripts/ci/check-crate-deps.mjs` (architecture section 7.1).
//!
//! # Implemented so far (T07, T16)
//!
//! The file operations behind AHP's `fs/*` (architecture sections 6.1.2 and 6.1.3), as
//! blocking functions over a session [`Scope`]; `piarc-core` runs them on its blocking pool:
//!
//! - path boundary: every path is checked by [`Scope::check`] (normalized, symlinks resolved,
//!   inside the session's directories, not protected for writes) before anything touches it;
//!   what needs approval is [`Error::NeedsApproval`], decided by the caller ([`access`]);
//! - [`read_text`] by range in the file's encoding without splitting characters
//!   ([`encoding`]), [`read_blob`] by reference (streamed, capped), [`mkdir`], [`stat`] (with
//!   image sniffing), [`list`], [`read_pdf`];
//! - the file state table ([`FileStates`]) and path locks ([`PathLocks`]): [`stat_for_read`]
//!   records reads, [`check_fresh`] and [`write()`] refuse stale changes, [`write()`] keeps
//!   encoding, byte order mark and line endings and replaces files atomically;
//! - [`spill()`] keeps long tool results in the session's temporary directory;
//! - [`glob()`] with fd's matching rules and [`grep()`] with ripgrep's libraries, both honoring
//!   ignore files; [`fuzzy`] lists and ranks files for the composer's `@` mentions (T19).
//!
//! Scoped file tools operate relative to directory objects ([`DirectoryBinding`], ADR-0036).
//!
//! T28 (ADR-0044): [`write()`] with [`WriteSpec::snapshots`] stores the replaced bytes in the
//! snapshot store under the path lock and reports both hashes; [`replace`] puts recorded
//! content back for rewinds and the Changes panel (expected content checked under the lock,
//! replaced bytes stored, the session's table forgets the file); [`current_sha256`] and
//! [`read_current`] give the content now.
//!
//! [`watch::Watcher`] (T13) watches directories for `piarc-core`, which forwards the changes
//! of settings files to `piarc-config`; T35 builds workspace watching on it.

pub mod access;
mod atomic;
mod bound;
mod content;
pub mod encoding;
mod entry;
mod error;
pub mod fuzzy;
mod glob;
mod grep;
mod image;
pub mod notebook;
mod pdf;
pub mod project;
mod restore;
mod scope;
mod sources;
mod spill;
mod state;
#[cfg(test)]
mod testing;
mod verification;
mod walk;
pub use verification::verification_files;
pub mod watch;
mod write;

pub use access::{Access, ApprovalReason};
pub use bound::{DirectoryBinding, GitMetadataStage};
pub use content::{DETECT_BYTES, EncodingCache, mkdir, read_blob, read_text};
pub use entry::{MAX_LIST_ENTRIES, list, stat};
pub use error::{Error, Result};
pub use glob::{MAX_GLOB_MATCHES, glob};
pub use grep::{DEFAULT_MATCH_LIMIT, GrepQuery, MAX_LINE_CHARS, MAX_OUTPUT_BYTES, grep};
pub use pdf::{
    MAX_PAGES_PER_READ, MAX_PAGES_WITHOUT_RANGE, pdf_page_count, pdf_page_count_bytes, read_pdf,
};
pub use restore::{Current, Replaced, Replacement, current_sha256, read_current, replace};
pub use scope::{Scope, display};
pub use sources::{SourceContent, SourceFile, SourceWalk, visit_sources};
/// Streaming spill files (`spill::create`).
pub use spill::create as create_spill;
pub use spill::{SPILL_DIR, Spilled, model_path, spill};
pub use state::{FileStates, Freshness, Metadata, PathGuard, PathLocks, Snapshot};
pub use write::{
    Derive, Observed, WriteSpec, Written, check_fresh, observe, reported_encoding, rewrite,
    stat_for_read, write, write_checked,
};
