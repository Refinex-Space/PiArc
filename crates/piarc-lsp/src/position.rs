//! Positions: the protocol's (0-based line, character in the negotiated code unit) and the
//! model's (1-based line, 1-based column counted in Unicode characters), both mapped to byte
//! offsets of the document text.
//!
//! Lines end at `\n`, `\r\n` or a lone `\r`, as the protocol defines. A character past the end of
//! its line means the end of the line (the protocol's rule); a line past the last one is refused.

use serde_json::{Value, json};

/// The unit of a position's `character`, negotiated at initialization.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Encoding {
    /// UTF-8 bytes.
    Utf8,
    /// UTF-16 code units, the protocol's default.
    #[default]
    Utf16,
    /// Unicode scalar values.
    Utf32,
}

impl Encoding {
    /// The encoding named by `positionEncoding` (`utf-8`, `utf-16`, `utf-32`).
    #[must_use]
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "utf-8" => Some(Self::Utf8),
            "utf-16" => Some(Self::Utf16),
            "utf-32" => Some(Self::Utf32),
            _ => None,
        }
    }

    /// The protocol's name.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Self::Utf8 => "utf-8",
            Self::Utf16 => "utf-16",
            Self::Utf32 => "utf-32",
        }
    }

    fn units(self, c: char) -> usize {
        match self {
            Self::Utf8 => c.len_utf8(),
            Self::Utf16 => c.len_utf16(),
            Self::Utf32 => 1,
        }
    }
}

/// A protocol position: 0-based line and character.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Default)]
pub struct Position {
    /// The line, from 0.
    pub line: u32,
    /// The character in the negotiated unit, from 0.
    pub character: u32,
}

impl Position {
    /// Reads `{ line, character }`.
    #[must_use]
    pub fn from_json(value: &Value) -> Option<Self> {
        Some(Self {
            line: u32::try_from(value.get("line")?.as_u64()?).ok()?,
            character: u32::try_from(value.get("character")?.as_u64()?).ok()?,
        })
    }

    /// Writes `{ line, character }`.
    #[must_use]
    pub fn to_json(self) -> Value {
        json!({ "line": self.line, "character": self.character })
    }
}

/// A protocol range: start inclusive, end exclusive.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Range {
    /// The first position.
    pub start: Position,
    /// The position after the last character.
    pub end: Position,
}

impl Range {
    /// Reads `{ start, end }`.
    #[must_use]
    pub fn from_json(value: &Value) -> Option<Self> {
        Some(Self {
            start: Position::from_json(value.get("start")?)?,
            end: Position::from_json(value.get("end")?)?,
        })
    }

    /// Writes `{ start, end }`.
    #[must_use]
    pub fn to_json(self) -> Value {
        json!({ "start": self.start.to_json(), "end": self.end.to_json() })
    }

    /// An empty range at `position`.
    #[must_use]
    pub fn at(position: Position) -> Self {
        Self {
            start: position,
            end: position,
        }
    }
}

/// The line starts of a text, for mapping positions to byte offsets and back.
#[derive(Debug, Clone)]
pub struct LineIndex<'a> {
    text: &'a str,
    /// Byte offset where each line starts; the first is 0.
    starts: Vec<usize>,
}

impl<'a> LineIndex<'a> {
    /// Indexes `text`.
    #[must_use]
    pub fn new(text: &'a str) -> Self {
        let bytes = text.as_bytes();
        let mut starts = vec![0];
        let mut i = 0;
        while i < bytes.len() {
            match bytes[i] {
                b'\r' if bytes.get(i + 1) == Some(&b'\n') => {
                    starts.push(i + 2);
                    i += 2;
                }
                b'\r' | b'\n' => {
                    starts.push(i + 1);
                    i += 1;
                }
                _ => i += 1,
            }
        }
        Self { text, starts }
    }

    /// The number of lines: one more than the number of line breaks.
    #[must_use]
    pub fn line_count(&self) -> usize {
        self.starts.len()
    }

    /// The text of line `line` (from 0) without its line break.
    #[must_use]
    pub fn line(&self, line: usize) -> Option<&'a str> {
        let (start, end) = self.span(line)?;
        self.text.get(start..end)
    }

    /// Byte offsets of line `line`'s content, without its line break.
    #[must_use]
    pub fn span(&self, line: usize) -> Option<(usize, usize)> {
        let start = *self.starts.get(line)?;
        let mut end = self
            .starts
            .get(line + 1)
            .copied()
            .unwrap_or(self.text.len());
        let bytes = self.text.as_bytes();
        if end > start && bytes.get(end - 1) == Some(&b'\n') {
            end -= 1;
        }
        if end > start && bytes.get(end - 1) == Some(&b'\r') {
            end -= 1;
        }
        Some((start, end))
    }

    /// The byte offset of a protocol position; a character past the line's end is the line's
    /// end. `None` for a line past the last.
    #[must_use]
    pub fn offset(&self, position: Position, encoding: Encoding) -> Option<usize> {
        let (start, end) = self.span(position.line as usize)?;
        let content = self.text.get(start..end)?;
        let target = position.character as usize;
        let mut units = 0;
        for (index, c) in content.char_indices() {
            if units >= target {
                return Some(start + index);
            }
            units += encoding.units(c);
        }
        Some(end)
    }

    /// The protocol position of a byte offset (rounded down to a character boundary).
    #[must_use]
    pub fn position(&self, offset: usize, encoding: Encoding) -> Position {
        let offset = floor_boundary(self.text, offset.min(self.text.len()));
        let line = match self.starts.binary_search(&offset) {
            Ok(line) => line,
            Err(next) => next.saturating_sub(1),
        };
        let (start, end) = self.span(line).unwrap_or((0, 0));
        let upto = offset.min(end);
        let character = self
            .text
            .get(start..upto)
            .map_or(0, |s| s.chars().map(|c| encoding.units(c)).sum::<usize>());
        Position {
            line: u32::try_from(line).unwrap_or(u32::MAX),
            character: u32::try_from(character).unwrap_or(u32::MAX),
        }
    }

    /// The byte offset of the model's 1-based line and 1-based column (in characters). A
    /// column past the line's end is the line's end. `None` for line 0 or a line past the last.
    #[must_use]
    pub fn user_offset(&self, line: u32, column: u32) -> Option<usize> {
        let line = line.checked_sub(1)?;
        self.offset(
            Position {
                line,
                character: column.saturating_sub(1),
            },
            Encoding::Utf32,
        )
    }

    /// The model's 1-based line and column (in characters) of a byte offset.
    #[must_use]
    pub fn user_position(&self, offset: usize) -> (u32, u32) {
        let p = self.position(offset, Encoding::Utf32);
        (p.line.saturating_add(1), p.character.saturating_add(1))
    }

    /// Converts a protocol position between encodings.
    #[must_use]
    pub fn convert(&self, position: Position, from: Encoding, to: Encoding) -> Option<Position> {
        if from == to {
            return Some(position);
        }
        self.offset(position, from).map(|o| self.position(o, to))
    }
}

fn floor_boundary(text: &str, mut offset: usize) -> usize {
    while offset > 0 && !text.is_char_boundary(offset) {
        offset -= 1;
    }
    offset
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEXT: &str = "a𝄞b\r\nwörld\rlast";

    #[test]
    fn line_breaks_of_every_kind_split_lines() {
        let index = LineIndex::new(TEXT);
        assert_eq!(index.line_count(), 3);
        assert_eq!(index.line(0), Some("a𝄞b"));
        assert_eq!(index.line(1), Some("wörld"));
        assert_eq!(index.line(2), Some("last"));
        assert_eq!(index.line(3), None);
        assert_eq!(LineIndex::new("x\n").line_count(), 2);
        assert_eq!(LineIndex::new("x\n").line(1), Some(""));
    }

    #[test]
    fn positions_map_in_each_encoding() {
        let index = LineIndex::new(TEXT);
        let b = TEXT.find('b').unwrap_or_default();
        for (encoding, character) in [
            (Encoding::Utf8, 5),
            (Encoding::Utf16, 3),
            (Encoding::Utf32, 2),
        ] {
            let p = Position { line: 0, character };
            assert_eq!(index.offset(p, encoding), Some(b), "{encoding:?}");
            assert_eq!(index.position(b, encoding), p, "{encoding:?}");
        }
        assert_eq!(
            index.convert(
                Position {
                    line: 0,
                    character: 3
                },
                Encoding::Utf16,
                Encoding::Utf8
            ),
            Some(Position {
                line: 0,
                character: 5
            })
        );
    }

    #[test]
    fn characters_past_the_line_end_clamp_and_lines_past_the_end_fail() {
        let index = LineIndex::new(TEXT);
        let end_of_first = TEXT.find('\r').unwrap_or_default();
        let far = Position {
            line: 0,
            character: 99,
        };
        assert_eq!(index.offset(far, Encoding::Utf16), Some(end_of_first));
        assert_eq!(
            index.offset(
                Position {
                    line: 3,
                    character: 0
                },
                Encoding::Utf16
            ),
            None
        );
        // An offset inside the line break maps to the end of the line.
        assert_eq!(index.position(end_of_first + 1, Encoding::Utf16).line, 0);
    }

    #[test]
    fn the_model_counts_from_one_in_characters() {
        let index = LineIndex::new(TEXT);
        let o = TEXT.find('l').unwrap_or_default();
        assert_eq!(index.user_position(o), (2, 4));
        assert_eq!(index.user_offset(2, 4), Some(o));
        assert_eq!(index.user_offset(0, 1), None);
        assert_eq!(index.user_offset(9, 1), None);
    }
}
