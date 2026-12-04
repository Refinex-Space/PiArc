//! Command boundaries from OSC 133 (shell integration): which commands ran in a terminal, where
//! their prompt, input and output are on the screen, and how they ended.
//!
//! The shell reports four steps per command — prompt start (`A`), input start (`B`), output
//! start (`C`, optionally with the command line) and command end (`D`, optionally with the exit
//! code). Each step arrives as a [`SemanticMark`] with the cursor cell tracked by libghostty-vt,
//! so the boundaries keep pointing at the right rows while the content scrolls; a boundary that
//! scrolled out of the scrollback is gone, and the text before it with it.
//!
//! Shells differ (some skip steps or send no exit code), so every step is handled on its own:
//! `C` starts a command; `D` finishes the running one; a new prompt while a command still runs
//! finishes it without an exit code. The log keeps the last [`MAX_COMMANDS`] commands. It lives
//! next to the terminal behind the same lock: its tracked cells may only be used and dropped
//! while the terminal is locked.

use std::collections::VecDeque;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::time::SystemTime;

use crate::error::Result;
use crate::vt::{
    self, ScreenPoint, SemanticKind, SemanticMark, Terminal, TextOptions, TextRange, TrackedPoint,
};
use piarc_protocol::{term_frame::CommandSpan, terminal::TerminalCommandSnapshot};

/// Commands kept per terminal.
pub const MAX_COMMANDS: usize = 64;

/// What a command is doing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandState {
    /// Started (`C`) and not finished yet.
    Running,
    /// Finished: `D` arrived, or the next prompt did.
    Finished,
}

/// A change to the log, reported as an event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommandChange {
    /// A command started.
    Started {
        /// Its number in this terminal, from 1.
        seq: u64,
        /// The command line the shell reported, if any.
        command: Option<String>,
    },
    /// A command finished.
    Finished {
        /// Its number.
        seq: u64,
        /// The exit code, when the shell reported one.
        exit_code: Option<i32>,
    },
}

/// One command as callers see it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandInfo {
    /// Its number in this terminal, from 1.
    pub seq: u64,
    /// The command line: as the shell reported it, else as typed on the screen.
    pub command: String,
    /// Running or finished.
    pub state: CommandState,
    /// The exit code, when the shell reported one.
    pub exit_code: Option<i32>,
    /// When it started (wall clock).
    pub started_at: SystemTime,
    /// When it finished.
    pub ended_at: Option<SystemTime>,
    /// First row of its output, in screen coordinates; `None` once it left the scrollback.
    pub output_start: Option<ScreenPoint>,
    /// Where its output ended (the cursor when it finished); `None` while it runs or once it
    /// left the scrollback.
    pub output_end: Option<ScreenPoint>,
    /// Its output as plain text, lines unwrapped and trimmed. Output that already left the
    /// scrollback is missing from the start; `output_complete` says whether that happened.
    pub output: String,
    /// The whole output is still in the terminal.
    pub output_complete: bool,
}

struct Record {
    integrity: Option<Result<Option<u64>>>,
    prompt: Option<TrackedPoint>,
    directory: Option<String>,
    seq: u64,
    command: Option<String>,
    input: Option<TrackedPoint>,
    output: Option<TrackedPoint>,
    end: Option<TrackedPoint>,
    exit_code: Option<i32>,
    state: CommandState,
    started_at: SystemTime,
    ended_at: Option<SystemTime>,
}

/// The command log of one terminal.
#[derive(Default)]
pub struct CommandLog {
    records: VecDeque<Record>,
    next_seq: u64,
    prompt: Option<TrackedPoint>,
    /// Where the current prompt's input starts (`B`).
    input: Option<TrackedPoint>,
}

impl CommandLog {
    /// Applies one OSC 133 step; returns the changes it caused, in order.
    pub fn apply(&mut self, mark: SemanticMark) -> Vec<CommandChange> {
        let mut changes = Vec::new();
        match mark.kind {
            SemanticKind::PromptStart => {
                if self
                    .records
                    .back()
                    .is_some_and(|r| r.state == CommandState::Running)
                {
                    changes.extend(self.finish(None, mark.at));
                    self.prompt = None;
                } else {
                    self.prompt = mark.at;
                }
                self.input = None;
            }
            SemanticKind::InputStart => {
                self.input = mark.at;
            }
            SemanticKind::OutputStart => {
                // A `C` without `D` for the previous command (some shells skip it).
                changes.extend(self.finish(None, None));
                self.next_seq += 1;
                let seq = self.next_seq;
                changes.push(CommandChange::Started {
                    seq,
                    command: mark.command.clone(),
                });
                self.records.push_back(Record {
                    integrity: None,
                    seq,
                    directory: mark.directory,
                    prompt: self.prompt.take(),
                    command: mark.command,
                    input: self.input.take(),
                    output: mark.at,
                    end: None,
                    exit_code: None,
                    state: CommandState::Running,
                    started_at: SystemTime::now(),
                    ended_at: None,
                });
                while self.records.len() > MAX_COMMANDS {
                    self.records.pop_front();
                }
            }
            SemanticKind::CommandEnd => {
                changes.extend(self.finish(mark.exit_code, mark.at));
            }
        }
        changes
    }

    fn finish(
        &mut self,
        exit_code: Option<i32>,
        at: Option<TrackedPoint>,
    ) -> Option<CommandChange> {
        let record = self.records.back_mut()?;
        if record.state != CommandState::Running {
            return None;
        }
        record.state = CommandState::Finished;
        record.exit_code = exit_code;
        record.end = at;
        record.ended_at = Some(SystemTime::now());
        Some(CommandChange::Finished {
            seq: record.seq,
            exit_code,
        })
    }

    /// The program reset the terminal (RIS): the screen is gone, and with it every boundary.
    pub fn reset(&mut self) {
        for record in &mut self.records {
            record.prompt = None;
            record.input = None;
            record.output = None;
            record.end = None;
            if record.state == CommandState::Running {
                record.state = CommandState::Finished;
                record.ended_at = Some(SystemTime::now());
            }
        }
        self.input = None;
        self.prompt = None;
    }

    /// The number of the newest command, 0 before the first.
    #[must_use]
    pub fn last_seq(&self) -> u64 {
        self.next_seq
    }

    /// The newest command.
    ///
    /// # Errors
    ///
    /// [`crate::Error::Vt`] when the formatter fails.
    pub fn last(&self, terminal: &mut Terminal) -> Result<Option<CommandInfo>> {
        self.records
            .back()
            .map(|record| info(record, terminal))
            .transpose()
    }

    /// Command `seq`, if the log still has it.
    ///
    /// # Errors
    ///
    /// [`crate::Error::Vt`] when the formatter fails.
    pub fn get(&self, seq: u64, terminal: &mut Terminal) -> Result<Option<CommandInfo>> {
        self.records
            .iter()
            .find(|record| record.seq == seq)
            .map(|record| info(record, terminal))
            .transpose()
    }

    /// Resolves tracked cells under the terminal lock, without formatting text.
    pub fn visible(&self, terminal: &mut Terminal, bar: vt::Scrollbar) -> Vec<CommandSpan> {
        if self.records.is_empty() || !terminal.command_area() {
            return Vec::new();
        }
        let mut spans = Vec::new();
        for r in &self.records {
            if r.state == CommandState::Finished && !matches!(r.integrity, Some(Ok(Some(_)))) {
                continue;
            }
            let Some(area) = bounds(r, terminal) else {
                continue;
            };
            let first = u64::from(area.start.y).max(bar.offset);
            let last =
                u64::from(area.end.y).min(bar.offset.saturating_add(bar.len).saturating_sub(1));
            if first > last {
                continue;
            }
            if let (Ok(seq), Ok(first), Ok(last)) = (
                u32::try_from(r.seq),
                u16::try_from(first - bar.offset),
                u16::try_from(last - bar.offset),
            ) {
                // Repainted prompts or overlapping commands cannot be hit-tested by row.
                if spans.last().is_some_and(|p: &CommandSpan| p.last >= first) {
                    return Vec::new();
                }
                spans.push(CommandSpan { seq, first, last });
            }
        }
        spans
    }

    /// At completion keep a digest, not a second copy of the output. Grid references
    /// follow rows through reflow, but programs can also overwrite those rows in place.
    pub fn seal(&mut self, seq: u64, terminal: &mut Terminal) {
        if let Some(record) = self.records.iter_mut().find(|r| r.seq == seq) {
            record.integrity = Some(snapshot_of(record, terminal).map(|s| s.as_ref().map(digest)));
        }
    }

    /// Takes a bounded snapshot only from the same still-resolvable record.
    pub fn snapshot(
        &self,
        seq: u32,
        terminal: &mut Terminal,
    ) -> Result<Option<TerminalCommandSnapshot>> {
        if !terminal.command_area() {
            return Ok(None);
        }
        let Some(r) = self.records.iter().find(|r| r.seq == u64::from(seq)) else {
            return Ok(None);
        };
        let snapshot = snapshot_of(r, terminal)?;
        if r.state == CommandState::Finished {
            let Some(integrity) = &r.integrity else {
                return Ok(None);
            };
            let expected = integrity.clone()?;
            if expected.is_none() || expected != snapshot.as_ref().map(digest) {
                return Ok(None);
            }
        }
        Ok(snapshot)
    }

    /// The first finished command numbered above `after`, if there is one.
    #[must_use]
    pub fn finished_after(&self, after: u64) -> Option<u64> {
        self.records
            .iter()
            .find(|r| r.seq > after && r.state == CommandState::Finished)
            .map(|r| r.seq)
    }
}

fn digest(snapshot: &TerminalCommandSnapshot) -> u64 {
    let mut hash = DefaultHasher::new();
    snapshot.command.hash(&mut hash);
    snapshot.output.hash(&mut hash);
    hash.finish()
}

fn snapshot_of(r: &Record, terminal: &mut Terminal) -> Result<Option<TerminalCommandSnapshot>> {
    let Some(area) = bounds(r, terminal) else {
        return Ok(None);
    };
    let output = area.output;
    let end = area.end;
    let input = r.input.as_ref().and_then(|p| p.point(terminal));
    let command = match (&r.command, input) {
        (Some(text), _) => text.clone(),
        (_, Some(start)) if start <= output && output.y - start.y < 128 => {
            typed_command(terminal, start, output)?
        }
        _ => return Ok(None),
    };
    if command.trim().is_empty() || command.len() > 4096 {
        return Ok(None);
    }
    const MAX_BYTES: usize = 16 * 1024;
    let mut text = String::new();
    let mut truncated = area.pruned;
    if end >= output {
        let stop = ScreenPoint {
            y: output.y.saturating_add(255),
            x: u16::MAX,
        }
        .min(end);
        text = vt::plain_text(
            terminal,
            TextRange::Between(output, stop),
            TextOptions {
                unwrap: true,
                trim: true,
            },
        )?;
        truncated |= stop < end || text.len() > MAX_BYTES;
        text.truncate(text.floor_char_boundary(MAX_BYTES.min(text.len())));
    }
    Ok(Some(TerminalCommandSnapshot {
        command,
        output: text,
        directory: r.directory.clone(),
        exit_code: r.exit_code,
        running: r.state == CommandState::Running,
        truncated,
    }))
}

/// Physical rows are resolved afresh from the tracked cells under the terminal lock.
struct CommandBounds {
    start: ScreenPoint,
    output: ScreenPoint,
    end: ScreenPoint,
    pruned: bool,
}

fn bounds(r: &Record, terminal: &mut Terminal) -> Option<CommandBounds> {
    let start = r.prompt.as_ref().or(r.input.as_ref())?.point(terminal);
    if let Some(input) = r.input.as_ref().and_then(|p| p.point(terminal))
        && !terminal.shell_input_at(input)
    {
        return None;
    }
    let output = r.output.as_ref()?.point(terminal);
    let exclusive = match r.state {
        CommandState::Running => terminal.cursor_point()?,
        CommandState::Finished => r.end.as_ref()?.point(terminal)?,
    };
    let end = before(exclusive)?;
    // A surviving end and an evicted beginning leave a suffix from the oldest retained cell.
    // A reset drops the handles themselves, so it can never be mistaken for eviction.
    let pruned = output.is_none();
    if pruned && (start.is_some() || r.command.is_none()) {
        return None;
    }
    let output = output.unwrap_or(ScreenPoint { y: 0, x: 0 });
    let start = start.unwrap_or(output);
    if start > output
        || output > exclusive
        || end < start
        || (start == output && r.command.is_none())
    {
        return None;
    }
    Some(CommandBounds {
        start,
        output,
        end,
        pruned,
    })
}

fn info(record: &Record, terminal: &mut Terminal) -> Result<CommandInfo> {
    let output_start = record.output.as_ref().and_then(|p| p.point(terminal));
    let output_end = record.end.as_ref().and_then(|p| p.point(terminal));
    let input_start = record.input.as_ref().and_then(|p| p.point(terminal));
    let command = match (&record.command, input_start, output_start) {
        (Some(command), _, _) => command.clone(),
        (None, Some(input), Some(output)) => typed_command(terminal, input, output)?,
        _ => String::new(),
    };
    let unwrapped = TextOptions {
        unwrap: true,
        trim: true,
    };
    let output = match (output_start, record.state) {
        (Some(start), CommandState::Running) => {
            let end = last_cell(terminal);
            if end < start {
                String::new()
            } else {
                vt::plain_text(terminal, TextRange::Between(start, end), unwrapped)?
            }
        }
        (Some(start), CommandState::Finished) => match output_end.and_then(before) {
            Some(end) if end >= start => {
                vt::plain_text(terminal, TextRange::Between(start, end), unwrapped)?
            }
            Some(_) => String::new(),
            None => String::new(),
        },
        (None, _) => String::new(),
    };
    Ok(CommandInfo {
        seq: record.seq,
        command,
        state: record.state,
        exit_code: record.exit_code,
        started_at: record.started_at,
        ended_at: record.ended_at,
        output_start,
        output_end,
        output,
        output_complete: output_start.is_some(),
    })
}

/// The command line as typed: from the input start to the cell before the output start.
fn typed_command(
    terminal: &mut Terminal,
    input: ScreenPoint,
    output: ScreenPoint,
) -> Result<String> {
    let Some(end) = before(output) else {
        return Ok(String::new());
    };
    if end < input {
        return Ok(String::new());
    }
    let text = vt::plain_text(
        terminal,
        TextRange::Between(input, end),
        TextOptions {
            unwrap: true,
            trim: true,
        },
    )?;
    Ok(text.trim().to_owned())
}

/// The cell before `point` in reading order; `None` before the first cell.
fn before(point: ScreenPoint) -> Option<ScreenPoint> {
    if point.x > 0 {
        return Some(ScreenPoint {
            y: point.y,
            x: point.x - 1,
        });
    }
    point
        .y
        .checked_sub(1)
        .map(|y| ScreenPoint { y, x: u16::MAX })
}

fn last_cell(terminal: &Terminal) -> ScreenPoint {
    let total = u32::try_from(terminal.total_rows()).unwrap_or(u32::MAX);
    ScreenPoint {
        y: total.saturating_sub(1),
        x: terminal.cols().saturating_sub(1),
    }
}

#[cfg(test)]
mod tests;
