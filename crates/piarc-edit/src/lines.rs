//! A text as lines with their own line breaks, the way `Read` numbers them: a line ends at
//! `\n` (a `\r` before it belongs to the break), the empty rest after a final break is not a
//! line, and a lone `\r` is part of the line's text.

/// The lines of a text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Lines<'a> {
    /// Each line's text, without its break.
    pub text: Vec<&'a str>,
    /// Each line's break: `"\n"`, `"\r\n"`, or `""` for a last line without one.
    pub breaks: Vec<&'a str>,
}

impl<'a> Lines<'a> {
    /// Splits `text` (without a byte order mark).
    #[must_use]
    pub fn split(text: &'a str) -> Self {
        let mut lines = Vec::new();
        let mut breaks = Vec::new();
        let mut rest = text;
        while !rest.is_empty() {
            match rest.find('\n') {
                Some(at) => {
                    let line = &rest[..at];
                    if let Some(body) = line.strip_suffix('\r') {
                        lines.push(body);
                        breaks.push("\r\n");
                    } else {
                        lines.push(line);
                        breaks.push("\n");
                    }
                    rest = &rest[at + 1..];
                }
                None => {
                    lines.push(rest);
                    breaks.push("");
                    rest = "";
                }
            }
        }
        Self {
            text: lines,
            breaks,
        }
    }

    /// Number of lines.
    #[must_use]
    pub fn len(&self) -> usize {
        self.text.len()
    }

    /// Whether the text has no lines (it is empty).
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.text.is_empty()
    }

    /// The break most lines use: `"\r\n"` when CRLF breaks outnumber LF breaks, else `"\n"`.
    #[must_use]
    pub fn dominant_break(&self) -> &'static str {
        let crlf = self.breaks.iter().filter(|b| **b == "\r\n").count();
        let lf = self.breaks.iter().filter(|b| **b == "\n").count();
        if crlf > lf { "\r\n" } else { "\n" }
    }

    /// Whether the last line has no break (and the text is not empty).
    #[must_use]
    pub fn ends_without_break(&self) -> bool {
        self.breaks.last().is_some_and(|b| b.is_empty())
    }
}

/// The lines of a replacement text given by the model: line breaks of any style, one final
/// break ignored; an empty text is no lines.
#[must_use]
pub fn body_lines(text: &str) -> Vec<String> {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let trimmed = normalized.strip_suffix('\n').unwrap_or(&normalized);
    if normalized.is_empty() {
        return Vec::new();
    }
    trimmed.split('\n').map(str::to_owned).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_like_read_numbers_lines() {
        let lines = Lines::split("a\r\nb\n\nc");
        assert_eq!(lines.text, vec!["a", "b", "", "c"]);
        assert_eq!(lines.breaks, vec!["\r\n", "\n", "\n", ""]);
        assert!(lines.ends_without_break());
        assert_eq!(Lines::split("x\n").len(), 1);
        assert!(Lines::split("").is_empty());
        assert_eq!(Lines::split("a\rb\n").text, vec!["a\rb"]);
    }

    #[test]
    fn body_lines_drop_one_final_break() {
        assert!(body_lines("").is_empty());
        assert_eq!(body_lines("\n"), vec![String::new()]);
        assert_eq!(body_lines("a\r\nb\n"), vec!["a", "b"]);
        assert_eq!(body_lines("a\n\n"), vec!["a", ""]);
    }
}
