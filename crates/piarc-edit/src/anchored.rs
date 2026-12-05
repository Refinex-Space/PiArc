//! The line-anchor format: `{ path, edits: [{ op, start, end?, text? }] }`.
//!
//! `start` and `end` are anchors as `Read` shows them (`"12:kq"`: line 12, tag `kq`); `op` is
//! `replace` (lines `start..=end` become `text`), `delete` (lines `start..=end` go),
//! `insert_after` or `insert_before` (`text` goes after or before line `start`; `"0"` inserts
//! at the top). Every edit of a call refers to the same version of the file and they must not
//! overlap.
//!
//! Resolution: the anchors are checked against the current text and against each earlier
//! version the session itself produced since the model last read the file ([`History`]). A
//! version fits when every anchor's tag is the tag of the line it names there; an earlier
//! version's lines are then moved to their current place, which fails when the session's own
//! later edit changed them. The call applies when exactly one placement results; no fitting
//! version, a placement through changed lines, or two different placements reject it with the
//! current lines to look at. Tags are never searched for elsewhere: an anchor that does not fit
//! is not moved to a line that happens to share its tag.

use serde_json::{Map, Value};

use crate::history::{Base, History, tags_of};
use crate::lines::{Lines, body_lines};
use crate::outcome::{Applied, Reason, Rejection, Window, quote};
use crate::splice::{Conflict, Splice, apply};
use crate::tag::{letters, parse_letters};

/// Lines of context shown around a failing anchor.
const CONTEXT: usize = 3;

/// How far a rejection looks for the line that carries a mismatched anchor's tag.
const NEARBY: usize = 40;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Replace,
    Delete,
    InsertAfter,
    InsertBefore,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Anchor {
    /// 1-based; 0 only for `insert_after` at the top.
    line: usize,
    tag: Option<u16>,
}

impl Anchor {
    fn show(self) -> String {
        match self.tag {
            Some(tag) => format!("{}:{}", self.line, letters(tag)),
            None => self.line.to_string(),
        }
    }
}

#[derive(Debug, Clone)]
struct Op {
    kind: Kind,
    start: Anchor,
    end: Anchor,
    lines: Vec<String>,
}

/// Applies a line-anchor edit to `before` (the file's current text, without a byte order mark).
///
/// # Errors
///
/// A [`Rejection`] when the input is malformed, the anchors do not fit, or the result is the
/// same text.
pub fn apply_anchored(
    input: &Map<String, Value>,
    before: &str,
    history: &History,
    current: &crate::history::Digest,
) -> Result<Applied, Rejection> {
    let (ops, mut warnings) = parse(input)?;
    let old = Lines::split(before);
    let tags = tags_of(before);
    let bases = history.bases(current);
    let (splices, base) = resolve(&ops, &old, &tags, &bases)?;
    let spliced = apply(&old, &splices).map_err(|c| conflict(&c, &ops))?;
    if spliced.text == before {
        return Err(Rejection::new(
            Reason::NoChange,
            "Edit not applied: the new text is identical to the lines it replaces, so the file \
             is unchanged. Check that this is the change you meant.",
        ));
    }
    if let Some(age) = base {
        warnings.push(format!(
            "The anchors came from before your last {} edit(s) of this file; they were moved to \
             the lines' current places. Later edits can use the anchors below.",
            age
        ));
    }
    warnings.extend(boundary_doubts(&ops, &splices, &old));
    let changed = changed_windows(&spliced.map);
    Ok(Applied {
        summary: summary(&splices),
        text: spliced.text,
        map: spliced.map,
        changed,
        warnings,
    })
}

fn invalid(message: impl Into<String>) -> Rejection {
    Rejection::new(Reason::Invalid, message)
}

fn parse(input: &Map<String, Value>) -> Result<(Vec<Op>, Vec<String>), Rejection> {
    let edits = input
        .get("edits")
        .and_then(Value::as_array)
        .filter(|e| !e.is_empty())
        .ok_or_else(|| invalid("Edit not applied: `edits` must list at least one edit."))?;
    let mut warnings = Vec::new();
    let mut ops = Vec::with_capacity(edits.len());
    for (index, edit) in edits.iter().enumerate() {
        let label = if edits.len() == 1 {
            "the edit".to_owned()
        } else {
            format!("edits[{index}]")
        };
        let edit = edit
            .as_object()
            .ok_or_else(|| invalid(format!("Edit not applied: {label} is not an object.")))?;
        ops.push(parse_op(edit, &label, &mut warnings)?);
    }
    strip_prefixes(&mut ops, &mut warnings);
    Ok((ops, warnings))
}

fn parse_op(
    edit: &Map<String, Value>,
    label: &str,
    warnings: &mut Vec<String>,
) -> Result<Op, Rejection> {
    let kind = match edit.get("op").and_then(Value::as_str) {
        Some("replace") => Kind::Replace,
        Some("delete") => Kind::Delete,
        Some("insert_after") => Kind::InsertAfter,
        Some("insert_before") => Kind::InsertBefore,
        other => {
            return Err(invalid(format!(
                "Edit not applied: {label} has op {}; use replace, delete, insert_after or \
                 insert_before.",
                other.map_or_else(|| "missing".to_owned(), |o| format!("`{o}`"))
            )));
        }
    };
    let start = anchor_of(edit.get("start"), label, "start")?;
    let end = match edit.get("end") {
        None | Some(Value::Null) => start,
        Some(value) => anchor_of(Some(value), label, "end")?,
    };
    let text = edit.get("text").and_then(Value::as_str);
    let lines = text.map(body_lines).unwrap_or_default();
    check_op(kind, start, end, text, &lines, label, warnings)?;
    Ok(Op {
        kind,
        start,
        end,
        lines,
    })
}

fn check_op(
    kind: Kind,
    start: Anchor,
    end: Anchor,
    text: Option<&str>,
    lines: &[String],
    label: &str,
    warnings: &mut Vec<String>,
) -> Result<(), Rejection> {
    let inserting = matches!(kind, Kind::InsertAfter | Kind::InsertBefore);
    if start.line == 0 && kind != Kind::InsertAfter {
        return Err(invalid(format!(
            "Edit not applied: {label} uses line 0, which only insert_after takes (to insert at \
             the top of the file)."
        )));
    }
    if inserting && end != start {
        return Err(invalid(format!(
            "Edit not applied: {label} inserts, so it takes only `start`; leave out `end`."
        )));
    }
    if end.line < start.line {
        return Err(invalid(format!(
            "Edit not applied: {label} ends at line {} before it starts at line {}.",
            end.line, start.line
        )));
    }
    match kind {
        Kind::Replace if text.is_none() => Err(invalid(format!(
            "Edit not applied: {label} replaces lines but has no `text`; to remove lines use op \
             delete."
        ))),
        _ if inserting && lines.is_empty() => Err(invalid(format!(
            "Edit not applied: {label} inserts nothing; give the lines to insert in `text`."
        ))),
        Kind::Delete if text.is_some_and(|t| !t.is_empty()) => {
            warnings.push(format!("{label} deletes lines, so its `text` was ignored."));
            Ok(())
        }
        _ => Ok(()),
    }
}

/// Parses `"12:kq"`; also accepts `12#kq`, `L12:kq`, surrounding spaces and anything copied
/// after the tag (a tab and the line's text).
fn anchor_of(value: Option<&Value>, label: &str, member: &str) -> Result<Anchor, Rejection> {
    let raw = match value {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => {
            return Err(invalid(format!(
                "Edit not applied: {label} needs `{member}`, an anchor such as \"12:kq\" from Read."
            )));
        }
    };
    let text = raw.trim();
    let text = text.strip_prefix(['L', 'l']).unwrap_or(text);
    let digits = text.chars().take_while(char::is_ascii_digit).count();
    let line: usize = text[..digits].parse().map_err(|_| {
        invalid(format!(
            "Edit not applied: {label}'s `{member}` is {raw:?}, not an anchor such as \"12:kq\"."
        ))
    })?;
    let rest = text[digits..].trim_start();
    let tag = rest
        .strip_prefix([':', '#'])
        .map(str::trim_start)
        .and_then(|r| r.get(..2))
        .and_then(parse_letters);
    if tag.is_none() && line != 0 {
        return Err(invalid(format!(
            "Edit not applied: {label}'s `{member}` is {raw:?} without the two-letter tag Read \
             shows after the line number (\"{line}:kq\"). Copy the anchor from Read."
        )));
    }
    Ok(Anchor { line, tag })
}

/// Anchor prefixes copied into every non-empty line of a text (`12:kq<TAB>`) are removed.
fn strip_prefixes(ops: &mut [Op], warnings: &mut Vec<String>) {
    for op in ops {
        let copied = !op.lines.is_empty()
            && op.lines.iter().any(|l| !l.is_empty())
            && op
                .lines
                .iter()
                .all(|l| l.is_empty() || anchor_prefix_len(l).is_some());
        if copied {
            for line in &mut op.lines {
                if let Some(len) = anchor_prefix_len(line) {
                    line.drain(..len);
                }
            }
            warnings.push(
                "The text carried Read's anchor prefixes (\"12:kq\" and a tab); they were \
                 removed. Give only the lines' text."
                    .to_owned(),
            );
        }
    }
}

fn anchor_prefix_len(line: &str) -> Option<usize> {
    let digits = line.bytes().take_while(u8::is_ascii_digit).count();
    let bytes = line.as_bytes();
    (digits > 0
        && bytes.get(digits) == Some(&b':')
        && bytes.get(digits + 1).is_some_and(u8::is_ascii_lowercase)
        && bytes.get(digits + 2).is_some_and(u8::is_ascii_lowercase)
        && bytes.get(digits + 3) == Some(&b'\t'))
    .then_some(digits + 4)
}

/// One way to read the anchors: against the current text or an earlier own version.
enum Reading<'a> {
    Current,
    Earlier(&'a Base<'a>),
}

impl Reading<'_> {
    fn tags<'t>(&'t self, current: &'t [u16]) -> &'t [u16] {
        match self {
            Self::Current => current,
            Self::Earlier(base) => base.tags,
        }
    }
}

/// The placement of the anchors: splices on the current text, or the index of the op whose
/// lines the session's own later edit changed.
type Placement = Result<Vec<Splice>, usize>;

fn resolve(
    ops: &[Op],
    old: &Lines<'_>,
    tags: &[u16],
    bases: &[Base<'_>],
) -> Result<(Vec<Splice>, Option<usize>), Rejection> {
    let mut readings = vec![Reading::Current];
    readings.extend(bases.iter().map(Reading::Earlier));
    let mut placed: Vec<(Vec<Splice>, Option<usize>)> = Vec::new();
    let mut stale: Option<(usize, &Base<'_>)> = None;
    for reading in &readings {
        if !fits(ops, reading.tags(tags)) {
            continue;
        }
        match place(ops, reading) {
            Ok(splices) => {
                let age = match reading {
                    Reading::Current => None,
                    Reading::Earlier(base) => Some(base.age),
                };
                if !placed.iter().any(|(s, _)| *s == splices) {
                    placed.push((splices, age));
                }
            }
            Err(op) => {
                if let (None, Reading::Earlier(base)) = (stale, reading) {
                    stale = Some((op, base));
                }
            }
        }
    }
    match placed.len() {
        1 => Ok(placed.swap_remove(0)),
        0 => Err(match stale {
            Some((op, base)) => stale_rejection(&ops[op], base),
            None => mismatch(ops, old, tags),
        }),
        _ => Err(ambiguous(&placed)),
    }
}

/// Whether every anchor's tag is the tag of the line it names in a version with `tags`.
fn fits(ops: &[Op], tags: &[u16]) -> bool {
    let named =
        |a: Anchor| a.line == 0 || (a.line <= tags.len() && Some(tags[a.line - 1]) == a.tag);
    ops.iter().all(|op| named(op.start) && named(op.end))
}

fn place(ops: &[Op], reading: &Reading<'_>) -> Placement {
    ops.iter()
        .enumerate()
        .map(|(index, op)| place_op(op, reading).ok_or(index))
        .collect()
}

fn place_op(op: &Op, reading: &Reading<'_>) -> Option<Splice> {
    let (first, last) = (
        op.start.line.saturating_sub(1),
        op.end.line.saturating_sub(1),
    );
    let line = |l: usize| match reading {
        Reading::Current => Some(l),
        Reading::Earlier(base) => base.line(l),
    };
    let (start, end) = match op.kind {
        Kind::Replace | Kind::Delete => {
            let (a, b) = match reading {
                Reading::Current => (first, last),
                Reading::Earlier(base) => base.range(first, last)?,
            };
            (a, b + 1)
        }
        Kind::InsertAfter if op.start.line == 0 => (0, 0),
        Kind::InsertAfter => {
            let at = line(first)? + 1;
            (at, at)
        }
        Kind::InsertBefore => {
            let at = line(first)?;
            (at, at)
        }
    };
    let lines = if op.kind == Kind::Delete {
        Vec::new()
    } else {
        op.lines.clone()
    };
    Some(Splice { start, end, lines })
}

fn mismatch(ops: &[Op], old: &Lines<'_>, tags: &[u16]) -> Rejection {
    let mut notes = Vec::new();
    let mut windows = Vec::new();
    let mut seen = Vec::new();
    for op in ops {
        for anchor in [op.start, op.end] {
            if anchor.line == 0 || seen.contains(&anchor) {
                continue;
            }
            seen.push(anchor);
            if let Some(note) = anchor_note(anchor, old, tags, &mut windows) {
                notes.push(note);
            }
        }
    }
    let message = format!(
        "Edit not applied: the anchors do not match the file, so nothing was changed. {} The \
         file's current lines around them follow; resend the edit with anchors copied from them \
         (or Read the file again).",
        notes.join(" ")
    );
    Rejection::new(Reason::Mismatch, message).showing(windows)
}

fn anchor_note(
    anchor: Anchor,
    old: &Lines<'_>,
    tags: &[u16],
    windows: &mut Vec<Window>,
) -> Option<String> {
    let line = anchor.line;
    if line > old.len() {
        windows.push(Window::new(
            old.len().saturating_sub(CONTEXT).max(1),
            old.len(),
        ));
        return Some(format!(
            "{} names line {line}, but the file has {} lines.",
            anchor.show(),
            old.len()
        ));
    }
    let actual = tags[line - 1];
    if Some(actual) == anchor.tag {
        return None;
    }
    windows.push(Window::around(line, CONTEXT, CONTEXT));
    let mut note = format!(
        "Line {line} now reads {} (tag {}), not the line tagged {}.",
        quote(old.text[line - 1]),
        letters(actual),
        anchor.tag.map_or_else(String::new, letters)
    );
    if let Some(near) = nearest(tags, line - 1, anchor.tag) {
        windows.push(Window::around(near + 1, 1, 1));
        note.push_str(&format!(" A line with that tag is at line {}.", near + 1));
    }
    Some(note)
}

fn nearest(tags: &[u16], from: usize, tag: Option<u16>) -> Option<usize> {
    let tag = tag?;
    (1..=NEARBY).find_map(|d| {
        [from.checked_sub(d), Some(from + d)]
            .into_iter()
            .flatten()
            .find(|&i| tags.get(i) == Some(&tag))
    })
}

fn stale_rejection(op: &Op, base: &Base<'_>) -> Rejection {
    let near = base.gap(op.start.line.saturating_sub(1)).unwrap_or(0) + 1;
    Rejection::new(
        Reason::Stale,
        format!(
            "Edit not applied: {} refers to the file as it was before your own last {} edit(s), \
             and those edits changed these lines since. Their current text follows; build the \
             edit on it.",
            op.start.show(),
            base.age
        ),
    )
    .showing(vec![Window::around(near, CONTEXT, CONTEXT + 4)])
}

fn ambiguous(placed: &[(Vec<Splice>, Option<usize>)]) -> Rejection {
    let windows = placed
        .iter()
        .filter_map(|(s, _)| s.first())
        .map(|s| Window::around(s.start + 1, CONTEXT, CONTEXT))
        .collect();
    Rejection::new(
        Reason::Ambiguous,
        "Edit not applied: the anchors fit the file both as it is now and as it was before your \
         last edit, at different lines. Read the lines you want to change again and use the \
         anchors that Read shows.",
    )
    .showing(windows)
}

fn conflict(conflict: &Conflict, ops: &[Op]) -> Rejection {
    match *conflict {
        Conflict::Overlap(a, b) => Rejection::new(
            Reason::Overlap,
            format!(
                "Edit not applied: edits[{a}] ({}) and edits[{b}] ({}) change overlapping lines. \
                 Merge them into one edit.",
                ops[a].start.show(),
                ops[b].start.show()
            ),
        ),
        Conflict::OutOfRange(i) => Rejection::new(
            Reason::OutOfRange,
            format!(
                "Edit not applied: edits[{i}] ({}) reaches past the end of the file.",
                ops[i].start.show()
            ),
        ),
    }
}

/// Doubts about an edit's boundaries worth a warning: the new text repeats the line right
/// before or after the replaced lines (a duplicated closing bracket, typically).
fn boundary_doubts(ops: &[Op], splices: &[Splice], old: &Lines<'_>) -> Vec<String> {
    let mut doubts = Vec::new();
    for (op, splice) in ops.iter().zip(splices) {
        if op.kind != Kind::Replace || splice.lines.is_empty() {
            continue;
        }
        let same = |a: &str, b: &str| !a.trim().is_empty() && a.trim() == b.trim();
        if let (Some(after), Some(last)) = (old.text.get(splice.end), splice.lines.last())
            && same(last, after)
            && !same(last, old.text[splice.end - 1])
        {
            doubts.push(format!(
                "The last line of {}'s text, {}, is also the line right after the replaced \
                 lines (line {}). Check the result for a duplicated line.",
                op.start.show(),
                quote(last),
                splice.end + 1
            ));
        }
        if let (Some(before), Some(first)) = (
            splice.start.checked_sub(1).and_then(|i| old.text.get(i)),
            splice.lines.first(),
        ) && same(first, before)
            && !same(first, old.text[splice.start])
        {
            doubts.push(format!(
                "The first line of {}'s text, {}, is also the line right before the replaced \
                 lines (line {}). Check the result for a duplicated line.",
                op.start.show(),
                quote(first),
                splice.start
            ));
        }
    }
    doubts
}

fn changed_windows(map: &crate::splice::LineMap) -> Vec<Window> {
    map.hunks
        .iter()
        .map(|h| {
            let first = h.new_start + 1;
            Window::new(first, first + h.new_len.max(1) - 1)
        })
        .collect()
}

fn summary(splices: &[Splice]) -> String {
    let (removed, added) = splices
        .iter()
        .fold((0, 0), |(r, a), s| (r + s.end - s.start, a + s.lines.len()));
    format!(
        "{} change(s): {removed} line(s) removed, {added} line(s) added.",
        splices.len()
    )
}
