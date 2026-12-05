//! The patch format: `{ path, patch }`, where `patch` holds hunks of one file. A hunk starts
//! with `@@` (optionally `-12,3 +12,4` and, after a second `@@` or alone, text of a line above
//! the change that narrows the search) and has context lines (` `), removed lines (`-`) and
//! added lines (`+`). The `*** Begin Patch` / `*** Update File:` / `*** End Patch` envelope and
//! unified diff headers are accepted around it; `*** End of File` pins a hunk to the end.
//!
//! Each hunk's context and removed lines are looked up in order, after the previous hunk:
//! exactly, then ignoring trailing whitespace, then ignoring indentation, then also folding
//! Unicode punctuation and spaces. The first level with a match decides; more than one match
//! there is ambiguous unless the hunk's `-line` header picks one nearby. Context lines keep the
//! file's own text; only removed and added lines change. When indentation was ignored and the
//! file's lines are consistently indented more or less than the hunk's, added lines follow.

use serde_json::{Map, Value};
use unicode_normalization::UnicodeNormalization;

use crate::lines::Lines;
use crate::outcome::{Applied, Reason, Rejection, Window, quote};
use crate::splice::{Splice, apply};

/// Lines a `-line` header may be off and still pick one of several matches.
const HEADER_SLACK: usize = 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Mark {
    Keep,
    Remove,
    Add,
}

#[derive(Debug, Clone, Default)]
struct Hunk {
    locator: Option<String>,
    old_start: Option<usize>,
    lines: Vec<(Mark, String)>,
    at_end: bool,
}

impl Hunk {
    fn old(&self) -> Vec<&str> {
        self.lines
            .iter()
            .filter(|(m, _)| *m != Mark::Add)
            .map(|(_, t)| t.as_str())
            .collect()
    }

    fn changes(&self) -> bool {
        self.lines.iter().any(|(m, _)| *m != Mark::Keep)
    }
}

/// Applies a patch to `before` (the current text of the file `path` names).
///
/// # Errors
///
/// A [`Rejection`] when the patch is malformed, names another file or an unsupported
/// operation, a hunk is missing or ambiguous, or nothing changes.
pub fn apply_patch(input: &Map<String, Value>, before: &str) -> Result<Applied, Rejection> {
    let patch = input
        .get("patch")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("Edit not applied: `patch` must be the patch text."))?;
    let path = input
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let (hunks, mut warnings) = parse(patch, path)?;
    let old = Lines::split(before);
    let mut splices = Vec::new();
    let mut cursor = 0;
    for (index, hunk) in hunks.iter().enumerate() {
        let located = locate(hunk, index, hunks.len(), &old, cursor)?;
        if let Some(note) = located.note {
            warnings.push(note);
        }
        cursor = located.at + hunk.old().len();
        splices.extend(splices_of(hunk, located.at, located.indent.as_ref()));
    }
    let spliced = apply(&old, &splices).map_err(|_| {
        invalid("Edit not applied: the hunks overlap. Merge hunks that touch the same lines.")
    })?;
    if spliced.text == before {
        return Err(Rejection::new(
            Reason::NoChange,
            "Edit not applied: the patch leaves the file unchanged.",
        ));
    }
    let changed = spliced
        .map
        .hunks
        .iter()
        .map(|h| Window::new(h.new_start + 1, h.new_start + h.new_len.max(1)))
        .collect();
    Ok(Applied {
        summary: format!("{} hunk(s) applied.", hunks.len()),
        text: spliced.text,
        map: spliced.map,
        changed,
        warnings,
    })
}

fn invalid(message: impl Into<String>) -> Rejection {
    Rejection::new(Reason::Invalid, message)
}

fn unsupported(what: &str) -> Rejection {
    Rejection::new(
        Reason::Unsupported,
        format!(
            "Edit not applied: the patch {what}. Edit changes one existing file: create or \
             replace a whole file with Write, and remove or move files with a shell command."
        ),
    )
}

fn parse(patch: &str, path: &str) -> Result<(Vec<Hunk>, Vec<String>), Rejection> {
    let text = patch.replace("\r\n", "\n");
    let mut hunks: Vec<Hunk> = Vec::new();
    let mut current: Option<Hunk> = None;
    let mut files = 0;
    let mut loose = 0;
    for raw in text.split('\n') {
        if let Some(rest) = raw.strip_prefix("*** ") {
            match envelope(rest, path, &mut files)? {
                Envelope::Skip => continue,
                Envelope::Stop => break,
                Envelope::EndOfFile => {
                    current.get_or_insert_with(Hunk::default).at_end = true;
                    continue;
                }
            }
        }
        let started = current.as_ref().is_some_and(|h| !h.lines.is_empty()) || !hunks.is_empty();
        if !started && is_file_header(raw) {
            continue;
        }
        if let Some(header) = raw.strip_prefix("@@") {
            if let Some(done) = current.take().filter(|h| !h.lines.is_empty()) {
                hunks.push(done);
            }
            current = Some(hunk_header(header));
            continue;
        }
        let hunk = current.get_or_insert_with(Hunk::default);
        let line = match raw.chars().next() {
            Some(' ') => (Mark::Keep, raw[1..].to_owned()),
            Some('-') => (Mark::Remove, raw[1..].to_owned()),
            Some('+') => (Mark::Add, raw[1..].to_owned()),
            Some('\\') => continue,
            None => (Mark::Keep, String::new()),
            Some(_) => {
                loose += 1;
                (Mark::Keep, raw.to_owned())
            }
        };
        hunk.lines.push(line);
    }
    if let Some(done) = current.filter(|h| !h.lines.is_empty() || h.at_end) {
        hunks.push(done);
    }
    finish(hunks, loose)
}

fn finish(mut hunks: Vec<Hunk>, loose: usize) -> Result<(Vec<Hunk>, Vec<String>), Rejection> {
    for hunk in &mut hunks {
        // Blank lines after the last change are most often the patch's own trailing newlines.
        while hunk
            .lines
            .last()
            .is_some_and(|(m, t)| *m == Mark::Keep && t.is_empty())
            && hunk
                .lines
                .iter()
                .rev()
                .skip(1)
                .any(|(m, _)| *m != Mark::Keep)
        {
            hunk.lines.pop();
        }
    }
    hunks.retain(|h| !h.lines.is_empty());
    if hunks.is_empty() {
        return Err(invalid(
            "Edit not applied: the patch has no hunks. Write `@@`, then the lines with a leading \
             space (unchanged), `-` (removed) or `+` (added).",
        ));
    }
    if let Some(index) = hunks.iter().position(|h| !h.changes()) {
        return Err(invalid(format!(
            "Edit not applied: hunk {} has no `-` or `+` lines, so it changes nothing.",
            index + 1
        )));
    }
    let mut warnings = Vec::new();
    if loose > 0 {
        warnings.push(format!(
            "{loose} line(s) of the patch had no leading space, `-` or `+`; they were read as \
             unchanged context."
        ));
    }
    Ok((hunks, warnings))
}

enum Envelope {
    Skip,
    Stop,
    EndOfFile,
}

fn envelope(rest: &str, path: &str, files: &mut usize) -> Result<Envelope, Rejection> {
    if rest.starts_with("Begin Patch") {
        return Ok(Envelope::Skip);
    }
    if rest.starts_with("End Patch") {
        return Ok(Envelope::Stop);
    }
    if rest.starts_with("End of File") {
        return Ok(Envelope::EndOfFile);
    }
    if let Some(named) = rest.strip_prefix("Update File:") {
        *files += 1;
        if *files > 1 {
            return Err(invalid(
                "Edit not applied: the patch changes more than one file. Send one Edit call per \
                 file.",
            ));
        }
        if !same_file(named.trim(), path) {
            return Err(invalid(format!(
                "Edit not applied: the patch updates {}, but `path` is {path}. The Edit call \
                 changes the file `path` names.",
                named.trim()
            )));
        }
        return Ok(Envelope::Skip);
    }
    if rest.starts_with("Add File") {
        return Err(unsupported("adds a file"));
    }
    if rest.starts_with("Delete File") {
        return Err(unsupported("deletes a file"));
    }
    if rest.starts_with("Move to") {
        return Err(unsupported("moves a file"));
    }
    Ok(Envelope::Skip)
}

fn is_file_header(line: &str) -> bool {
    line.starts_with("--- ")
        || line.starts_with("+++ ")
        || line.starts_with("diff --git ")
        || line.starts_with("index ")
}

/// Whether the envelope's file and the call's `path` name the same file (separators, `./` and
/// `a/` prefixes aside; either may be relative to the other's directory).
fn same_file(named: &str, path: &str) -> bool {
    let norm = |p: &str| {
        let p = p.trim().replace('\\', "/");
        p.strip_prefix("./").unwrap_or(&p).to_owned()
    };
    let (a, b) = (norm(named), norm(path));
    if a.is_empty() || b.is_empty() || a == b {
        return true;
    }
    let tail = |long: &str, short: &str| long.ends_with(&format!("/{short}"));
    tail(&a, &b)
        || tail(&b, &a)
        || ["a/", "b/"]
            .iter()
            .any(|p| a.strip_prefix(p).is_some_and(|r| r == b || tail(&b, r)))
}

fn hunk_header(header: &str) -> Hunk {
    let mut hunk = Hunk::default();
    let trimmed = header.trim();
    let after = if let Some(numbers) = trimmed.strip_prefix('-') {
        let (spec, rest) = numbers.split_once(' ').unwrap_or((numbers, ""));
        hunk.old_start = spec.split(',').next().and_then(|n| n.parse().ok());
        rest.split_once("@@").map_or("", |(_, r)| r)
    } else {
        trimmed.strip_suffix("@@").unwrap_or(trimmed)
    };
    let locator = after.trim();
    if !locator.is_empty() {
        hunk.locator = Some(locator.to_owned());
    }
    hunk
}

/// How strictly lines are compared.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Level {
    Exact,
    TrailingSpace,
    Indentation,
    Punctuation,
}

const LEVELS: [Level; 4] = [
    Level::Exact,
    Level::TrailingSpace,
    Level::Indentation,
    Level::Punctuation,
];

fn same(level: Level, file: &str, hunk: &str) -> bool {
    match level {
        Level::Exact => file == hunk,
        Level::TrailingSpace => file.trim_end() == hunk.trim_end(),
        Level::Indentation => file.trim() == hunk.trim(),
        Level::Punctuation => fold(file.trim()) == fold(hunk.trim()),
    }
}

fn fold(text: &str) -> String {
    text.nfkc()
        .map(|c| match c {
            '\u{2018}'..='\u{201b}' | '\u{2032}' => '\'',
            '\u{201c}'..='\u{201f}' | '\u{2033}' => '"',
            '\u{2010}'..='\u{2015}' | '\u{2212}' => '-',
            '\u{00a0}' | '\u{2000}'..='\u{200a}' | '\u{202f}' | '\u{205f}' | '\u{3000}' => ' ',
            other => other,
        })
        .collect()
}

struct Located {
    at: usize,
    note: Option<String>,
    indent: Option<Indent>,
}

fn locate(
    hunk: &Hunk,
    index: usize,
    count: usize,
    old: &Lines<'_>,
    cursor: usize,
) -> Result<Located, Rejection> {
    let label = if count == 1 {
        "The hunk".to_owned()
    } else {
        format!("Hunk {}", index + 1)
    };
    let wanted = hunk.old();
    if wanted.is_empty() {
        return place_addition(hunk, &label, old, cursor);
    }
    let from = match &hunk.locator {
        Some(text) => find_locator(text, old, cursor).unwrap_or(cursor),
        None => cursor,
    };
    for level in LEVELS {
        let found = matches_at(level, &wanted, old, from, hunk.at_end);
        if found.is_empty() {
            continue;
        }
        let at = pick(&found, hunk, &label)?;
        let indent = (level >= Level::Indentation)
            .then(|| Indent::of(hunk, old, at))
            .flatten();
        return Ok(Located {
            at,
            note: level_note(level, &label, at),
            indent,
        });
    }
    Err(no_match(&label, &wanted, old, cursor, hunk))
}

fn place_addition(
    hunk: &Hunk,
    label: &str,
    old: &Lines<'_>,
    cursor: usize,
) -> Result<Located, Rejection> {
    let at = if old.is_empty() || hunk.at_end {
        Some(old.len())
    } else {
        hunk.locator
            .as_deref()
            .and_then(|text| find_locator(text, old, cursor))
            .map(|line| line + 1)
    };
    at.map(|at| Located {
        at,
        note: None,
        indent: None,
    })
    .ok_or_else(|| {
        invalid(format!(
            "Edit not applied: {label} only adds lines, so its place is unknown. Include two or \
             three unchanged lines around the change, each with a leading space."
        ))
    })
}

fn find_locator(text: &str, old: &Lines<'_>, from: usize) -> Option<usize> {
    let key = fold(text.trim());
    if key.is_empty() {
        return None;
    }
    (from..old.len()).find(|&i| fold(old.text[i].trim()).contains(&key))
}

fn matches_at(
    level: Level,
    wanted: &[&str],
    old: &Lines<'_>,
    from: usize,
    at_end: bool,
) -> Vec<usize> {
    let k = wanted.len();
    if k > old.len() {
        return Vec::new();
    }
    let last = old.len() - k;
    let starts: Box<dyn Iterator<Item = usize>> = if at_end {
        Box::new((last >= from).then_some(last).into_iter())
    } else {
        Box::new(from..=last)
    };
    starts
        .filter(|&p| {
            wanted
                .iter()
                .enumerate()
                .all(|(i, w)| same(level, old.text[p + i], w))
        })
        .collect()
}

fn pick(found: &[usize], hunk: &Hunk, label: &str) -> Result<usize, Rejection> {
    if let [only] = found {
        return Ok(*only);
    }
    if let Some(start) = hunk.old_start {
        let target = start.saturating_sub(1);
        let mut near: Vec<usize> = found
            .iter()
            .copied()
            .filter(|&p| p.abs_diff(target) <= HEADER_SLACK)
            .collect();
        near.sort_by_key(|&p| p.abs_diff(target));
        if let [best, rest @ ..] = near.as_slice()
            && rest
                .first()
                .is_none_or(|r| r.abs_diff(target) > best.abs_diff(target))
        {
            return Ok(*best);
        }
    }
    let lines: Vec<String> = found.iter().take(5).map(|p| (p + 1).to_string()).collect();
    Err(Rejection::new(
        Reason::AmbiguousMatch,
        format!(
            "Edit not applied: {label}'s unchanged and removed lines occur {} times (at lines \
             {}). Add unchanged lines above or below that occur only at the place you mean, or a \
             `@@` line naming a line just above it.",
            found.len(),
            lines.join(", ")
        ),
    )
    .showing(
        found
            .iter()
            .take(3)
            .map(|p| Window::around(p + 1, 1, 2))
            .collect(),
    ))
}

fn level_note(level: Level, label: &str, at: usize) -> Option<String> {
    let how = match level {
        Level::Exact => return None,
        Level::TrailingSpace => "ignoring trailing whitespace",
        Level::Indentation => "ignoring indentation",
        Level::Punctuation => "ignoring indentation, Unicode quotes, dashes and spaces",
    };
    Some(format!(
        "{label} matched the file at line {} only {how}; the file's own unchanged lines were kept.",
        at + 1
    ))
}

fn no_match(
    label: &str,
    wanted: &[&str],
    old: &Lines<'_>,
    cursor: usize,
    hunk: &Hunk,
) -> Rejection {
    if cursor > 0
        && LEVELS
            .iter()
            .any(|&l| !matches_at(l, wanted, old, 0, hunk.at_end).is_empty())
    {
        return Rejection::new(
            Reason::NoMatch,
            format!(
                "Edit not applied: {label} matches only above the previous hunk. Order the \
                 hunks from the top of the file down."
            ),
        );
    }
    let (best, run) = best_partial(wanted, old);
    let message = if run == 0 {
        format!(
            "Edit not applied: {label}'s lines are not in the file; its first unchanged or \
             removed line {} occurs nowhere. Read the file and copy the lines exactly.",
            quote(wanted[0])
        )
    } else {
        let line = best + run;
        let actual = old
            .text
            .get(line)
            .map_or_else(|| "the end of the file".to_owned(), |t| quote(t));
        format!(
            "Edit not applied: {label}'s lines differ from the file. Its first {run} line(s) match \
             at line {}, but then the file has {actual} at line {} where the hunk has {}. The \
             file's lines there follow.",
            best + 1,
            line + 1,
            quote(wanted[run])
        )
    };
    Rejection::new(Reason::NoMatch, message).showing(vec![Window::around(best + 1, 2, run + 4)])
}

/// The start with the longest run of matching lines (loosest comparison), and that run.
fn best_partial(wanted: &[&str], old: &Lines<'_>) -> (usize, usize) {
    let mut best = (0, 0);
    for p in 0..old.len() {
        let run = wanted
            .iter()
            .enumerate()
            .take_while(|(i, w)| {
                old.text
                    .get(p + i)
                    .is_some_and(|t| same(Level::Punctuation, t, w))
            })
            .count();
        if run > best.1 {
            best = (p, run);
        }
    }
    best
}

/// How the file's indentation relates to the hunk's, learned from the lines both have.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Indent {
    /// The file indents every line by this much more.
    Add(String),
    /// The file indents every line by this much less.
    Remove(String),
    /// The file indents with tabs where the hunk has this many spaces per tab.
    SpacesToTabs(usize),
    /// The file indents with this many spaces per tab of the hunk.
    TabsToSpaces(usize),
    /// Each indentation of the hunk stands for one of the file's (one entry per indentation).
    Table(Vec<(String, String)>),
}

impl Indent {
    fn of(hunk: &Hunk, old: &Lines<'_>, at: usize) -> Option<Self> {
        let pairs: Vec<(&str, &str)> = hunk
            .old()
            .iter()
            .enumerate()
            .map(|(i, wanted)| (old.text[at + i], *wanted))
            .filter(|(file, _)| !file.trim().is_empty())
            .map(|(file, wanted)| (leading(file), leading(wanted)))
            .collect();
        if pairs.iter().all(|(f, w)| f == w) {
            return None;
        }
        Self::shifted(&pairs)
            .or_else(|| Self::converted(&pairs))
            .or_else(|| Self::table(&pairs))
    }

    fn shifted(pairs: &[(&str, &str)]) -> Option<Self> {
        let mut found: Option<Self> = None;
        for (f, w) in pairs {
            let delta = match (f.strip_prefix(w), w.strip_prefix(f)) {
                (Some(extra), _) => Self::Add(extra.to_owned()),
                (None, Some(extra)) => Self::Remove(extra.to_owned()),
                (None, None) => return None,
            };
            if found.as_ref().is_some_and(|d| *d != delta) {
                return None;
            }
            found = Some(delta);
        }
        found
    }

    fn converted(pairs: &[(&str, &str)]) -> Option<Self> {
        let only = |s: &str, c: char| s.chars().all(|x| x == c);
        let ratio = |counts: &mut dyn Iterator<Item = (usize, usize)>| -> Option<usize> {
            let mut unit = None;
            for (units, chars) in counts {
                match (units, chars) {
                    (0, 0) => {}
                    (0, _) | (_, 0) => return None,
                    _ if chars % units != 0 => return None,
                    _ if unit.is_some_and(|u| u != chars / units) => return None,
                    _ => unit = Some(chars / units),
                }
            }
            unit
        };
        if pairs.iter().all(|(f, w)| only(f, '\t') && only(w, ' ')) {
            return ratio(&mut pairs.iter().map(|(f, w)| (f.len(), w.len())))
                .map(Self::SpacesToTabs);
        }
        if pairs.iter().all(|(f, w)| only(f, ' ') && only(w, '\t')) {
            return ratio(&mut pairs.iter().map(|(f, w)| (w.len(), f.len())))
                .map(Self::TabsToSpaces);
        }
        None
    }

    fn table(pairs: &[(&str, &str)]) -> Option<Self> {
        let mut table: Vec<(String, String)> = Vec::new();
        for (f, w) in pairs {
            match table.iter().find(|(hunk, _)| hunk == w) {
                Some((_, file)) if file != f => return None,
                Some(_) => {}
                None => table.push(((*w).to_owned(), (*f).to_owned())),
            }
        }
        Some(Self::Table(table))
    }

    fn apply(&self, line: &str) -> String {
        if line.trim().is_empty() {
            return line.to_owned();
        }
        let lead = leading(line);
        let body = &line[lead.len()..];
        match self {
            Self::Add(extra) => format!("{extra}{line}"),
            Self::Remove(extra) => line.strip_prefix(extra.as_str()).unwrap_or(line).to_owned(),
            Self::SpacesToTabs(unit) if lead.chars().all(|c| c == ' ') => format!(
                "{}{}{body}",
                "\t".repeat(lead.len() / unit),
                " ".repeat(lead.len() % unit)
            ),
            Self::TabsToSpaces(unit) if lead.chars().all(|c| c == '\t') => {
                format!("{}{body}", " ".repeat(lead.len() * unit))
            }
            Self::Table(table) => table
                .iter()
                .find(|(hunk, _)| hunk == lead)
                .map_or_else(|| line.to_owned(), |(_, file)| format!("{file}{body}")),
            Self::SpacesToTabs(_) | Self::TabsToSpaces(_) => line.to_owned(),
        }
    }
}

fn leading(line: &str) -> &str {
    &line[..line.len() - line.trim_start().len()]
}

fn splices_of(hunk: &Hunk, at: usize, indent: Option<&Indent>) -> Vec<Splice> {
    let mut splices = Vec::new();
    let mut run: Option<Splice> = None;
    let mut line = at;
    for (mark, text) in &hunk.lines {
        match mark {
            Mark::Keep => {
                splices.extend(run.take());
                line += 1;
            }
            Mark::Remove => {
                let open = run.get_or_insert_with(|| Splice {
                    start: line,
                    end: line,
                    lines: Vec::new(),
                });
                line += 1;
                open.end = line;
            }
            Mark::Add => {
                let open = run.get_or_insert_with(|| Splice {
                    start: line,
                    end: line,
                    lines: Vec::new(),
                });
                open.lines
                    .push(indent.map_or_else(|| text.clone(), |i| i.apply(text)));
            }
        }
    }
    splices.extend(run);
    splices
}
