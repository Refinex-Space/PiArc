//! Splices: the one form every edit format resolves to. A splice replaces the lines
//! `start..end` (0-based, `end` exclusive; `start == end` inserts before `start`) of the text
//! the call was resolved against with new lines. Applying a set of splices keeps every
//! untouched line byte for byte (its own line break included) and gives the new lines the break
//! of the line they replace or follow; a text that ended without a final line break still does.
//! The [`LineMap`] of the change maps old line numbers to new ones for the own-edit history.

use crate::lines::Lines;

/// One replacement of whole lines.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Splice {
    /// First replaced line (0-based).
    pub start: usize,
    /// One past the last replaced line; equal to `start` for an insertion.
    pub end: usize,
    /// The new lines, without breaks.
    pub lines: Vec<String>,
}

impl Splice {
    /// Whether the splice only inserts.
    #[must_use]
    pub fn is_insertion(&self) -> bool {
        self.start == self.end
    }
}

/// One changed region of a transition, 0-based.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Hunk {
    /// First old line of the region.
    pub old_start: usize,
    /// Old lines in the region (0 for an insertion).
    pub old_len: usize,
    /// First new line of the region.
    pub new_start: usize,
    /// New lines in the region (0 for a deletion).
    pub new_len: usize,
}

/// How the lines of one version map to the next.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LineMap {
    /// The changed regions in order; lines outside them are unchanged and shift.
    pub hunks: Vec<Hunk>,
}

impl LineMap {
    /// The new position of old line `line`, or `None` when the change replaced or removed it.
    #[must_use]
    pub fn line(&self, line: usize) -> Option<usize> {
        let mut shift: isize = 0;
        for hunk in &self.hunks {
            if line < hunk.old_start {
                break;
            }
            if line < hunk.old_start + hunk.old_len {
                return None;
            }
            shift += signed(hunk.new_len) - signed(hunk.old_len);
        }
        usize::try_from(signed(line) + shift).ok()
    }

    /// The new position of the old lines `first..=last` when none of them changed and nothing
    /// was inserted between them.
    #[must_use]
    pub fn range(&self, first: usize, last: usize) -> Option<(usize, usize)> {
        let touched = self.hunks.iter().any(|h| {
            if h.old_len == 0 {
                h.old_start > first && h.old_start <= last
            } else {
                h.old_start <= last && h.old_start + h.old_len > first
            }
        });
        if touched {
            return None;
        }
        Some((self.line(first)?, self.line(last)?))
    }

    /// The position a gap (insertion point before old line `gap`, `gap == len` for the end)
    /// moves to; `None` when the change replaced lines on both sides of it.
    #[must_use]
    pub fn gap(&self, gap: usize) -> Option<usize> {
        let mut shift: isize = 0;
        for hunk in &self.hunks {
            if gap <= hunk.old_start {
                break;
            }
            if gap > hunk.old_start && gap < hunk.old_start + hunk.old_len {
                return None;
            }
            shift += signed(hunk.new_len) - signed(hunk.old_len);
        }
        usize::try_from(signed(gap) + shift).ok()
    }
}

fn signed(n: usize) -> isize {
    isize::try_from(n).unwrap_or(isize::MAX)
}

/// The result of applying splices.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Spliced {
    /// The new text.
    pub text: String,
    /// The transition from the old lines to the new ones.
    pub map: LineMap,
}

/// Why a set of splices cannot be applied together.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Conflict {
    /// Two splices change overlapping lines (indices into the input).
    Overlap(usize, usize),
    /// A splice reaches past the end of the text (index into the input).
    OutOfRange(usize),
}

/// Applies `splices` (any order; insertions at one point keep their input order) to `old`.
///
/// # Errors
///
/// [`Conflict`] when splices overlap or reach past the end.
pub fn apply(old: &Lines<'_>, splices: &[Splice]) -> Result<Spliced, Conflict> {
    let order = ordered(old, splices)?;
    let fallback = old.dominant_break();
    let mut out: Vec<(String, &str)> = Vec::with_capacity(old.len());
    let mut hunks = Vec::new();
    let mut cursor = 0;
    for index in order {
        let splice = &splices[index];
        for line in cursor..splice.start {
            out.push((old.text[line].to_owned(), old.breaks[line]));
        }
        let ending = break_for(old, splice, fallback);
        hunks.push(Hunk {
            old_start: splice.start,
            old_len: splice.end - splice.start,
            new_start: out.len(),
            new_len: splice.lines.len(),
        });
        out.extend(splice.lines.iter().map(|l| (l.clone(), ending)));
        cursor = cursor.max(splice.end);
    }
    for line in cursor..old.len() {
        out.push((old.text[line].to_owned(), old.breaks[line]));
    }
    Ok(Spliced {
        text: join(&mut out, old, fallback),
        map: LineMap {
            hunks: merged(hunks),
        },
    })
}

/// The splice indices in application order, checked.
fn ordered(old: &Lines<'_>, splices: &[Splice]) -> Result<Vec<usize>, Conflict> {
    for (i, s) in splices.iter().enumerate() {
        if s.start > s.end || s.end > old.len() {
            return Err(Conflict::OutOfRange(i));
        }
    }
    let mut order: Vec<usize> = (0..splices.len()).collect();
    // At one point, insertions come before the replacement that starts there; ties keep the
    // input order (stable sort).
    order.sort_by_key(|&i| (splices[i].start, !splices[i].is_insertion()));
    for pair in order.windows(2) {
        let (a, b) = (&splices[pair[0]], &splices[pair[1]]);
        let overlaps = if a.is_insertion() {
            b.start < a.start
        } else {
            b.start < a.end
        };
        if overlaps {
            return Err(Conflict::Overlap(
                pair[0].min(pair[1]),
                pair[0].max(pair[1]),
            ));
        }
    }
    Ok(order)
}

/// The line break of a splice's new lines: the first replaced line's, else the preceding
/// line's, else the following line's; a missing final break counts as the text's usual one.
fn break_for<'a>(old: &Lines<'a>, splice: &Splice, fallback: &'static str) -> &'a str {
    let from = if splice.is_insertion() {
        splice
            .start
            .checked_sub(1)
            .or((splice.start < old.len()).then_some(splice.start))
    } else {
        Some(splice.start)
    };
    match from.map(|line| old.breaks[line]) {
        Some(b) if !b.is_empty() => b,
        _ => fallback,
    }
}

/// Joins the new lines: every line but the last ends with its break; the last ends with one
/// unless the old text ended without one.
fn join(out: &mut [(String, &str)], old: &Lines<'_>, fallback: &str) -> String {
    let keep_open = old.ends_without_break();
    let count = out.len();
    let mut text = String::new();
    for (i, (line, ending)) in out.iter_mut().enumerate() {
        text.push_str(line);
        let last = i + 1 == count;
        if last && keep_open {
            break;
        }
        text.push_str(if ending.is_empty() { fallback } else { ending });
    }
    text
}

fn merged(hunks: Vec<Hunk>) -> Vec<Hunk> {
    let mut out: Vec<Hunk> = Vec::with_capacity(hunks.len());
    for hunk in hunks {
        match out.last_mut() {
            Some(prev)
                if prev.old_start + prev.old_len == hunk.old_start
                    && prev.new_start + prev.new_len == hunk.new_start =>
            {
                prev.old_len += hunk.old_len;
                prev.new_len += hunk.new_len;
            }
            _ => out.push(hunk),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn splice(start: usize, end: usize, lines: &[&str]) -> Splice {
        Splice {
            start,
            end,
            lines: lines.iter().map(|s| (*s).to_owned()).collect(),
        }
    }

    #[test]
    fn keeps_untouched_breaks_and_the_missing_final_break() {
        let old = Lines::split("a\r\nb\nc");
        let done = apply(&old, &[splice(1, 2, &["B", "B2"])]).unwrap_or_else(|e| panic!("{e:?}"));
        assert_eq!(done.text, "a\r\nB\nB2\nc");
        let done = apply(&old, &[splice(2, 3, &["C", "D"])]).unwrap_or_else(|e| panic!("{e:?}"));
        assert_eq!(done.text, "a\r\nb\nC\nD");
        let done = apply(&old, &[splice(3, 3, &["d"])]).unwrap_or_else(|e| panic!("{e:?}"));
        // A tie between CRLF and LF breaks counts as LF.
        assert_eq!(done.text, "a\r\nb\nc\nd");
    }

    #[test]
    fn crlf_lines_get_crlf_and_insertions_keep_input_order() {
        let old = Lines::split("a\r\nb\r\n");
        let done = apply(&old, &[splice(1, 1, &["x"]), splice(1, 1, &["y"])])
            .unwrap_or_else(|e| panic!("{e:?}"));
        assert_eq!(done.text, "a\r\nx\r\ny\r\nb\r\n");
        assert_eq!(done.map.line(1), Some(3));
        assert_eq!(done.map.line(0), Some(0));
    }

    #[test]
    fn deleting_everything_leaves_an_empty_text_and_empty_files_take_inserts() {
        let old = Lines::split("a\nb\n");
        let done = apply(&old, &[splice(0, 2, &[])]).unwrap_or_else(|e| panic!("{e:?}"));
        assert_eq!(done.text, "");
        let empty = Lines::split("");
        let done = apply(&empty, &[splice(0, 0, &["x", "y"])]).unwrap_or_else(|e| panic!("{e:?}"));
        assert_eq!(done.text, "x\ny\n");
    }

    #[test]
    fn overlaps_and_ranges_are_refused() {
        let old = Lines::split("a\nb\nc\n");
        assert_eq!(
            apply(&old, &[splice(0, 2, &["x"]), splice(1, 3, &["y"])]),
            Err(Conflict::Overlap(0, 1))
        );
        assert_eq!(
            apply(&old, &[splice(0, 2, &["x"]), splice(1, 1, &["y"])]),
            Err(Conflict::Overlap(0, 1))
        );
        assert_eq!(
            apply(&old, &[splice(2, 4, &[])]),
            Err(Conflict::OutOfRange(0))
        );
        assert!(apply(&old, &[splice(0, 1, &["x"]), splice(1, 1, &["y"])]).is_ok());
    }

    #[test]
    fn line_maps_follow_shifts_and_refuse_changed_lines() {
        let map = LineMap {
            hunks: vec![Hunk {
                old_start: 2,
                old_len: 1,
                new_start: 2,
                new_len: 3,
            }],
        };
        assert_eq!(map.line(1), Some(1));
        assert_eq!(map.line(2), None);
        assert_eq!(map.line(5), Some(7));
        assert_eq!(map.range(3, 5), Some((5, 7)));
        assert_eq!(map.range(1, 3), None);
        assert_eq!(map.gap(2), Some(2));
        assert_eq!(map.gap(3), Some(5));
        let insert = LineMap {
            hunks: vec![Hunk {
                old_start: 2,
                old_len: 0,
                new_start: 2,
                new_len: 1,
            }],
        };
        assert_eq!(insert.range(1, 2), None);
        assert_eq!(insert.range(2, 3), Some((3, 4)));
    }
}
