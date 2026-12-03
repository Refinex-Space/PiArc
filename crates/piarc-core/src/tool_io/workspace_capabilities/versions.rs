//! A conservative subset of npm's version grammar. An unsupported expression stays unknown.
use piarc_protocol::workspace::{
    Availability, Capability, ProbeLimit, ProgramFact, VersionDeclaration,
};

type Number = [u32; 3];
const ZERO: Number = [0, 0, 0];

#[derive(Clone, Copy)]
struct Interval {
    start: Number,
    end: Number, // exclusive
}

impl Interval {
    const ALL: Self = Self {
        start: ZERO,
        end: [u32::MAX; 3],
    };

    fn and(self, other: Self) -> Self {
        Self {
            start: self.start.max(other.start),
            end: self.end.min(other.end),
        }
    }

    fn includes(self, version: Number) -> bool {
        self.start <= version && version < self.end
    }
}

pub(super) fn parse_output(kind: Capability, stdout: &[u8], stderr: &str) -> Option<String> {
    let text = std::str::from_utf8(stdout).ok()?.trim();
    match kind {
        Capability::Git => {
            let v = text
                .strip_prefix("git version ")?
                .split_ascii_whitespace()
                .next()?;
            (v.len() <= 64
                && v.starts_with(|c: char| c.is_ascii_digit())
                && v.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b)))
            .then(|| v.to_owned())
        }
        Capability::PackageManager => reported_java(text),
        Capability::Node => {
            let version = text.strip_prefix('v')?;
            let core = version.split(['-', '+']).next()?;
            let (_, precision) = numeric(core)?;
            (precision == 3
                && version.len() <= 64
                && version
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-+".contains(&b)))
            .then(|| version.to_owned())
        }
        // Existing JDKs require the normal authorization flow to execute.
        Capability::Java => {
            let first = stderr.lines().next().or_else(|| text.lines().next())?;
            let value = first
                .strip_prefix("openjdk version \"")
                .or_else(|| first.strip_prefix("java version \""))?;
            reported_java(value.split_once('"')?.0)
        }
    }
}

pub(super) fn reported_java(raw: &str) -> Option<String> {
    let core = raw.split(['-', '+', '_']).next()?;
    let _ = numeric(core)?;
    (raw.len() <= 64
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-_+".contains(&b)))
    .then(|| raw.to_owned())
}

pub(super) fn compare_declaration(
    program: &mut ProgramFact,
    constraints: &[VersionDeclaration],
    kind: Capability,
) {
    if let Some(version) = &program.declared_version {
        let mut comparison = program.clone();
        comparison.version = Some(version.clone());
        comparison.availability = Availability::Available;
        apply_constraints(&mut comparison, constraints, kind);
        program.declared_compatibility = Some(comparison.availability);
    }
}

pub(in crate::tool_io) fn apply_constraints(
    program: &mut ProgramFact,
    declarations: &[VersionDeclaration],
    kind: Capability,
) {
    if declarations.is_empty() {
        return;
    }
    let mut ranges = vec![Interval::ALL];
    let mut unsupported = false;
    for d in declarations {
        let candidates = if kind == Capability::Node {
            node_range(&d.range)
        } else {
            java_range(d).map(|x| vec![x])
        };
        let Some(candidates) = candidates else {
            unsupported = true;
            continue;
        };
        if ranges.len() * candidates.len() > 64 {
            unsupported = true;
            continue;
        }
        ranges = ranges
            .iter()
            .flat_map(|base| {
                candidates
                    .iter()
                    .map(|range| base.and(*range))
                    .filter(|range| range.start < range.end)
            })
            .collect();
    }
    let Some(observed) = program
        .version
        .as_deref()
        .or(program.declared_version.as_deref())
    else {
        if ranges.is_empty() {
            program.limit = Some(ProbeLimit::ConflictingConstraints);
        }
        return;
    };
    if ranges.is_empty() {
        if program.version.is_some() {
            program.availability = Availability::Incompatible;
        }
        program.limit = Some(ProbeLimit::ConflictingConstraints);
    } else {
        // Do not turn installation-file metadata into an actual version observation.
        let Some(observed) = program
            .version
            .as_deref()
            .and_then(|v| numeric(v).map(|(n, _)| n))
        else {
            if program.version.is_some() && (unsupported || numeric(observed).is_none()) {
                program.availability = Availability::Unknown;
                program.limit = Some(ProbeLimit::UnsupportedConstraint);
            }
            return;
        };
        if !ranges.iter().any(|range| range.includes(observed)) {
            program.availability = Availability::Incompatible;
        } else if unsupported {
            program.availability = Availability::Unknown;
            program.limit = Some(ProbeLimit::UnsupportedConstraint);
        }
    }
}

fn java_range(d: &VersionDeclaration) -> Option<Interval> {
    let (_, mut value) = d
        .range
        .split_once('-')
        .filter(|(first, _)| first.bytes().all(|b| b.is_ascii_alphabetic()))
        .unwrap_or(("", &d.range));
    if let Some(legacy) = value.strip_prefix("1.") {
        value = legacy;
    }
    let value = value.split(['-', '+', '_']).next()?;
    let (start, precision) = numeric(value)?;
    let end = if d.field.starts_with("maven.compiler.") || d.field == "java.version" {
        Interval::ALL.end
    } else {
        increment(start, precision - 1)?
    };
    Some(Interval { start, end })
}

fn node_range(text: &str) -> Option<Vec<Interval>> {
    text.split("||")
        .map(|clause| {
            let mut interval = Interval::ALL;
            let mut tokens = clause.split_ascii_whitespace().peekable();
            while let Some(token) = tokens.next() {
                if tokens.peek() == Some(&"-") {
                    tokens.next()?;
                    let (start, _) = numeric(token)?;
                    let (end, precision) = numeric(tokens.next()?)?;
                    interval = interval.and(Interval {
                        start,
                        end: increment(end, precision - 1)?,
                    });
                } else {
                    let word = if matches!(token, ">" | ">=" | "<" | "<=" | "=" | "^" | "~") {
                        format!("{token}{}", tokens.next()?)
                    } else {
                        token.to_owned()
                    };
                    interval = interval.and(node_term(&word)?);
                }
            }
            Some(interval)
        })
        .collect()
}

fn node_term(token: &str) -> Option<Interval> {
    let (op, raw) = [">=", "<=", ">", "<", "=", "^", "~"]
        .into_iter()
        .find_map(|op| token.strip_prefix(op).map(|raw| (op, raw)))
        .unwrap_or(("", token));
    let raw = raw.strip_prefix('v').unwrap_or(raw);
    let core = raw
        .split('.')
        .take_while(|p| !matches!(*p, "x" | "X" | "*"))
        .collect::<Vec<_>>();
    if core.len() != raw.split('.').count()
        && raw
            .split('.')
            .skip(core.len())
            .any(|p| !matches!(p, "x" | "X" | "*"))
    {
        return None;
    }
    if core.is_empty() {
        return matches!(op, "" | "=").then_some(Interval::ALL);
    }
    let (start, precision) = numeric(&core.join("."))?;
    if precision == 3 && raw.split('.').count() != 3 {
        return None;
    }
    let whole = increment(start, precision - 1)?;
    Some(match op {
        ">=" => Interval {
            start,
            end: Interval::ALL.end,
        },
        ">" => Interval {
            start: whole,
            end: Interval::ALL.end,
        },
        "<" => Interval {
            start: ZERO,
            end: start,
        },
        "<=" => Interval {
            start: ZERO,
            end: whole,
        },
        "~" => Interval {
            start,
            end: increment(start, usize::from(precision > 1))?,
        },
        "^" => {
            let changed = start[..precision]
                .iter()
                .position(|n| *n != 0)
                .unwrap_or(precision - 1);
            Interval {
                start,
                end: increment(start, changed)?,
            }
        }
        _ => Interval { start, end: whole },
    })
}

fn numeric(value: &str) -> Option<(Number, usize)> {
    let mut number = ZERO;
    let mut precision = 0;
    for (index, part) in value.split('.').enumerate() {
        if index >= 3 || part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        number[index] = part.parse().ok()?;
        precision += 1;
    }
    Some((number, precision))
}

fn increment(mut number: Number, component: usize) -> Option<Number> {
    number[component] = number[component].checked_add(1)?;
    number[component + 1..].fill(0);
    Some(number)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_supported_node_ranges_without_guessing_prereleases() {
        let accepts = |range, number| {
            node_range(range)
                .unwrap()
                .iter()
                .any(|r| r.includes(number))
        };
        assert!(accepts(">=20.1 <25 || 26.x", [24, 22, 2]));
        assert!(accepts(">=20.1 <25 || 26.x", [26, 22, 2]));
        assert!(!accepts(">=20.1 <25 || 26.x", [25, 22, 2]));
        assert!(accepts(">= 20.1 < 25", [24, 22, 2]));
        assert!(!accepts("^0.0.3", [0, 0, 4]));
        assert!(accepts("^0.0", [0, 0, 4]));
        assert!(accepts("20 - 24.1", [24, 1, 5]));
        assert!(!accepts("20 - 24.1", [24, 2, 0]));
        assert!(node_range("lts/*").is_none());
        assert!(node_range(">=24.0.0-rc.6").is_none());
    }
}
