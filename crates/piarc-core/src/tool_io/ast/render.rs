//! What the model reads: matches grouped by file with their lines and captures, rewrite
//! previews as before and after, and the notes that say what a result may miss.

use std::fmt::Write as _;

use piarc_ast::{Capture, RewriteError};

use super::scan::{FileResult, Scan, Stopped};

/// Lines shown of one match (or of one side of a replacement).
const MATCH_LINES: usize = 4;
/// Characters shown of a line.
const LINE_CHARS: usize = 200;
/// Characters shown of a capture.
const CAPTURE_CHARS: usize = 80;
/// Files named in one note.
const NOTE_FILES: usize = 8;

/// The page to show.
#[derive(Debug, Clone, Copy)]
pub(super) struct Page {
    pub offset: usize,
    pub limit: usize,
}

pub(super) const DEFAULT_LIMIT: usize = 50;
pub(super) const MAX_LIMIT: usize = 500;

impl Page {
    pub fn new(offset: Option<u64>, limit: Option<u64>) -> Self {
        let get = |v: Option<u64>| v.map(|v| usize::try_from(v).unwrap_or(usize::MAX));
        Self {
            offset: get(offset).unwrap_or(0),
            limit: get(limit).unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT),
        }
    }
}

fn plural(n: usize, one: &str, many: &str) -> String {
    if n == 1 {
        format!("1 {one}")
    } else {
        format!("{n} {many}")
    }
}

fn clip(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((cut, _)) => format!("{}…", &text[..cut]),
        None => text.to_owned(),
    }
}

/// What was searched: `412 files (TypeScript, Vue)`.
fn searched(scan: &Scan) -> String {
    let kinds: Vec<&str> = scan.kinds.iter().copied().collect();
    if kinds.is_empty() {
        plural(scan.parsed, "file", "files")
    } else {
        format!("{} ({})", plural(scan.parsed, "file", "files"), kinds.join(", "))
    }
}

/// `$URL = url · $OPTS = { … }`.
fn captures(list: &[Capture]) -> Option<String> {
    if list.is_empty() {
        return None;
    }
    let shown: Vec<String> = list
        .iter()
        .map(|c| {
            let first = c.text.lines().next().unwrap_or("");
            let more = if c.text.lines().nth(1).is_some() { " …" } else { "" };
            format!("${} = {}{more}", c.name, clip(first.trim(), CAPTURE_CHARS))
        })
        .collect();
    Some(shown.join(" · "))
}

/// Lines of code, the first after `head`, the others aligned under it.
fn block(out: &mut String, head: &str, lines: &[String], more: usize) {
    let pad = " ".repeat(head.chars().count());
    for (i, line) in lines.iter().enumerate() {
        let lead = if i == 0 { head } else { pad.as_str() };
        let _ = writeln!(out, "{lead}{}", clip(line, LINE_CHARS));
    }
    if lines.is_empty() {
        let _ = writeln!(out, "{head}");
    }
    if more > 0 {
        let _ = writeln!(out, "{pad}… ({} more)", plural(more, "line", "lines"));
    }
}

/// The lines of `text` to show, and how many more there are.
fn shown_lines(text: &str) -> (Vec<String>, usize) {
    let all: Vec<&str> = text.lines().collect();
    let shown = all.iter().take(MATCH_LINES).map(|l| (*l).to_owned()).collect();
    (shown, all.len().saturating_sub(MATCH_LINES))
}

/// The search result.
pub(super) fn search(scan: &Scan, page: Page) -> String {
    let total = scan.match_count();
    let mut out = String::new();
    let with_matches = scan.files.iter().filter(|f| !f.matches.is_empty()).count();
    if total == 0 {
        let _ = writeln!(out, "No matches (searched {}).", searched(scan));
    } else {
        let _ = writeln!(
            out,
            "{} in {} (searched {}).",
            plural(total, "match", "matches"),
            plural(with_matches, "file", "files"),
            searched(scan)
        );
    }
    let mut index = 0;
    let end = page.offset.saturating_add(page.limit);
    for file in &scan.files {
        let mut header = false;
        for (m, lines) in file.matches.iter().zip(&file.snippets) {
            index += 1;
            if index <= page.offset || index > end {
                continue;
            }
            if !header {
                let _ = writeln!(out, "{}", file.label);
                header = true;
            }
            let head = format!("  {}:{}  ", m.line, m.column);
            let (shown, more) = (lines.0.clone(), lines.1);
            block(&mut out, &head, &shown, more);
            if let Some(caps) = captures(&m.captures) {
                let _ = writeln!(out, "{}{caps}", " ".repeat(head.chars().count()));
            }
        }
    }
    if total > 0 {
        if page.offset >= total {
            let _ = writeln!(
                out,
                "There are only {}; offset {} is past the end.",
                plural(total, "match", "matches"),
                page.offset
            );
        } else if end < total || page.offset > 0 {
            let last = end.min(total);
            let next = if end < total {
                format!("; call again with offset {end} for more")
            } else {
                String::new()
            };
            let _ = writeln!(out, "Showing matches {}–{last} of {total}{next}.", page.offset + 1);
        }
    }
    notes(&mut out, scan, false);
    out.trim_end().to_owned()
}

/// The rewrite preview; `id` names exactly this change for `AstEdit`.
pub(super) fn preview(scan: &Scan, page: Page, id: Option<&str>) -> String {
    let (count, files, nested, unchanged) = rewrite_counts(scan);
    let refused = refused(scan);
    let mut out = String::new();
    if count == 0 {
        let _ = writeln!(
            out,
            "No code would change (searched {}).{}",
            searched(scan),
            if unchanged > 0 {
                format!(
                    " {} already in the rewritten form.",
                    plural(unchanged, "match is", "matches are")
                )
            } else {
                String::new()
            }
        );
    } else {
        let _ = writeln!(
            out,
            "Preview: {} in {} (searched {}). Nothing was written.",
            plural(count, "replacement", "replacements"),
            plural(files, "file", "files"),
            searched(scan)
        );
    }
    if !refused.is_empty() {
        let _ = writeln!(
            out,
            "AstEdit would refuse this change, because of these files (narrow `path` or `glob` to leave them out, or fix them first):"
        );
        for line in refused.iter().take(20) {
            let _ = writeln!(out, "  {line}");
        }
        if refused.len() > 20 {
            let _ = writeln!(out, "  … and {} more", refused.len() - 20);
        }
    } else if let Some(id) = id {
        let _ = writeln!(
            out,
            "To write exactly this change, call AstEdit with the same pattern, rewrite and scope and previewId \"{id}\"."
        );
    }
    let mut index = 0;
    let end = page.offset.saturating_add(page.limit);
    for file in &scan.files {
        let Some(Ok(rewritten)) = &file.rewrite else {
            continue;
        };
        let mut header = false;
        for r in &rewritten.replacements {
            index += 1;
            if index <= page.offset || index > end {
                continue;
            }
            if !header {
                let _ = writeln!(out, "{}", file.label);
                header = true;
            }
            let head = format!("  {}:{}  ", r.line, r.column);
            let pad = " ".repeat(head.chars().count());
            let (before, more_before) = shown_lines(&r.before);
            let (after, more_after) = shown_lines(&r.after);
            block(&mut out, &format!("{head}- "), &before, more_before);
            block(&mut out, &format!("{pad}+ "), &after, more_after);
        }
    }
    if count > 0 && (end < count || page.offset > 0) {
        if page.offset >= count {
            let _ = writeln!(out, "Offset {} is past the last replacement.", page.offset);
        } else {
            let next = if end < count {
                format!("; call again with offset {end} for more")
            } else {
                String::new()
            };
            let _ = writeln!(
                out,
                "Showing replacements {}–{} of {count}{next}.",
                page.offset + 1,
                end.min(count)
            );
        }
    }
    if nested > 0 {
        let _ = writeln!(
            out,
            "{} inside other matches would be left as they are (their outer match is rewritten); run the edit again afterwards to rewrite them.",
            plural(nested, "match", "matches")
        );
    }
    notes(&mut out, scan, true);
    out.trim_end().to_owned()
}

/// Replacements, files changed, nested matches and matches already rewritten.
pub(super) fn rewrite_counts(scan: &Scan) -> (usize, usize, usize, usize) {
    let mut totals = (0, 0, 0, 0);
    for file in &scan.files {
        if let Some(Ok(r)) = &file.rewrite {
            totals.0 += r.replacements.len();
            totals.1 += usize::from(!r.replacements.is_empty());
            totals.2 += r.nested;
            totals.3 += r.unchanged;
        }
    }
    totals
}

/// The files a rewrite cannot change, one line each.
pub(super) fn refused(scan: &Scan) -> Vec<String> {
    scan.files
        .iter()
        .filter_map(|file| match &file.rewrite {
            Some(Err(RewriteError::SourceSyntax { line, column })) => Some(format!(
                "{}:{line}:{column}: syntax error in the file; it has matches, and a broken tree may misplace them",
                file.label
            )),
            Some(Err(RewriteError::ResultSyntax { line, column, text })) => Some(format!(
                "{}:{line}:{column}: the rewritten code does not parse: `{}`",
                file.label,
                clip(text.trim(), LINE_CHARS)
            )),
            _ => None,
        })
        .collect()
}

/// What the result may miss.
fn notes(out: &mut String, scan: &Scan, rewriting: bool) {
    let broken: Vec<&FileResult> = scan
        .files
        .iter()
        .filter(|f| f.syntax.is_some() && !matches!(f.rewrite, Some(Err(_))))
        .collect();
    if !broken.is_empty() {
        let named: Vec<String> = broken
            .iter()
            .take(NOTE_FILES)
            .filter_map(|f| f.syntax.map(|(l, c)| format!("{}:{l}:{c}", f.label)))
            .collect();
        let more = broken.len().saturating_sub(NOTE_FILES);
        let _ = writeln!(
            out,
            "{} syntax errors; code inside the broken parts may be missed{}: {}{}",
            plural(broken.len(), "file has", "files have"),
            if rewriting { "" } else { " or misread" },
            named.join(", "),
            if more > 0 { format!(" (+{more} more)") } else { String::new() }
        );
    }
    for (lang, why) in &scan.not_compiled {
        let _ = writeln!(out, "{} files were not searched: {why}", lang.title());
    }
    if !scan.skipped_blocks.is_empty() {
        let langs: Vec<&str> = scan.skipped_blocks.iter().map(String::as_str).collect();
        let _ = writeln!(
            out,
            "Vue script blocks in {} were not searched (no grammar).",
            langs.join(", ")
        );
    }
    if !scan.too_large.is_empty() {
        let named: Vec<&str> = scan.too_large.iter().take(NOTE_FILES).map(String::as_str).collect();
        let _ = writeln!(
            out,
            "{} over 4 MiB not searched: {}{}",
            plural(scan.too_large.len(), "file", "files"),
            named.join(", "),
            if scan.too_large.len() > NOTE_FILES { " …" } else { "" }
        );
    }
    if scan.denied > 0 {
        let _ = writeln!(
            out,
            "{} left out by Read deny rules.",
            plural(scan.denied, "file", "files")
        );
    }
    if scan.unreadable > 0 {
        let _ = writeln!(
            out,
            "{} could not be read.",
            plural(scan.unreadable, "file", "files")
        );
    }
    match scan.stopped {
        Some(Stopped::Files) => {
            let _ = writeln!(
                out,
                "Stopped after {} files: narrow `path`, `glob` or `lang`.",
                scan.parsed
            );
        }
        Some(Stopped::Matches) => {
            let _ = writeln!(
                out,
                "Stopped after {} matches: the counts are lower bounds. Make the pattern more specific or narrow the scope.",
                scan.match_count()
            );
        }
        Some(Stopped::Cancelled) => {
            let _ = writeln!(out, "The search was cancelled; the results are partial.");
        }
        None => {}
    }
}
