//! The own-edit history of one file in one session: the versions the session itself produced,
//! newest last, each with its line tags and the map to the next version. Anchors the model
//! took from an earlier version (before its own later edits) are checked against that
//! version's tags and moved through the maps; nothing else needs the old text.
//!
//! Core keeps one history per file and session and calls [`History::transition`] after every
//! write the session makes. A write whose old content is not the newest version (the file
//! changed in between, outside the session) starts the history again, so a chain always
//! describes consecutive versions.

use std::collections::VecDeque;

use crate::lines::Lines;
use crate::splice::LineMap;
use crate::tag::tag_of;

/// Versions a history keeps at most (the current one included).
pub const MAX_VERSIONS: usize = 8;

/// Files with more lines than this keep no history (their tags would cost memory for little).
pub const MAX_LINES: usize = 200_000;

/// A content digest (Core uses the SHA-256 of the file's bytes).
pub type Digest = [u8; 32];

#[derive(Debug, Clone)]
struct Version {
    digest: Digest,
    tags: Vec<u16>,
    /// The map to the next version; `None` for the newest.
    next: Option<LineMap>,
}

/// The versions one session produced of one file.
#[derive(Debug, Clone, Default)]
pub struct History {
    versions: VecDeque<Version>,
}

/// An earlier version an anchor may come from: its tags and how its lines reach the current
/// version.
#[derive(Debug, Clone)]
pub struct Base<'a> {
    /// How many own edits ago (1 = before the last edit).
    pub age: usize,
    /// The version's line tags.
    pub tags: &'a [u16],
    /// The maps from this version to the current one, oldest first.
    pub maps: Vec<&'a LineMap>,
}

impl Base<'_> {
    /// The current position of the base's line `line`, if it is unchanged since.
    #[must_use]
    pub fn line(&self, line: usize) -> Option<usize> {
        self.maps.iter().try_fold(line, |at, map| map.line(at))
    }

    /// The current position of the base's lines `first..=last`, if they are unchanged since and
    /// still together.
    #[must_use]
    pub fn range(&self, first: usize, last: usize) -> Option<(usize, usize)> {
        self.maps
            .iter()
            .try_fold((first, last), |(a, b), map| map.range(a, b))
    }

    /// The current position of the gap before the base's line `gap`.
    #[must_use]
    pub fn gap(&self, gap: usize) -> Option<usize> {
        self.maps.iter().try_fold(gap, |at, map| map.gap(at))
    }
}

/// The tags of every line of `text`.
#[must_use]
pub fn tags_of(text: &str) -> Vec<u16> {
    Lines::split(text).text.iter().map(|l| tag_of(l)).collect()
}

impl History {
    /// Records that the session changed the file from `before` (text with digest
    /// `before_digest`) to the version `after_digest`, by `map`.
    pub fn transition(
        &mut self,
        before_digest: Digest,
        before: &str,
        map: LineMap,
        after_digest: Digest,
    ) {
        let tags = tags_of(before);
        if tags.len() > MAX_LINES {
            self.versions.clear();
            return;
        }
        let continues = self
            .versions
            .back()
            .is_some_and(|v| v.digest == before_digest && v.next.is_none());
        if !continues {
            self.versions.clear();
        }
        match self.versions.back_mut() {
            Some(last) => {
                last.tags = tags;
                last.next = Some(map);
            }
            None => self.versions.push_back(Version {
                digest: before_digest,
                tags,
                next: Some(map),
            }),
        }
        self.versions.push_back(Version {
            digest: after_digest,
            tags: Vec::new(),
            next: None,
        });
        while self.versions.len() > MAX_VERSIONS {
            self.versions.pop_front();
        }
    }

    /// The earlier versions anchors may come from, newest first, when the file's current
    /// content is the newest version (`current`); none otherwise.
    #[must_use]
    pub fn bases(&self, current: &Digest) -> Vec<Base<'_>> {
        if self.versions.back().is_none_or(|v| &v.digest != current) {
            return Vec::new();
        }
        let count = self.versions.len();
        (0..count.saturating_sub(1))
            .rev()
            .map(|index| Base {
                age: count - 1 - index,
                tags: &self.versions[index].tags,
                maps: self
                    .versions
                    .range(index..count - 1)
                    .filter_map(|v| v.next.as_ref())
                    .collect(),
            })
            .collect()
    }

    /// Forgets every version (the file was replaced outside the session's tools).
    pub fn clear(&mut self) {
        self.versions.clear();
    }

    /// Whether the history holds no version.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.versions.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::splice::Hunk;

    fn digest(n: u8) -> Digest {
        [n; 32]
    }

    fn shift(at: usize, added: usize) -> LineMap {
        LineMap {
            hunks: vec![Hunk {
                old_start: at,
                old_len: 0,
                new_start: at,
                new_len: added,
            }],
        }
    }

    #[test]
    fn bases_compose_maps_and_reset_on_a_foreign_version() {
        let mut history = History::default();
        history.transition(digest(1), "a\nb\nc\n", shift(0, 1), digest(2));
        history.transition(digest(2), "x\na\nb\nc\n", shift(0, 2), digest(3));
        let bases = history.bases(&digest(3));
        assert_eq!(bases.len(), 2);
        assert_eq!(bases[0].age, 1);
        assert_eq!(bases[1].age, 2);
        assert_eq!(bases[1].line(2), Some(5));
        assert_eq!(bases[1].tags.len(), 3);
        assert!(history.bases(&digest(9)).is_empty());
        history.transition(digest(7), "q\n", shift(0, 1), digest(8));
        assert_eq!(history.bases(&digest(8)).len(), 1);
    }

    #[test]
    fn keeps_at_most_the_newest_versions() {
        let mut history = History::default();
        for n in 0..20 {
            history.transition(digest(n), "a\n", shift(0, 0), digest(n + 1));
        }
        assert_eq!(history.bases(&digest(20)).len(), MAX_VERSIONS - 1);
    }
}
