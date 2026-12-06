//! Searching (or rewriting) the files of a scope: the walk reads files on one thread through
//! `piarc_fs::visit_sources` (the session's scope, ignore files, `Read` deny rules), workers
//! parse them in parallel, and the results are put back in path order so pages are stable.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, mpsc};

use piarc_ast::{FileKind, Lang, Match, Query, RewriteError, Rewritten, Selection};
use piarc_fs::encoding::TextEncoding;
use piarc_fs::{SourceContent, SourceWalk};

use crate::tool_io::SessionIo;
use crate::tool_io::policy::ReadDeny;

/// Bounds of one scan.
#[derive(Debug, Clone, Copy)]
pub(super) struct Limits {
    /// Larger files are not parsed (generated bundles, data).
    pub file_bytes: u64,
    /// Candidate files read at most; the scan stops after this many.
    pub files: usize,
    /// Matches collected at most (search); counting stops there.
    pub matches: usize,
}

pub(super) const LIMITS: Limits = Limits {
    file_bytes: 4 * 1024 * 1024,
    files: 100_000,
    matches: 20_000,
};

/// What to do with each file.
pub(super) struct Spec {
    pub query: Arc<Query>,
    pub selection: Selection,
    /// A rewrite template: rewrite instead of search.
    pub rewrite: Option<Arc<str>>,
    pub limits: Limits,
    /// Set when the call is cancelled; the walk and the workers stop at the next file.
    pub cancel: Arc<AtomicBool>,
}

/// A file's text as read, kept when a rewrite changes it (for the plan and its diff).
pub(super) struct Original {
    pub bytes: Vec<u8>,
    pub encoding: TextEncoding,
    pub text: String,
}

/// What one file gave.
pub(super) struct FileResult {
    pub path: PathBuf,
    /// Relative to the session's file root.
    pub label: String,
    pub matches: Vec<Match>,
    /// For each match, its first lines (clipped) and how many lines more it has.
    pub snippets: Vec<(Vec<String>, usize)>,
    /// The first syntax error (line, column).
    pub syntax: Option<(usize, usize)>,
    pub rewrite: Option<Result<Rewritten, RewriteError>>,
    pub original: Option<Original>,
    /// Languages of the file whose pattern did not compile (search).
    not_compiled: Vec<Lang>,
    /// Vue script blocks in other languages.
    skipped_blocks: Vec<String>,
}

impl FileResult {
    /// Whether the result is worth listing.
    fn notable(&self) -> bool {
        !self.matches.is_empty()
            || self.syntax.is_some()
            || match &self.rewrite {
                Some(Ok(r)) => !r.replacements.is_empty() || r.nested > 0 || r.unchanged > 0,
                Some(Err(_)) => true,
                None => false,
            }
    }
}

/// Why a scan ended early.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Stopped {
    /// More candidate files than [`Limits::files`].
    Files,
    /// More matches than [`Limits::matches`].
    Matches,
    Cancelled,
}

/// What a scan found.
pub(super) struct Scan {
    pub walk: SourceWalk,
    /// The files with matches, rewrites or syntax errors, in path order.
    pub files: Vec<FileResult>,
    /// Files parsed.
    pub parsed: usize,
    /// What was parsed: language names, and `Vue` for components.
    pub kinds: BTreeSet<&'static str>,
    /// Files over the size limit (labels).
    pub too_large: Vec<String>,
    /// Files that could not be read or are binary.
    pub unreadable: usize,
    /// Files a `Read` deny rule keeps out.
    pub denied: usize,
    /// Languages whose pattern (or template) did not compile, with the reason.
    pub not_compiled: BTreeMap<Lang, String>,
    /// Vue script blocks in other languages (`coffee`).
    pub skipped_blocks: BTreeSet<String>,
    pub stopped: Option<Stopped>,
}

impl Scan {
    /// Matches found (search).
    pub fn match_count(&self) -> usize {
        self.files.iter().map(|f| f.matches.len()).sum()
    }
}

/// One file read by the walk, handed to a worker.
struct Job {
    order: usize,
    path: PathBuf,
    label: String,
    kind: FileKind,
    bytes: Vec<u8>,
}

/// Runs a scan of `requested` (blocking).
///
/// # Errors
///
/// The path is outside the file root or missing, or the glob does not compile; said for the
/// model.
pub(super) fn run(
    io: &SessionIo,
    requested: &str,
    glob: Option<&str>,
    deny: Option<&ReadDeny>,
    spec: &Spec,
) -> Result<Scan, String> {
    let workers = std::thread::available_parallelism()
        .map_or(2, std::num::NonZeroUsize::get)
        .clamp(1, 8);
    let (send, receive) = mpsc::sync_channel::<Job>(workers * 4);
    let receive = Mutex::new(receive);
    let results: Mutex<Vec<(usize, FileResult)>> = Mutex::new(Vec::new());
    let found = AtomicUsize::new(0);
    let mut scan = Scan {
        walk: SourceWalk {
            path: String::new(),
            is_directory: false,
        },
        files: Vec::new(),
        parsed: 0,
        kinds: BTreeSet::new(),
        too_large: Vec::new(),
        unreadable: 0,
        denied: 0,
        not_compiled: BTreeMap::new(),
        skipped_blocks: BTreeSet::new(),
        stopped: None,
    };
    let walked = std::thread::scope(|threads| {
        for _ in 0..workers {
            threads.spawn(|| work(&receive, &results, &found, spec));
        }
        let walked = walk(io, requested, glob, deny, spec, &send, &found, &mut scan);
        drop(send);
        walked
    });
    scan.walk = walked?;
    let mut results = results.into_inner().unwrap_or_else(std::sync::PoisonError::into_inner);
    results.sort_by_key(|(order, _)| *order);
    for (_, mut file) in results {
        if let Some(Ok(rewritten)) = &file.rewrite {
            for (lang, why) in &rewritten.not_compiled {
                scan.not_compiled.entry(*lang).or_insert_with(|| why.clone());
            }
        }
        for lang in std::mem::take(&mut file.not_compiled) {
            if let Err(why) = spec.query.compile(lang) {
                scan.not_compiled.entry(lang).or_insert_with(|| why.to_owned());
            }
        }
        scan.skipped_blocks.extend(std::mem::take(&mut file.skipped_blocks));
        if file.notable() {
            scan.files.push(file);
        }
    }
    if spec.cancel.load(Ordering::Relaxed) {
        scan.stopped = Some(Stopped::Cancelled);
    } else if scan.stopped.is_none()
        && spec.rewrite.is_none()
        && found.load(Ordering::Relaxed) >= spec.limits.matches
    {
        scan.stopped = Some(Stopped::Matches);
    }
    Ok(scan)
}

/// The walk: reads every candidate and queues it for the workers.
#[expect(clippy::too_many_arguments, reason = "the walk's inputs and outputs, all distinct")]
fn walk(
    io: &SessionIo,
    requested: &str,
    glob: Option<&str>,
    deny: Option<&ReadDeny>,
    spec: &Spec,
    send: &mpsc::SyncSender<Job>,
    found: &AtomicUsize,
    scan: &mut Scan,
) -> Result<SourceWalk, String> {
    let selection = spec.selection;
    let wanted = |name: &str| selection.file_kind(name).is_some();
    let mut order = 0;
    let mut visit = |file: piarc_fs::SourceFile| -> bool {
        if spec.cancel.load(Ordering::Relaxed) {
            return false;
        }
        if spec.rewrite.is_none() && found.load(Ordering::Relaxed) >= spec.limits.matches {
            scan.stopped = Some(Stopped::Matches);
            return false;
        }
        if order >= spec.limits.files {
            scan.stopped = Some(Stopped::Files);
            return false;
        }
        if deny.is_some_and(|d| d.denies(&file.path)) {
            scan.denied += 1;
            return true;
        }
        let label = io.scope.label(&file.path);
        let name = file
            .path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let Some(kind) = selection.file_kind(&name) else {
            return true;
        };
        match file.content {
            SourceContent::Bytes(bytes) => {
                scan.kinds.insert(match kind {
                    FileKind::Plain(lang) => lang.title(),
                    FileKind::Vue => "Vue",
                });
                let job = Job {
                    order,
                    path: file.path,
                    label,
                    kind,
                    bytes,
                };
                order += 1;
                send.send(job).is_ok()
            }
            SourceContent::TooLarge(_) => {
                scan.too_large.push(label);
                true
            }
            SourceContent::Unreadable => {
                scan.unreadable += 1;
                true
            }
        }
    };
    let walked = piarc_fs::visit_sources(
        &io.scope,
        requested,
        glob,
        &wanted,
        spec.limits.file_bytes,
        &mut visit,
    )
    .map_err(|e| e.to_string())?;
    scan.parsed = order;
    Ok(walked)
}

/// A worker: parses queued files until the walk ends.
fn work(
    receive: &Mutex<mpsc::Receiver<Job>>,
    results: &Mutex<Vec<(usize, FileResult)>>,
    found: &AtomicUsize,
    spec: &Spec,
) {
    loop {
        let job = {
            let Ok(guard) = receive.lock() else { return };
            match guard.recv() {
                Ok(job) => job,
                Err(_) => return,
            }
        };
        if spec.cancel.load(Ordering::Relaxed) {
            continue;
        }
        if let Some(result) = one(job.path, job.label, job.kind, job.bytes, spec, found)
            && let Ok(mut all) = results.lock()
        {
            all.push((job.order, result));
        }
    }
}

/// Searches or rewrites one file; `None` for a binary file.
fn one(
    path: PathBuf,
    label: String,
    kind: FileKind,
    bytes: Vec<u8>,
    spec: &Spec,
    found: &AtomicUsize,
) -> Option<FileResult> {
    if bytes.contains(&0) {
        return None;
    }
    let head = bytes.len().min(usize::try_from(piarc_fs::DETECT_BYTES).unwrap_or(usize::MAX));
    let encoding = piarc_fs::encoding::detect(&bytes[..head]);
    let decoded = piarc_fs::encoding::decode(encoding, &bytes);
    let text = decoded
        .strip_prefix('\u{feff}')
        .map(str::to_owned)
        .unwrap_or(decoded);
    let mut result = FileResult {
        path,
        label,
        matches: Vec::new(),
        snippets: Vec::new(),
        syntax: None,
        rewrite: None,
        original: None,
        not_compiled: Vec::new(),
        skipped_blocks: Vec::new(),
    };
    match &spec.rewrite {
        None => {
            let room = spec.limits.matches.saturating_sub(found.load(Ordering::Relaxed));
            let searched = piarc_ast::search(&text, kind, spec.selection, &spec.query, room.max(1));
            found.fetch_add(searched.matches.len(), Ordering::Relaxed);
            let lines: Vec<&str> = text.lines().collect();
            result.snippets = searched.matches.iter().map(|m| snippet(&lines, m)).collect();
            result.matches = searched.matches;
            result.syntax = searched.syntax;
            result.not_compiled = searched.not_compiled;
            result.skipped_blocks = searched.skipped_blocks;
        }
        Some(template) => {
            let rewritten = piarc_ast::rewrite(&text, kind, spec.selection, &spec.query, template);
            if let Ok(r) = &rewritten {
                found.fetch_add(r.replacements.len(), Ordering::Relaxed);
                result.syntax = r.syntax;
                if r.text != text {
                    result.original = Some(Original {
                        bytes,
                        encoding,
                        text,
                    });
                }
            }
            result.rewrite = Some(rewritten);
        }
    }
    Some(result)
}

/// Lines shown of a match, and chars of a line, kept per match.
const SNIPPET_LINES: usize = 4;
const SNIPPET_CHARS: usize = 240;

/// The first lines of a match (whole source lines) and how many more it spans.
fn snippet(lines: &[&str], m: &Match) -> (Vec<String>, usize) {
    let first = m.line.saturating_sub(1);
    // A match ending at the start of a line does not include that line.
    let last = if m.end_column == 1 && m.end_line > m.line {
        m.end_line - 1
    } else {
        m.end_line
    };
    let span = last.saturating_sub(m.line) + 1;
    let shown = lines
        .iter()
        .skip(first)
        .take(span.min(SNIPPET_LINES))
        .map(|line| match line.char_indices().nth(SNIPPET_CHARS) {
            Some((cut, _)) => format!("{}…", &line[..cut]),
            None => (*line).to_owned(),
        })
        .collect();
    (shown, span.saturating_sub(SNIPPET_LINES))
}
