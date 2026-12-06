//! Positions in a file's text: lines from 1, columns from 1 in Unicode characters (what the
//! model and the other file tools count), and the line ending a file mostly uses.

/// Line starts of a text.
pub(crate) struct LineIndex<'a> {
    text: &'a str,
    starts: Vec<usize>,
}

impl<'a> LineIndex<'a> {
    pub fn new(text: &'a str) -> Self {
        let mut starts = vec![0];
        starts.extend(text.match_indices('\n').map(|(i, _)| i + 1));
        Self { text, starts }
    }

    /// The line (from 1) and column (from 1, in characters) of a byte offset.
    pub fn position(&self, offset: usize) -> (usize, usize) {
        let offset = offset.min(self.text.len());
        let line = self.starts.partition_point(|s| *s <= offset).saturating_sub(1);
        let start = self.starts[line];
        let column = self
            .text
            .get(start..offset)
            .map_or(0, |prefix| prefix.chars().count());
        (line + 1, column + 1)
    }

    /// The text of a line (from 1) without its line ending.
    pub fn line(&self, line: usize) -> &'a str {
        let Some(start) = line.checked_sub(1).and_then(|i| self.starts.get(i)) else {
            return "";
        };
        let end = self.starts.get(line).map_or(self.text.len(), |next| next - 1);
        let text = self.text.get(*start..end).unwrap_or("");
        text.strip_suffix('\r').unwrap_or(text)
    }
}

/// Whether most line endings of `text` are `\r\n`.
pub(crate) fn uses_crlf(text: &str) -> bool {
    let all = text.matches('\n').count();
    let crlf = text.matches("\r\n").count();
    crlf * 2 > all
}

/// `text` with every bare `\n` written as `\r\n`.
pub(crate) fn to_crlf(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 8);
    let mut previous = '\0';
    for c in text.chars() {
        if c == '\n' && previous != '\r' {
            out.push('\r');
        }
        out.push(c);
        previous = c;
    }
    out
}

/// At most `max` characters of `text`, with `…` when cut.
pub(crate) fn clip(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((cut, _)) => format!("{}…", &text[..cut]),
        None => text.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn positions_count_characters_from_one() {
        let text = "ab\r\n中文x\n\nlast";
        let index = LineIndex::new(text);
        assert_eq!(index.position(0), (1, 1));
        assert_eq!(index.position(4), (2, 1));
        // After the two Chinese characters (3 bytes each).
        assert_eq!(index.position(10), (2, 3));
        assert_eq!(index.position(text.len()), (4, 5));
        assert_eq!(index.line(1), "ab");
        assert_eq!(index.line(2), "中文x");
        assert_eq!(index.line(3), "");
        assert_eq!(index.line(4), "last");
        assert_eq!(index.line(9), "");
    }

    #[test]
    fn line_endings_and_clipping() {
        assert!(uses_crlf("a\r\nb\r\nc\n"));
        assert!(!uses_crlf("a\nb\r\n"));
        assert_eq!(to_crlf("a\nb\r\nc"), "a\r\nb\r\nc");
        assert_eq!(clip("abcdef", 3), "abc…");
        assert_eq!(clip("中文", 3), "中文");
    }
}
