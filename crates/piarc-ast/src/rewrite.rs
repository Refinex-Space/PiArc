//! Rewriting a query's matches in one file, checked by parsing the result.
//!
//! - Every match becomes the template with the match's captures; a match inside another match
//!   is left alone (its outer match replaces the code it is in) and counted, so a second run
//!   can rewrite it.
//! - A part of the file with matches must parse without errors: a broken tree may place a
//!   match wrongly, so such a file is not rewritten ([`RewriteError::SourceSyntax`]).
//! - The rewritten part is parsed again; any error refuses the whole file
//!   ([`RewriteError::ResultSyntax`]), so a rewrite never leaves code that does not parse.
//! - Inserted line breaks follow the file: `\r\n` in a file that mostly uses it.

use ast_grep_core::AstGrep;
use ast_grep_core::tree_sitter::StrDoc;

use crate::lang::{FileKind, Lang, Selection};
use crate::query::Query;
use crate::search::{self, Capture};
use crate::syntax;
use crate::text::{LineIndex, to_crlf, uses_crlf};

/// One replaced match.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Replacement {
    /// Where the match was, in the file before the rewrite (from 1; columns in characters).
    pub line: usize,
    pub column: usize,
    /// The matched code and what replaced it.
    pub before: String,
    pub after: String,
    pub captures: Vec<Capture>,
}

/// A file's rewrite.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Rewritten {
    /// The new text (the same as before when nothing changed).
    pub text: String,
    /// The replacements that change the text, in document order.
    pub replacements: Vec<Replacement>,
    /// Matches whose template gives back the same code.
    pub unchanged: usize,
    /// Matches inside another match, left as they were.
    pub nested: usize,
    /// Languages whose pattern or template did not compile, with the reason.
    pub not_compiled: Vec<(Lang, String)>,
    /// Line and column of the first syntax error in a part without matches (a part with
    /// matches and an error is refused instead): matches in the broken code may be missed.
    pub syntax: Option<(usize, usize)>,
}

/// Why a file cannot be rewritten.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum RewriteError {
    /// The file has a syntax error in a part with matches.
    #[error("the file has a syntax error at line {line}, column {column}")]
    SourceSyntax { line: usize, column: usize },
    /// The rewritten code does not parse.
    #[error("the rewritten code does not parse: syntax error at line {line}, column {column}")]
    ResultSyntax {
        line: usize,
        column: usize,
        /// The new text of that line.
        text: String,
    },
}

/// An edit of one region, with offsets in the region.
struct Planned {
    start: usize,
    end: usize,
    inserted: String,
}

/// Rewrites the matches of `query` in `text` (a file of `kind`) with `template`.
///
/// # Errors
///
/// A part of the file with matches has syntax errors, or the result does not parse.
pub fn rewrite(
    text: &str,
    kind: FileKind,
    selection: Selection,
    query: &Query,
    template: &str,
) -> Result<Rewritten, RewriteError> {
    let index = LineIndex::new(text);
    let crlf = uses_crlf(text);
    let (regions, _) = search::regions(text, kind, selection);
    let mut out = Rewritten::default();
    // Each region's new text, applied from the last region back so offsets stay valid.
    let mut changed: Vec<(usize, usize, String)> = Vec::new();
    for region in regions {
        let fix = match query.template(region.lang, template) {
            Ok(fix) => fix,
            Err(reason) => {
                if !out.not_compiled.iter().any(|(l, _)| *l == region.lang) {
                    out.not_compiled.push((region.lang, reason));
                }
                continue;
            }
        };
        let Ok(pattern) = query.compile(region.lang) else {
            continue;
        };
        let source = text.get(region.start..region.end).unwrap_or("");
        let Ok(root) = AstGrep::<StrDoc<Lang>>::try_new(source, region.lang) else {
            let (line, column) = index.position(region.start);
            return Err(RewriteError::SourceSyntax { line, column });
        };
        let mut edits: Vec<Planned> = Vec::new();
        let mut last_end = 0;
        let mut any = false;
        for matched in root.root().find_all(pattern) {
            any = true;
            let range = matched.range();
            if range.start < last_end {
                out.nested += 1;
                continue;
            }
            let edit = matched.make_edit(pattern, &fix);
            let replaced = edit.position..edit.position + edit.deleted_length;
            last_end = last_end.max(replaced.end).max(range.end);
            let inserted = String::from_utf8_lossy(&edit.inserted_text).into_owned();
            let inserted = if crlf { to_crlf(&inserted) } else { inserted };
            let before = source.get(replaced.clone()).unwrap_or("");
            if before == inserted {
                out.unchanged += 1;
                continue;
            }
            let (line, column) = index.position(region.start + replaced.start);
            out.replacements.push(Replacement {
                line,
                column,
                before: before.to_owned(),
                after: inserted.clone(),
                captures: search::captures(query, matched.get_env(), source),
            });
            edits.push(Planned {
                start: replaced.start,
                end: replaced.end,
                inserted,
            });
        }
        if let Some(at) = syntax::first_error(root.root().get_inner_node(), true) {
            let (line, column) = index.position(region.start + at);
            if any {
                return Err(RewriteError::SourceSyntax { line, column });
            }
            out.syntax.get_or_insert((line, column));
        }
        if edits.is_empty() {
            continue;
        }
        let mut new_source = source.to_owned();
        for edit in edits.iter().rev() {
            new_source.replace_range(edit.start..edit.end, &edit.inserted);
        }
        check_result(text, region.start, region.end, &new_source, region.lang)?;
        changed.push((region.start, region.end, new_source));
    }
    let mut new_text = text.to_owned();
    for (start, end, replacement) in changed.iter().rev() {
        new_text.replace_range(*start..*end, replacement);
    }
    out.text = new_text;
    Ok(out)
}

/// Parses a region's new text; an error is reported at its place in the new file.
fn check_result(
    text: &str,
    start: usize,
    end: usize,
    new_source: &str,
    lang: Lang,
) -> Result<(), RewriteError> {
    let parsed = AstGrep::<StrDoc<Lang>>::try_new(new_source, lang).ok();
    let error = match &parsed {
        Some(root) => syntax::first_error(root.root().get_inner_node(), true),
        None => Some(0),
    };
    let Some(at) = error else {
        return Ok(());
    };
    // Positions in the new file: the text before the region is unchanged.
    let mut new_file = String::with_capacity(text.len());
    new_file.push_str(text.get(..start).unwrap_or(""));
    new_file.push_str(new_source);
    new_file.push_str(text.get(end..).unwrap_or(""));
    let index = LineIndex::new(&new_file);
    let (line, column) = index.position(start + at);
    Err(RewriteError::ResultSyntax {
        line,
        column,
        text: index.line(line).to_owned(),
    })
}

