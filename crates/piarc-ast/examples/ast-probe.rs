//! Development probe: runs the engine over a real source tree.
//!
//! ```text
//! cargo run --release -p piarc-ast --example ast-probe -- <dir> [pattern] [rewrite]
//! ```
//!
//! Without a pattern it parses every supported file (honoring `.gitignore`) and prints, per
//! language, the files, bytes, files with syntax errors (with a few examples) and the time: the
//! grammars' coverage of that code. With a pattern it also prints the matches per language and
//! the first ones; with a rewrite, how many files would change and which would be refused.
//! Nothing is written.

use std::collections::BTreeMap;
use std::path::Path;
use std::time::{Duration, Instant};

use piarc_ast::{FileKind, Query, Selection};

#[derive(Default)]
struct Tally {
    files: usize,
    bytes: usize,
    broken: Vec<String>,
    matches: usize,
    rewritten: usize,
    refused: Vec<String>,
    time: Duration,
}

fn main() {
    let mut args = std::env::args().skip(1);
    let Some(dir) = args.next() else {
        eprintln!("usage: ast-probe <dir> [pattern] [rewrite]");
        std::process::exit(2);
    };
    let pattern = args.next();
    let rewrite = args.next();
    let query = pattern
        .as_deref()
        .map(|p| Query::new(p, None).unwrap_or_else(|e| panic!("{e}")));
    let mut tallies: BTreeMap<&'static str, Tally> = BTreeMap::new();
    let mut shown = 0;
    let started = Instant::now();
    for entry in ignore::WalkBuilder::new(&dir).hidden(false).build().flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let Some(kind) = Selection::All.file_kind(name) else {
            continue;
        };
        let Ok(text) = std::fs::read_to_string(path) else {
            continue;
        };
        if text.len() > 4 * 1024 * 1024 {
            continue;
        }
        let label = match kind {
            FileKind::Plain(lang) => lang.title(),
            FileKind::Vue => "Vue",
        };
        let tally = tallies.entry(label).or_default();
        tally.files += 1;
        tally.bytes += text.len();
        let at = Instant::now();
        let probe = query
            .as_ref()
            .unwrap_or_else(|| default_query());
        let found = piarc_ast::search(&text, kind, Selection::All, probe, 100_000);
        if let Some((line, column)) = found.syntax {
            tally
                .broken
                .push(format!("{}:{line}:{column}", relative(&dir, path)));
        }
        if query.is_some() {
            tally.matches += found.matches.len();
            for m in found.matches.iter().take(3) {
                if shown < 15 {
                    shown += 1;
                    let snippet: String = text[m.start..m.end].chars().take(100).collect();
                    println!("  {}:{}:{}  {}", relative(&dir, path), m.line, m.column, snippet.replace('\n', "⏎"));
                }
            }
            if let (Some(template), false) = (&rewrite, found.matches.is_empty()) {
                match piarc_ast::rewrite(&text, kind, Selection::All, probe, template) {
                    Ok(r) if r.text != text => tally.rewritten += 1,
                    Ok(_) => {}
                    Err(e) => tally.refused.push(format!("{}: {e}", relative(&dir, path))),
                }
            }
        }
        tally.time += at.elapsed();
    }
    println!(
        "\n{:<11} {:>7} {:>9} {:>8} {:>7} {:>8} {:>8} {:>8}",
        "language", "files", "KiB", "errors", "error%", "matches", "rewrite", "ms"
    );
    let (mut files, mut broken) = (0, 0);
    for (lang, t) in &tallies {
        files += t.files;
        broken += t.broken.len();
        println!(
            "{lang:<11} {:>7} {:>9} {:>8} {:>6.2}% {:>8} {:>8} {:>8}",
            t.files,
            t.bytes / 1024,
            t.broken.len(),
            100.0 * t.broken.len() as f64 / t.files.max(1) as f64,
            t.matches,
            t.rewritten,
            t.time.as_millis()
        );
    }
    println!(
        "total: {files} files, {broken} with syntax errors, {} ms wall (one thread)",
        started.elapsed().as_millis()
    );
    for (lang, t) in &tallies {
        for example in t.broken.iter().take(5) {
            println!("  syntax error ({lang}): {example}");
        }
        for example in t.refused.iter().take(5) {
            println!("  rewrite refused ({lang}): {example}");
        }
    }
}

/// A pattern that parses in every language and is cheap to look for: the probe then measures
/// parsing alone.
fn default_query() -> &'static Query {
    static QUERY: std::sync::OnceLock<Query> = std::sync::OnceLock::new();
    QUERY.get_or_init(|| Query::new("piarc_probe_never_matches($A)", None).expect("query"))
}

fn relative(dir: &str, path: &Path) -> String {
    path.strip_prefix(dir)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}
