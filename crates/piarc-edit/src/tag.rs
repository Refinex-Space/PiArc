//! Line tags: two lowercase letters derived from a line's text, shown by `Read` in the
//! line-anchor format (`12:kq<TAB>text`) and cited by the `Edit` anchors (`"12:kq"`).
//!
//! The tag identifies a line's content, not its position: it lets Core tell whether the line an
//! anchor names still holds the text the model saw. The function is defined byte for byte so
//! the Agent Host (TypeScript, `agent-host/src/tools/anchors.ts`) computes the same tags; both
//! run the shared vectors in `tests/edit/tag-vectors.json`.
//!
//! - Trailing spaces, tabs, carriage returns, vertical tabs and form feeds are ignored (only
//!   ASCII: Unicode whitespace classes differ between Rust and JavaScript).
//! - FNV-1a (32 bit) over the remaining UTF-8 bytes, folded (`h ^ h >> 16`), modulo 676, gives
//!   two letters `a`–`z`.
//!
//! 676 values: an anchor whose number points at a different line matches by chance with a
//! probability of about 0.15 % (identical lines share a tag, which is what an anchor means).

/// Number of distinct tags.
pub const TAG_SPACE: u16 = 676;

/// The tag of one line (its text without the line break).
#[must_use]
pub fn tag_of(line: &str) -> u16 {
    let trimmed = line.trim_end_matches([' ', '\t', '\r', '\u{000b}', '\u{000c}']);
    let mut hash: u32 = 0x811c_9dc5;
    for byte in trimmed.bytes() {
        hash ^= u32::from(byte);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    let folded = hash ^ (hash >> 16);
    // The remainder is below 676, so it fits.
    u16::try_from(folded % u32::from(TAG_SPACE)).unwrap_or(0)
}

/// The two letters of a tag value.
#[must_use]
pub fn letters(tag: u16) -> String {
    let value = tag % TAG_SPACE;
    let first = char::from(b'a' + u8::try_from(value / 26).unwrap_or(0));
    let second = char::from(b'a' + u8::try_from(value % 26).unwrap_or(0));
    [first, second].iter().collect()
}

/// The tag value of two letters, if they are a tag.
#[must_use]
pub fn parse_letters(text: &str) -> Option<u16> {
    let bytes = text.as_bytes();
    if bytes.len() != 2 || !bytes.iter().all(u8::is_ascii_lowercase) {
        return None;
    }
    Some(u16::from(bytes[0] - b'a') * 26 + u16::from(bytes[1] - b'a'))
}

/// The tag of a line as letters.
#[must_use]
pub fn tag_letters(line: &str) -> String {
    letters(tag_of(line))
}

/// An anchor as `Read` shows it and `Edit` takes it: `"<line>:<tag>"`.
#[must_use]
pub fn anchor(line: usize, text: &str) -> String {
    format!("{line}:{}", tag_letters(text))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn letters_round_trip_and_ignore_trailing_space() {
        for value in 0..TAG_SPACE {
            assert_eq!(parse_letters(&letters(value)), Some(value));
        }
        assert_eq!(tag_of("  let x = 1;"), tag_of("  let x = 1;  \t\r"));
        assert_ne!(tag_of("  let x = 1;"), tag_of("let x = 1;"));
        assert_eq!(parse_letters("Ab"), None);
        assert_eq!(parse_letters("abc"), None);
    }
}
