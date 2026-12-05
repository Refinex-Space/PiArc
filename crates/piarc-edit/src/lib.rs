//! piarc-edit: the engine behind the `Edit` tool's line-anchor and patch formats (ADR-0146).
//!
//! # Responsibilities
//!
//! - The formats an `Edit` call can take ([`Format`]) and which one an input uses
//!   ([`format_of`]). The replacement format (`edits` of `oldText`/`newText`) stays Pi's: the
//!   Agent Host runs Pi's edit for it and Core checks its result (`tool_io::policy::edit`).
//! - Line tags ([`tag`]): the two letters `Read` shows next to each line number in the
//!   line-anchor format, computed identically by the Agent Host.
//! - Resolving an input against the file's current text ([`apply`]): anchors are checked
//!   against the line tags of the current text and of the session's own earlier versions
//!   ([`History`]), patch hunks are located by their lines; either way the result is a set of
//!   whole-line splices applied with every untouched line kept byte for byte.
//! - Rejections that tell the model what went wrong and which lines to look at
//!   ([`Rejection`], [`excerpt`]).
//!
//! # Not responsible for
//!
//! - Reading or writing files, encodings, freshness and approval (Core: `piarc-fs` and
//!   `tool_io`); the engine works on decoded text without a byte order mark.
//! - The replacement format's matching (Pi's edit in the Agent Host).
//! - Choosing a format for a model (the Agent Host, `tools/edit-format.ts`).
//!
//! # Allowed workspace dependencies
//!
//! None: the engine is pure text processing. `piarc-core` composes it with the file
//! operations. The authoritative rules are in `crates/deps-rules.json`, enforced by
//! `scripts/ci/check-crate-deps.mjs` (architecture section 7.1).

mod anchored;
pub mod history;
mod lines;
mod outcome;
mod patch;
pub mod splice;
pub mod tag;

use serde_json::{Map, Value};

pub use history::{Digest, History};
pub use lines::Lines;
pub use outcome::{
    Applied, ExcerptLine, MAX_EXCERPT_LINE_CHARS, Reason, Rejection, Window, excerpt,
};
pub use splice::LineMap;

/// The input formats of the `Edit` tool.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    /// `edits: [{ oldText, newText }]`, Pi's exact-passage replacement.
    Replace,
    /// `edits: [{ op, start, end?, text? }]` with line anchors from `Read`.
    Anchored,
    /// `patch`: hunks of context, removed and added lines.
    Patch,
}

impl Format {
    /// The name the protocol and the settings use.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Self::Replace => "replace",
            Self::Anchored => "anchored",
            Self::Patch => "patch",
        }
    }
}

/// The format of an `Edit` input, by its shape: a `patch` string, or `edits` whose first entry
/// has `oldText` (replacement) or `op` (line anchors).
#[must_use]
pub fn format_of(input: &Map<String, Value>) -> Option<Format> {
    if input.get("patch").is_some_and(Value::is_string) {
        return Some(Format::Patch);
    }
    let first = input.get("edits")?.as_array()?.first()?.as_object()?;
    if first.contains_key("oldText") {
        Some(Format::Replace)
    } else if first.contains_key("op") {
        Some(Format::Anchored)
    } else {
        None
    }
}

/// Applies an `Edit` input in the line-anchor or patch format to `before`, the file's current
/// text (decoded, without a byte order mark) whose bytes have the digest `current`; `history`
/// holds the versions this session produced of the file.
///
/// # Errors
///
/// A [`Rejection`] for an input the engine does not take (the replacement format included),
/// and whenever the edit cannot be applied exactly; the caller leaves the file unchanged.
pub fn apply(
    input: &Map<String, Value>,
    before: &str,
    history: &History,
    current: &Digest,
) -> Result<Applied, Rejection> {
    match format_of(input) {
        Some(Format::Anchored) => anchored::apply_anchored(input, before, history, current),
        Some(Format::Patch) => patch::apply_patch(input, before),
        Some(Format::Replace) | None => Err(Rejection::new(
            Reason::Invalid,
            "Edit not applied: the input is neither line-anchor edits nor a patch.",
        )),
    }
}

#[cfg(test)]
mod tests;
