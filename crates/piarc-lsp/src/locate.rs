//! Finding the position a query is about from what the model can name reliably: a 1-based line
//! and the symbol on it (`name`, or `name#2` for the second occurrence), or a 1-based column.
//! Models count columns poorly; names they copy from the text they read.

use crate::position::LineIndex;

/// Where a query points, as a byte offset into the document text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Target {
    /// The byte offset.
    pub offset: usize,
    /// Its 1-based line.
    pub line: u32,
    /// Its 1-based column, in characters.
    pub column: u32,
}

/// Resolves `line`, `symbol` and `column` against `text`.
///
/// - `symbol` with `line`: the symbol's occurrence on that line;
/// - `symbol` alone: its occurrence in the whole file;
/// - `column` with `line`: that column;
/// - `line` alone: the first non-blank character of the line.
///
/// Identifiers match as whole words (exact case first, then ignoring case); other text matches
/// as a substring.
///
/// # Errors
///
/// A message for the model naming what was not found.
pub fn target(
    text: &str,
    line: Option<u32>,
    symbol: Option<&str>,
    column: Option<u32>,
) -> Result<Target, String> {
    let index = LineIndex::new(text);
    let at = |offset: usize| {
        let (line, column) = index.user_position(offset);
        Target {
            offset,
            line,
            column,
        }
    };
    if let Some(symbol) = symbol.map(str::trim).filter(|s| !s.is_empty()) {
        let (name, nth) = occurrence(symbol);
        let (start, end) = match line {
            Some(l) => index
                .span(l.checked_sub(1).ok_or("line numbers start at 1")? as usize)
                .ok_or_else(|| {
                    format!(
                        "the file has {} lines; line {l} does not exist",
                        index.line_count()
                    )
                })?,
            None => (0, text.len()),
        };
        let found = find(&text[start..end], name, nth).ok_or_else(|| match line {
            Some(l) => format!("`{name}` does not occur{} on line {l}", nth_text(nth)),
            None => format!("`{name}` does not occur{} in the file", nth_text(nth)),
        })?;
        return Ok(at(start + found));
    }
    let line = line.ok_or("give `line` (with `symbol`) or `symbol` to say where to look")?;
    if let Some(column) = column {
        let offset = index.user_offset(line, column.max(1)).ok_or_else(|| {
            format!(
                "the file has {} lines; line {line} does not exist",
                index.line_count()
            )
        })?;
        return Ok(at(offset));
    }
    let (start, end) = index
        .span(line.checked_sub(1).ok_or("line numbers start at 1")? as usize)
        .ok_or_else(|| {
            format!(
                "the file has {} lines; line {line} does not exist",
                index.line_count()
            )
        })?;
    let content = &text[start..end];
    let blank = content.len() - content.trim_start().len();
    Ok(at(start + blank))
}

fn nth_text(nth: usize) -> String {
    if nth > 1 {
        format!(" {nth} times")
    } else {
        String::new()
    }
}

/// Splits `name#3` into the name and the occurrence (from 1). A trailing `#` without digits is
/// part of the name.
fn occurrence(symbol: &str) -> (&str, usize) {
    if let Some((name, n)) = symbol.rsplit_once('#')
        && !name.is_empty()
        && let Ok(n) = n.parse::<usize>()
        && n > 0
    {
        return (name, n);
    }
    (symbol, 1)
}

fn is_ident(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

/// The byte offset of the `nth` occurrence of `name` in `haystack`.
fn find(haystack: &str, name: &str, nth: usize) -> Option<usize> {
    let word = name.chars().all(is_ident);
    let matches = |exact: bool| -> Vec<usize> {
        let (hay, needle) = if exact {
            (haystack.to_owned(), name.to_owned())
        } else {
            (haystack.to_lowercase(), name.to_lowercase())
        };
        // Lower-casing can change byte lengths; only use the folded search when it does not.
        if !exact && hay.len() != haystack.len() {
            return Vec::new();
        }
        hay.match_indices(&needle)
            .map(|(i, _)| i)
            .filter(|&i| {
                !word
                    || (!haystack[..i].chars().next_back().is_some_and(is_ident)
                        && !haystack[i + needle.len()..]
                            .chars()
                            .next()
                            .is_some_and(is_ident))
            })
            .collect()
    };
    let exact = matches(true);
    let list = if exact.is_empty() {
        matches(false)
    } else {
        exact
    };
    list.get(nth - 1).copied()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SRC: &str = "fn foo_bar() {}\nfn foo() { foo_bar(); foo(); }\n  let x = Foo::new();\n";

    #[test]
    fn symbols_match_whole_words_on_their_line() {
        let t = target(SRC, Some(2), Some("foo"), None);
        assert_eq!(t.map(|t| (t.line, t.column)), Ok((2, 4)));
        let second = target(SRC, Some(2), Some("foo#2"), None);
        assert_eq!(second.map(|t| (t.line, t.column)), Ok((2, 23)));
        assert!(target(SRC, Some(2), Some("foo#3"), None).is_err());
        let anywhere = target(SRC, None, Some("foo_bar#2"), None);
        assert_eq!(anywhere.map(|t| (t.line, t.column)), Ok((2, 12)));
        let folded = target(SRC, Some(3), Some("foo"), None);
        assert_eq!(folded.map(|t| t.column), Ok(11));
        let path = target(SRC, Some(3), Some("Foo::new"), None);
        assert_eq!(path.map(|t| t.column), Ok(11));
    }

    #[test]
    fn lines_and_columns_without_a_symbol() {
        assert_eq!(target(SRC, Some(3), None, None).map(|t| t.column), Ok(3));
        assert_eq!(target(SRC, Some(1), None, Some(4)).map(|t| t.offset), Ok(3));
        assert!(target(SRC, Some(9), Some("x"), None).is_err());
        assert!(target(SRC, None, None, None).is_err());
        assert!(target(SRC, Some(0), None, None).is_err());
    }
}
