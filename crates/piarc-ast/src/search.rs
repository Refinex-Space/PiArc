//! Finding a query's matches in one file.

use ast_grep_core::meta_var::{MetaVarEnv, MetaVariable};
use ast_grep_core::tree_sitter::StrDoc;
use ast_grep_core::AstGrep;

use crate::lang::{FileKind, Lang, Selection};
use crate::query::Query;
use crate::syntax;
use crate::text::LineIndex;
use crate::vue::{self, Region};

/// A capture's text is kept up to this many bytes.
const MAX_CAPTURE_BYTES: usize = 2048;

/// A metavariable's value in one match.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Capture {
    /// The name without its sigil (`ARGS` for `$$$ARGS`).
    pub name: String,
    /// The code it matched; several nodes keep the text between them (`a, b`).
    pub text: String,
}

/// One match: where it is and what its metavariables captured.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Match {
    /// Byte offsets in the file's text.
    pub start: usize,
    pub end: usize,
    /// Line and column (from 1, columns in characters) of the start and the end.
    pub line: usize,
    pub column: usize,
    pub end_line: usize,
    pub end_column: usize,
    /// In the order the pattern names them.
    pub captures: Vec<Capture>,
    /// The match is inside a syntax error or contains one: the parser may have misread it.
    pub in_error: bool,
}

/// What a search of one file found.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FileSearch {
    /// In document order.
    pub matches: Vec<Match>,
    /// More matches than the cap: the rest were not collected.
    pub capped: bool,
    /// Line and column of the first syntax error in a searched part of the file.
    pub syntax: Option<(usize, usize)>,
    /// Languages whose pattern did not compile, so their part of the file was not searched.
    pub not_compiled: Vec<Lang>,
    /// Vue script blocks in a language without a grammar (`coffee`).
    pub skipped_blocks: Vec<String>,
}

/// The parts of a file to parse, each with its language.
pub(crate) fn regions(text: &str, kind: FileKind, selection: Selection) -> (Vec<Region>, Vec<String>) {
    match kind {
        FileKind::Plain(lang) => (
            vec![Region {
                start: 0,
                end: text.len(),
                lang,
            }],
            Vec::new(),
        ),
        FileKind::Vue => {
            let blocks = vue::script_blocks(text);
            let regions = blocks
                .regions
                .into_iter()
                .filter(|r| selection.takes_block(r.lang))
                .collect();
            (regions, blocks.skipped)
        }
    }
}

/// Searches `text` (a file of `kind`) for `query`, collecting at most `cap` matches.
#[must_use]
pub fn search(text: &str, kind: FileKind, selection: Selection, query: &Query, cap: usize) -> FileSearch {
    let index = LineIndex::new(text);
    let (regions, skipped_blocks) = regions(text, kind, selection);
    let mut found = FileSearch {
        skipped_blocks,
        ..FileSearch::default()
    };
    for region in regions {
        let Ok(pattern) = query.compile(region.lang) else {
            if !found.not_compiled.contains(&region.lang) {
                found.not_compiled.push(region.lang);
            }
            continue;
        };
        let source = text.get(region.start..region.end).unwrap_or("");
        let Ok(root) = AstGrep::<StrDoc<Lang>>::try_new(source, region.lang) else {
            found.syntax.get_or_insert(index.position(region.start));
            continue;
        };
        if let Some(at) = syntax::first_error(root.root().get_inner_node(), true) {
            found.syntax.get_or_insert(index.position(region.start + at));
        }
        for matched in root.root().find_all(pattern) {
            if found.matches.len() >= cap {
                found.capped = true;
                break;
            }
            let range = matched.range();
            let (start, end) = (region.start + range.start, region.start + range.end);
            let (line, column) = index.position(start);
            let (end_line, end_column) = index.position(end);
            found.matches.push(Match {
                start,
                end,
                line,
                column,
                end_line,
                end_column,
                captures: captures(query, matched.get_env(), source),
                in_error: syntax::touches_error(matched.get_node().get_inner_node()),
            });
        }
    }
    found
}

/// The named captures of a match, in pattern order.
pub(crate) fn captures(query: &Query, env: &MetaVarEnv<'_, StrDoc<Lang>>, source: &str) -> Vec<Capture> {
    let mut out: Vec<Capture> = env
        .get_matched_variables()
        .filter_map(|var| match var {
            MetaVariable::Capture(name, _) => {
                let text = env.get_match(&name).map(|n| n.text().into_owned())?;
                Some(Capture { name, text })
            }
            MetaVariable::MultiCapture(name) => {
                let nodes = env.get_multiple_matches(&name);
                let text = match (nodes.first(), nodes.last()) {
                    (Some(first), Some(last)) => source
                        .get(first.range().start..last.range().end)
                        .unwrap_or("")
                        .to_owned(),
                    _ => String::new(),
                };
                Some(Capture { name, text })
            }
            MetaVariable::Dropped(_) | MetaVariable::Multiple => None,
        })
        .collect();
    for capture in &mut out {
        if capture.text.len() > MAX_CAPTURE_BYTES {
            let mut cut = MAX_CAPTURE_BYTES;
            while !capture.text.is_char_boundary(cut) {
                cut -= 1;
            }
            capture.text.truncate(cut);
            capture.text.push('…');
        }
    }
    out.sort_by_key(|c| (query.capture_rank(&c.name), c.name.clone()));
    out
}

