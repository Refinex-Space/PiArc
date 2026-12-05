//! What an edit call produces: the new text with its line map and the changed regions, or a
//! rejection with the reason, the message for the model and the regions of the current text
//! the model should see to try again. Messages are written for the model (what happened, what
//! to do next), like the file errors of `piarc-fs`.

use crate::lines::Lines;
use crate::splice::LineMap;
use crate::tag::tag_letters;

/// Lines of one region, 1-based and inclusive.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Window {
    /// First line.
    pub first: usize,
    /// Last line (not before `first`).
    pub last: usize,
}

impl Window {
    /// The window of lines `first..=last` (swapped when given backwards).
    #[must_use]
    pub fn new(first: usize, last: usize) -> Self {
        Self {
            first: first.min(last).max(1),
            last: first.max(last).max(1),
        }
    }

    /// The window around one line.
    #[must_use]
    pub fn around(line: usize, before: usize, after: usize) -> Self {
        Self::new(line.saturating_sub(before).max(1), line + after)
    }
}

/// An applied edit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Applied {
    /// The new text.
    pub text: String,
    /// How the old lines map to the new ones.
    pub map: LineMap,
    /// The regions of the new text that changed (a deletion is the line after it).
    pub changed: Vec<Window>,
    /// One sentence on what changed, for the model.
    pub summary: String,
    /// Recoveries and doubts worth telling the model.
    pub warnings: Vec<String>,
}

/// Why an edit was not applied.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    /// The input does not follow the format.
    Invalid,
    /// An anchor's tag is not the tag of the line it names.
    Mismatch,
    /// The anchors come from before the session's own later edit of the same lines.
    Stale,
    /// The anchors fit more than one version of the file, at different places.
    Ambiguous,
    /// A patch hunk's old lines are not in the file.
    NoMatch,
    /// A patch hunk's old lines occur more than once.
    AmbiguousMatch,
    /// Two changes of the call overlap.
    Overlap,
    /// A line number lies past the end of the file.
    OutOfRange,
    /// The edit leaves the file as it is.
    NoChange,
    /// The input asks for something the Edit tool does not do (creating, deleting or moving
    /// files).
    Unsupported,
}

impl Reason {
    /// The name the protocol uses.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Self::Invalid => "invalid",
            Self::Mismatch => "mismatch",
            Self::Stale => "stale",
            Self::Ambiguous => "ambiguous",
            Self::NoMatch => "noMatch",
            Self::AmbiguousMatch => "ambiguousMatch",
            Self::Overlap => "overlap",
            Self::OutOfRange => "outOfRange",
            Self::NoChange => "noChange",
            Self::Unsupported => "unsupported",
        }
    }
}

/// A rejected edit; the file is unchanged.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct Rejection {
    /// The category.
    pub reason: Reason,
    /// What happened and what to do, for the model.
    pub message: String,
    /// Regions of the current text that help the model try again.
    pub windows: Vec<Window>,
}

impl Rejection {
    /// A rejection without regions to show.
    #[must_use]
    pub fn new(reason: Reason, message: impl Into<String>) -> Self {
        Self {
            reason,
            message: message.into(),
            windows: Vec::new(),
        }
    }

    /// The same rejection showing `windows`.
    #[must_use]
    pub fn showing(mut self, windows: Vec<Window>) -> Self {
        self.windows = windows;
        self
    }
}

/// Characters of one excerpt line at most; a longer line is cut (its tag is still the whole
/// line's).
pub const MAX_EXCERPT_LINE_CHARS: usize = 400;

/// One line of an excerpt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExcerptLine {
    /// Its number, 1-based.
    pub line: usize,
    /// Its tag.
    pub tag: String,
    /// Its text without the break, cut at [`MAX_EXCERPT_LINE_CHARS`].
    pub text: String,
    /// Whether the text was cut.
    pub cut: bool,
}

/// The lines of `windows` in `text` (merged, in order, clamped to the text), at most
/// `max_lines` of them.
#[must_use]
pub fn excerpt(text: &str, windows: &[Window], max_lines: usize) -> Vec<ExcerptLine> {
    let lines = Lines::split(text);
    let mut sorted: Vec<Window> = windows
        .iter()
        .filter(|w| w.first <= lines.len())
        .map(|w| Window::new(w.first, w.last.min(lines.len())))
        .collect();
    sorted.sort_by_key(|w| w.first);
    let mut merged: Vec<Window> = Vec::new();
    for window in sorted {
        match merged.last_mut() {
            Some(last) if window.first <= last.last + 1 => last.last = last.last.max(window.last),
            _ => merged.push(window),
        }
    }
    let mut out = Vec::new();
    for window in merged {
        for line in window.first..=window.last {
            if out.len() == max_lines {
                return out;
            }
            let full = lines.text[line - 1];
            let cut = full.chars().count() > MAX_EXCERPT_LINE_CHARS;
            out.push(ExcerptLine {
                line,
                tag: tag_letters(full),
                text: if cut {
                    full.chars().take(MAX_EXCERPT_LINE_CHARS).collect()
                } else {
                    full.to_owned()
                },
                cut,
            });
        }
    }
    out
}

/// A short quote of a line for a message.
#[must_use]
pub fn quote(line: &str) -> String {
    const MAX: usize = 80;
    let trimmed = line.trim();
    if trimmed.chars().count() > MAX {
        format!("`{}…`", trimmed.chars().take(MAX).collect::<String>())
    } else {
        format!("`{trimmed}`")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn excerpts_merge_clamp_and_cap() {
        let text = "a\nb\nc\nd\ne\n";
        let lines = excerpt(
            text,
            &[Window::new(4, 9), Window::new(1, 2), Window::new(3, 3)],
            4,
        );
        assert_eq!(
            lines.iter().map(|l| l.line).collect::<Vec<_>>(),
            vec![1, 2, 3, 4]
        );
        assert!(excerpt(text, &[Window::new(9, 12)], 10).is_empty());
        assert_eq!(Window::around(2, 5, 1), Window::new(1, 3));
    }
}
