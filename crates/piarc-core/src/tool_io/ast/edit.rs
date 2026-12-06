//! `AstEdit`: a structural rewrite planned, decided and written by Core.
//!
//! 1. The scope is rewritten in memory (`scan.rs`): every file's new text was parsed again
//!    and has no syntax error; nothing is written yet.
//! 2. The edit is refused as a whole when the scope could not be searched completely, a file
//!    cannot be rewritten (its matches sit in broken code, or the result does not parse), a
//!    file's encoding cannot hold the new text, it is larger than one edit should be, or it is
//!    not the change a given `previewId` names.
//! 3. The planned files are decided like `Edit`s of them (`policy/planned.rs`): deny rules and
//!    plan mode refuse, an ask (or the mode) puts every file's diff on one card.
//! 4. Core writes them (`tool_io/planned.rs`) against the hashes of the bytes the plan read:
//!    a file changed since then stops the edit before anything is written; a failed write puts
//!    the files already written back. The old contents join the turn's checkpoint, so the
//!    user can rewind the whole edit.
//! 5. Language servers hear of the new texts; those already running for the files report
//!    their errors in the result.

use std::fmt::Write as _;
use std::time::{Duration, Instant};

use piarc_host::Peer;
use piarc_protocol::ErrorObject;
use piarc_protocol::ast::{AstEditInput, AstRunParams, AstRunResult};
use serde_json::{Value, json};

use super::render::{self, refused as refused_files};
use super::scan::{Scan, Stopped};
use super::{Target, change_id, refused};
use crate::tool_io::planned::PlannedFile;
use crate::tool_io::policy::planned::{PlannedChange, Verdict};
use crate::tool_io::{ToolIo, to_value};

/// Files one edit may change: more is a migration to do in parts the user can review.
const MAX_FILES: usize = 500;
/// Changed files whose language-server errors are collected, and the time for all of them.
const CHECKED_FILES: usize = 10;
const CHECK_BUDGET: Duration = Duration::from_secs(5);

impl ToolIo {
    /// `ast/edit`.
    pub(in crate::tool_io) async fn ast_edit(
        &self,
        p: AstRunParams,
        peer: &Peer,
    ) -> Result<Value, ErrorObject> {
        self.claim_native_tool("AstEdit", &p.session_id, &p.tool_call_id, &p.input, peer)?;
        let input: AstEditInput = match serde_json::from_value(Value::Object(p.input.clone())) {
            Ok(input) => input,
            Err(error) => return to_value(&refused(format!("Invalid AstEdit input: {error}"))),
        };
        let target = Target {
            pattern: &input.pattern,
            selector: input.selector.as_deref(),
            lang: input.lang.as_deref(),
            path: input.path.as_deref(),
            glob: input.glob.as_deref(),
        };
        let rewrite = Some(std::sync::Arc::from(input.rewrite.as_str()));
        let scan = match self.ast_scan(&p, &target, rewrite, peer).await? {
            Ok(scan) => scan,
            Err(text) => return to_value(&refused(text)),
        };
        let plan = match plan(&scan, &input) {
            Ok(plan) => plan,
            Err(text) => return to_value(&refused(text)),
        };
        to_value(&self.apply(&p, &input, &scan, plan, peer).await?)
    }

    /// Decides and writes a plan.
    async fn apply(
        &self,
        p: &AstRunParams,
        input: &AstEditInput,
        scan: &Scan,
        plan: Vec<PlannedFile>,
        peer: &Peer,
    ) -> Result<AstRunResult, ErrorObject> {
        let (count, files, nested, unchanged) = render::rewrite_counts(scan);
        let summary = format!(
            "Rewrote `{}` as `{}` ({} in {})",
            one_line(&input.pattern),
            one_line(&input.rewrite),
            plural(count, "replacement", "replacements"),
            plural(files, "file", "files")
        );
        let change = PlannedChange {
            tool: "AstEdit",
            session_id: &p.session_id,
            call_id: &p.tool_call_id,
            summary: summary.clone(),
            paths: plan.iter().map(|f| f.path.clone()).collect(),
            diffs: plan.iter().map(|f| f.diff.clone()).collect(),
        };
        if let Verdict::Denied(reason) = self.approve_planned_edit(change, peer).await? {
            return Ok(refused(reason));
        }
        self.track_effect(&p.session_id, peer).await?;
        let io = self.session(&p.session_id)?;
        let spare = self.config.data_dir.join("ast").join("replaced");
        if let Err(reason) = self
            .write_planned(&io, &p.session_id, p.turn_id.as_ref(), &plan, &spare)
            .await
        {
            return Ok(refused(reason));
        }
        for file in &plan {
            self.lsp_file_written(&io, &piarc_fs::display(&file.path));
        }
        let detail = json!({
            "tool": "AstEdit",
            "toolCallId": p.tool_call_id,
            "pattern": input.pattern,
            "rewrite": input.rewrite,
            "replacements": count,
            "files": plan.iter().map(|f| json!({ "path": f.label, "added": f.diff.added, "removed": f.diff.removed })).collect::<Vec<_>>(),
        });
        self.services()?
            .record("astEdit", &p.session_id, io.project(), &detail)
            .await?;
        let mut text = format!(
            "Rewrote {} in {}.\n",
            plural(count, "match", "matches"),
            plural(files, "file", "files")
        );
        for file in scan.files.iter() {
            if let Some(Ok(r)) = &file.rewrite
                && !r.replacements.is_empty()
            {
                let diff = plan.iter().find(|f| f.label == file.label).map(|f| &f.diff);
                let _ = writeln!(
                    text,
                    "  {}: {}{}",
                    file.label,
                    plural(r.replacements.len(), "replacement", "replacements"),
                    diff.map(|d| format!(" (+{} −{})", d.added, d.removed))
                        .unwrap_or_default()
                );
            }
        }
        if nested > 0 {
            let _ = writeln!(
                text,
                "{} inside other matches were left as they were; run AstEdit again to rewrite them.",
                plural(nested, "match", "matches")
            );
        }
        if unchanged > 0 {
            let _ = writeln!(
                text,
                "{} already in the rewritten form.",
                plural(unchanged, "match was", "matches were")
            );
        }
        text.push_str(&self.errors_in(&io, &plan).await);
        text.push_str("Every changed file was parsed again without syntax errors. Read a changed file again before editing it with Edit.");
        Ok(AstRunResult {
            text,
            is_error: false,
            changes: plan.into_iter().map(|f| f.diff).collect(),
        })
    }

    /// The errors language servers already running for the changed files report.
    async fn errors_in(&self, io: &crate::tool_io::SessionIo, plan: &[PlannedFile]) -> String {
        let started = Instant::now();
        let mut out = String::new();
        for file in plan.iter().take(CHECKED_FILES) {
            let left = CHECK_BUDGET.saturating_sub(started.elapsed());
            if left.is_zero() {
                break;
            }
            if let Some(found) = self.lsp_errors(io, &file.path, left.min(Duration::from_secs(3))).await
                && let Some(errors) = found.text
            {
                let _ = writeln!(out, "{errors}");
            }
        }
        if out.is_empty() {
            out
        } else {
            format!("Language servers report errors in changed files:\n{out}")
        }
    }
}

/// The files to write, or why the edit is refused (blocking work already done by the scan).
fn plan(scan: &Scan, input: &AstEditInput) -> Result<Vec<PlannedFile>, String> {
    match scan.stopped {
        Some(Stopped::Files) => {
            return Err(format!(
                "The scope has more than {} files to search, so the rewrite could not cover all of them; nothing was changed. Narrow `path`, `glob` or `lang`.",
                scan.parsed
            ));
        }
        Some(Stopped::Cancelled) => return Err("The edit was cancelled; nothing was changed.".into()),
        Some(Stopped::Matches) | None => {}
    }
    let refused = refused_files(scan);
    if !refused.is_empty() {
        let mut text = format!(
            "Nothing was changed: {} cannot be rewritten. Leave them out with `path` or `glob`, or fix them first:\n",
            plural(refused.len(), "file", "files")
        );
        for line in refused.iter().take(20) {
            let _ = writeln!(text, "  {line}");
        }
        if refused.len() > 20 {
            let _ = writeln!(text, "  … and {} more", refused.len() - 20);
        }
        return Err(text.trim_end().to_owned());
    }
    let (count, files, _, unchanged) = render::rewrite_counts(scan);
    if count == 0 {
        let page = render::Page::new(None, None);
        let found = render::preview(scan, page, None);
        let why = if unchanged > 0 {
            "every match already has the rewritten form"
        } else {
            "no code matches the pattern"
        };
        return Err(format!("Nothing was changed: {why}.\n{found}"));
    }
    if files > MAX_FILES {
        return Err(format!(
            "The rewrite would change {files} files; one AstEdit changes at most {MAX_FILES}. Nothing was changed. Split it by `path` or `glob`."
        ));
    }
    if let Some(wanted) = input.preview_id.as_deref().map(str::trim).filter(|w| !w.is_empty())
        && change_id(scan).as_deref() != Some(wanted)
    {
        return Err(format!(
            "The files no longer give the change previewed as \"{wanted}\" (a file changed since, or the pattern, rewrite or scope differs); nothing was changed. Preview again with AstGrep."
        ));
    }
    let mut plan = Vec::new();
    for file in &scan.files {
        let (Some(original), Some(Ok(rewritten))) = (&file.original, &file.rewrite) else {
            continue;
        };
        let after = piarc_fs::encoding::encode(original.encoding, &rewritten.text).map_err(|e| {
            format!(
                "{} cannot hold the new text in its encoding ({e:?}); nothing was changed.",
                file.label
            )
        })?;
        plan.push(PlannedFile {
            path: file.path.clone(),
            label: file.label.clone(),
            expected: Some(piarc_checkpoint::hash_of(&original.bytes)),
            before: Some(original.bytes.clone()),
            after: Some(after),
            diff: piarc_diff::file_diff(&file.label, Some(&original.text), &rewritten.text),
        });
    }
    Ok(plan)
}

fn plural(n: usize, one: &str, many: &str) -> String {
    if n == 1 {
        format!("1 {one}")
    } else {
        format!("{n} {many}")
    }
}

/// A template or pattern on one line, shortened, for the card's summary.
fn one_line(text: &str) -> String {
    let joined: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    match joined.char_indices().nth(60) {
        Some((cut, _)) => format!("{}…", &joined[..cut]),
        None => joined,
    }
}
