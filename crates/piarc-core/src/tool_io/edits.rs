//! `fs/edit`: the `Edit` formats Core applies itself (line anchors and patches, ADR-0146).
//!
//! Core applies the approved call's input, taken from the call's grant, never from the
//! request: the approval card's preview, hooks' rewrites and the write all see the same input.
//! The text is derived from the file's current content inside `piarc_fs::rewrite`, under the
//! file's lock and after its freshness check, and written with the file's encoding, byte order
//! mark and line breaks, atomically, into the turn's checkpoint, with a diff, like `fs/write`.
//!
//! Every session keeps the own-edit history of the files it changes ([`Edits`], one
//! `piarc_edit::History` per file key): each write the session makes (`fs/write` too, from the
//! diff's hunks) adds a version, so anchors the model took before its own later edits still
//! find their lines. A completed `Read` of the file clears the file's history (the model has
//! current anchors again), as do rewinds and discards (the file state table is cleared).
//!
//! A file changed outside the session is not edited (the freshness invariant holds for every
//! format): the result shows its current lines around the edit and records them as a read of
//! that range, so the model can resend the edit against them.

use std::collections::HashMap;

use piarc_edit::{Applied, Format, History, LineMap, Rejection, Window};
use piarc_protocol::diff::{DiffLineKind, FileDiff};
use piarc_protocol::edit::{EditExcerptLine, EditRejection, FsEditParams, FsEditResult};
use piarc_protocol::fs::ReadRange;
use piarc_protocol::{ErrorKind, ErrorObject};
use serde_json::{Map, Value};

use super::{SessionIo, lock, to_value};

/// Lines of an excerpt at most.
const MAX_EXCERPT_LINES: usize = 40;

/// The own-edit histories of one session's files, by file key.
#[derive(Debug, Default)]
pub(super) struct Edits {
    by_file: HashMap<String, History>,
}

impl Edits {
    /// A copy of the history of the file `key` (empty when the session has none).
    pub(super) fn history(&self, key: &str) -> History {
        self.by_file.get(key).cloned().unwrap_or_default()
    }

    /// Records the session's change of the file `key`.
    pub(super) fn record(
        &mut self,
        key: String,
        before: (&[u8; 32], &str),
        map: Option<LineMap>,
        after: [u8; 32],
    ) {
        match map {
            Some(map) => self
                .by_file
                .entry(key)
                .or_default()
                .transition(*before.0, before.1, map, after),
            None => {
                self.by_file.remove(&key);
            }
        }
    }

    /// Forgets the file `key` (a completed `Read`, a discard).
    pub(super) fn forget(&mut self, key: &str) {
        self.by_file.remove(key);
    }

    /// Forgets every file (a rewind, a branch switch).
    pub(super) fn clear(&mut self) {
        self.by_file.clear();
    }
}

/// Whether an `Edit` input is one Core applies (line anchors or a patch).
pub(super) fn applied_by_core(input: &Map<String, Value>) -> bool {
    matches!(
        piarc_edit::format_of(input),
        Some(Format::Anchored | Format::Patch)
    )
}

/// The line map of a write from its diff; `None` for a degraded diff (no hunks).
pub(super) fn line_map(diff: &FileDiff) -> Option<LineMap> {
    if diff.degraded == Some(true) {
        return None;
    }
    let index = |start: u64, lines: u64| -> usize {
        let start = usize::try_from(start).unwrap_or(usize::MAX);
        if lines == 0 {
            start
        } else {
            start.saturating_sub(1)
        }
    };
    let mut hunks = Vec::new();
    for hunk in &diff.hunks {
        let (mut old, mut new) = (
            index(hunk.old_start, hunk.old_lines),
            index(hunk.new_start, hunk.new_lines),
        );
        let mut open: Option<piarc_edit::splice::Hunk> = None;
        for line in &hunk.lines {
            let run = |o: usize, n: usize| piarc_edit::splice::Hunk {
                old_start: o,
                old_len: 0,
                new_start: n,
                new_len: 0,
            };
            match line.kind {
                DiffLineKind::Context => {
                    hunks.extend(open.take());
                    old += 1;
                    new += 1;
                }
                DiffLineKind::Removed => {
                    open.get_or_insert_with(|| run(old, new)).old_len += 1;
                    old += 1;
                }
                DiffLineKind::Added => {
                    open.get_or_insert_with(|| run(old, new)).new_len += 1;
                    new += 1;
                }
            }
        }
        hunks.extend(open);
    }
    Some(LineMap { hunks })
}

/// Records a write the session made through `fs/write` (Write, a replacement Edit, NotebookEdit).
pub(super) fn record_write(session: &SessionIo, written: &piarc_fs::Written, diff: &FileDiff) {
    let key = session.scope.key(&written.path);
    let mut edits = lock(&session.edits);
    match (written.before_sha256, written.before.as_deref()) {
        (Some(hash), Some(before)) => {
            edits.record(key, (&hash, before), line_map(diff), written.after_sha256);
        }
        _ => edits.forget(&key),
    }
}

/// What the rewrite's derivation decided.
enum Derived {
    Applied(Box<AppliedParts>),
    Rejected(Rejection, Vec<EditExcerptLine>),
}

/// An applied edit without its text (which went to the file).
struct AppliedParts {
    map: LineMap,
    changed: Vec<Window>,
    summary: String,
    warnings: Vec<String>,
}

/// Applies the `Edit` call the permit's grant approved. `checkpoints` keeps the old content
/// in the turn's checkpoint.
pub(super) fn edit(
    permit: Option<super::policy::FilePermit>,
    session: &SessionIo,
    locks: &super::files::Locks,
    checkpoints: Option<&crate::checkpoints::Checkpoints>,
    p: &FsEditParams,
) -> Result<Value, ErrorObject> {
    let permit = permit.ok_or_else(unbound)?;
    let input = permit
        .write
        .as_ref()
        .and_then(|grant| grant.engine_input())
        .ok_or_else(unbound)?
        .clone();
    let scope = &permit.scope;
    let target = session
        .scope
        .locate(&p.path)
        .map_err(|e| e.to_error_object())?;
    let key = session.scope.key(&target);
    let history = lock(&session.edits).history(&key);
    let mut derived = None;
    let mut derive =
        |text: &str, hash: &[u8; 32]| match piarc_edit::apply(&input, text, &history, hash) {
            Ok(applied) => {
                let Applied {
                    text: new,
                    map,
                    changed,
                    summary,
                    warnings,
                } = applied;
                derived = Some(Derived::Applied(Box::new(AppliedParts {
                    map,
                    changed,
                    summary,
                    warnings,
                })));
                Some(new)
            }
            Err(rejection) => {
                let lines = excerpt(text, &rejection.windows);
                derived = Some(Derived::Rejected(rejection, lines));
                None
            }
        };
    let snapshots = checkpoints.map(crate::checkpoints::Checkpoints::store);
    let outcome = piarc_fs::rewrite(
        scope,
        &session.files,
        locks,
        &p.path,
        snapshots,
        &mut derive,
    );
    match (outcome, derived) {
        (Ok(written), Some(Derived::Applied(parts))) => {
            applied(session, checkpoints, p, &input, &key, &written, *parts)
        }
        (Err(piarc_fs::Error::Declined { path }), Some(Derived::Rejected(rejection, lines))) => {
            to_value(&rejected(path, &rejection, lines))
        }
        (Err(piarc_fs::Error::Modified { path }), _) => modified(session, &input, &p.path, path),
        (Err(error), _) => Err(super::files::adjudicate(error)),
        (Ok(_), _) => Err(ErrorObject::new(
            ErrorKind::InternalError,
            "the edit was written without a recorded derivation",
            false,
        )),
    }
}

fn unbound() -> ErrorObject {
    ErrorObject::new(
        ErrorKind::PermissionDenied,
        "fs/edit applies an approved Edit call in the line-anchor or patch format; this request \
         has none. Request approval again.",
        false,
    )
}

fn applied(
    session: &SessionIo,
    checkpoints: Option<&crate::checkpoints::Checkpoints>,
    p: &FsEditParams,
    input: &Map<String, Value>,
    key: &str,
    written: &piarc_fs::Written,
    parts: AppliedParts,
) -> Result<Value, ErrorObject> {
    if let Some(checkpoints) = checkpoints {
        super::files::record_write(
            checkpoints,
            session,
            &p.session_id.0,
            p.turn_id.as_ref(),
            written,
        );
    }
    if let (Some(hash), Some(before)) = (written.before_sha256, written.before.as_deref()) {
        lock(&session.edits).record(
            key.to_owned(),
            (&hash, before),
            Some(parts.map),
            written.after_sha256,
        );
    }
    let diff = piarc_diff::file_diff(&written.label, written.before.as_deref(), &written.after);
    // Patches find their lines by content; only the line-anchor format needs new anchors.
    let shown = if piarc_edit::format_of(input) == Some(Format::Anchored) {
        let windows: Vec<Window> = parts
            .changed
            .iter()
            .map(|w| Window::new(w.first.saturating_sub(1), w.last + 1))
            .collect();
        excerpt(&written.after, &windows)
    } else {
        Vec::new()
    };
    to_value(&FsEditResult {
        path: piarc_fs::display(&written.path),
        applied: true,
        message: parts.summary,
        rejection: None,
        excerpt: (!shown.is_empty()).then_some(shown),
        warnings: (!parts.warnings.is_empty()).then_some(parts.warnings),
        diff: Some(diff),
        encoding: piarc_fs::reported_encoding(written),
    })
}

fn rejected(path: String, rejection: &Rejection, lines: Vec<EditExcerptLine>) -> FsEditResult {
    FsEditResult {
        path,
        applied: false,
        message: rejection.message.clone(),
        rejection: Some(rejection_of(rejection.reason)),
        excerpt: (!lines.is_empty()).then_some(lines),
        warnings: None,
        diff: None,
        encoding: None,
    }
}

/// The file changed outside the session: show its current lines around the edit and record
/// them as read, so the model can resend the edit against them.
fn modified(
    session: &SessionIo,
    input: &Map<String, Value>,
    requested: &str,
    path: String,
) -> Result<Value, ErrorObject> {
    let mut note = "";
    let mut lines = Vec::new();
    // Read with the session's own scope: the call's permit covers writing this path only. A
    // file the session may not read without asking gets no excerpt.
    let observed = piarc_fs::observe(&session.scope, &session.files, requested, |text| {
        let (windows, fits) = match piarc_edit::apply(input, text, &History::default(), &[0; 32]) {
            Ok(applied) => (old_windows(&applied.map), true),
            Err(rejection) => (rejection.windows, false),
        };
        if fits {
            note = " The edit still fits these lines: sending it again applies it.";
        }
        lines = excerpt(text, &windows);
        let first = lines.first()?.line;
        let last = lines.last()?.line;
        Some(ReadRange {
            offset: Some(first),
            limit: Some(last - first + 1),
            pages: None,
        })
    });
    let message = if observed.is_ok() && !lines.is_empty() {
        format!(
            "Edit not applied: {path} changed since this session last read or wrote it (another \
             program or session modified it), so nothing was changed. Its current lines around \
             the edit follow and now count as read; build the edit on them, or Read the file \
             again.{note}"
        )
    } else {
        lines.clear();
        format!(
            "Edit not applied: {path} changed since this session last read or wrote it (another \
             program or session modified it), so nothing was changed. Read it again, then make \
             the edit against its current content."
        )
    };
    to_value(&FsEditResult {
        path,
        applied: false,
        message,
        rejection: Some(EditRejection::FileModified),
        excerpt: (!lines.is_empty()).then_some(lines),
        warnings: None,
        diff: None,
        encoding: None,
    })
}

/// The old-side regions of a change, with a little context.
fn old_windows(map: &LineMap) -> Vec<Window> {
    map.hunks
        .iter()
        .map(|h| {
            Window::new(
                h.old_start.saturating_sub(2) + 1,
                h.old_start + h.old_len.max(1) + 2,
            )
        })
        .collect()
}

fn excerpt(text: &str, windows: &[Window]) -> Vec<EditExcerptLine> {
    piarc_edit::excerpt(text, windows, MAX_EXCERPT_LINES)
        .into_iter()
        .map(|l| EditExcerptLine {
            line: l.line as u64,
            tag: l.tag,
            text: l.text,
            cut: l.cut.then_some(true),
        })
        .collect()
}

fn rejection_of(reason: piarc_edit::Reason) -> EditRejection {
    use piarc_edit::Reason as R;
    match reason {
        R::Invalid => EditRejection::Invalid,
        R::Mismatch => EditRejection::Mismatch,
        R::Stale => EditRejection::Stale,
        R::Ambiguous => EditRejection::Ambiguous,
        R::NoMatch => EditRejection::NoMatch,
        R::AmbiguousMatch => EditRejection::AmbiguousMatch,
        R::Overlap => EditRejection::Overlap,
        R::OutOfRange => EditRejection::OutOfRange,
        R::NoChange => EditRejection::NoChange,
        R::Unsupported => EditRejection::Unsupported,
    }
}

/// The approval card's diff for an `Edit` Core applies: the engine's result on the current
/// text, or the current text with the reason it would not apply.
pub(super) fn preview(
    label: &str,
    input: &Map<String, Value>,
    old: &str,
    history: &History,
    digest: &[u8; 32],
) -> FileDiff {
    let text = old.strip_prefix('\u{feff}').unwrap_or(old);
    match piarc_edit::apply(input, text, history, digest) {
        Ok(applied) => piarc_diff::file_diff(label, Some(text), &applied.text),
        Err(rejection) => piarc_diff::file_diff(
            label,
            Some(text),
            &format!("{text}\n# {}", rejection.message),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn line_maps_follow_the_diffs_hunks() {
        let diff = piarc_diff::file_diff(
            "a",
            Some("a\nb\nc\nd\ne\nf\ng\nh\n"),
            "a\nB\nB2\nc\nd\ne\nf\ng\n",
        );
        let map = line_map(&diff).unwrap_or_default();
        assert_eq!(map.line(0), Some(0));
        assert_eq!(map.line(1), None);
        assert_eq!(map.line(2), Some(3));
        assert_eq!(map.line(7), None);
        let created = piarc_diff::file_diff("a", None, "x\n");
        assert!(line_map(&created).is_some());
    }
}
