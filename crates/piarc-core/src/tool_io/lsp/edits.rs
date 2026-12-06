//! The `LSP` tool's edits: rename, apply a code action, move a file.
//!
//! 1. The server computes a `WorkspaceEdit` (`textDocument/rename`, a code action's edit or
//!    the edits its command asks the client to apply, `workspace/willRenameFiles`).
//! 2. Core plans it on the files' current bytes: every text edit, creation, rename and
//!    deletion in the server's order, in memory, keeping each file's encoding and byte order
//!    mark. The plan records the hash of every file it read.
//! 3. The planned files are decided like `Edit`s of them (`policy/lsp.rs`); the card shows
//!    every file's diff.
//! 4. Core writes the plan with `piarc_fs::replace`: first every file is checked against its
//!    planned hash (a file changed since the plan stops the whole edit), then the files are
//!    replaced one by one, each old content kept in the turn's checkpoint; when one fails, the
//!    files already written are put back.
//! 5. The servers hear of every change; the result lists the files with their diffs.

use std::collections::HashMap;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};

use piarc_fs::encoding::TextEncoding;
use piarc_host::Peer;
use piarc_lsp::edit::{self, Change};
use piarc_lsp::{Encoding, uri};
use piarc_protocol::diff::FileDiff;
use piarc_protocol::lsp::{LspInput, LspOperation, LspRunParams, LspRunResult};
use serde_json::{Value, json};

use super::query::{Pointed, at_params, code_actions, request};
use super::{MAX_FILE_BYTES, Refusal, Session};
use crate::tool_io::policy::lsp::{PlannedChange, Verdict};
use crate::tool_io::{SessionIo, ToolIo, lock};

/// One file of a plan.
#[derive(Debug, Clone)]
struct Planned {
    path: PathBuf,
    label: String,
    /// The hash of the bytes the plan read; `None`: there was no file.
    expected: Option<[u8; 32]>,
    /// The bytes read, for putting them back when a later file fails.
    before: Option<Vec<u8>>,
    /// The bytes to write; `None`: remove the file.
    after: Option<Vec<u8>>,
    diff: FileDiff,
}

/// What the server proposed, before planning.
struct Proposal {
    changes: Vec<Change>,
    summary: String,
    encoding: Encoding,
    client: piarc_lsp::Client,
    /// A file move to announce after writing (`workspace/didRenameFiles`).
    moved: Option<(PathBuf, PathBuf)>,
    notes: Vec<String>,
}

impl ToolIo {
    /// Runs an edit operation.
    pub(super) async fn lsp_edit(
        &self,
        session: &Session,
        input: &LspInput,
        p: &LspRunParams,
        peer: &Peer,
    ) -> Result<LspRunResult, Refusal> {
        let proposal = match input.operation {
            LspOperation::Rename => self.rename_proposal(session, input).await?,
            LspOperation::ApplyCodeAction => self.action_proposal(session, input).await?,
            _ => self.move_proposal(session, input).await?,
        };
        let io = std::sync::Arc::clone(&session.io);
        let (changes, encoding) = (proposal.changes.clone(), proposal.encoding);
        let plan = tokio::task::spawn_blocking(move || plan(&io, &changes, encoding))
            .await
            .map_err(|e| Refusal(format!("Planning the edit failed: {e}")))??;
        if plan.is_empty() {
            return Err("The language server proposed no change.".into());
        }
        let change = PlannedChange {
            session_id: &p.session_id,
            call_id: &p.tool_call_id,
            summary: format!("{} ({})", proposal.summary, files_text(plan.len())),
            paths: plan.iter().map(|f| f.path.clone()).collect(),
            diffs: plan.iter().map(|f| f.diff.clone()).collect(),
        };
        match self
            .approve_lsp_edit(change, peer)
            .await
            .map_err(|e| Refusal(e.message))?
        {
            Verdict::Allowed => {}
            Verdict::Denied(reason) => return Err(Refusal(reason)),
        }
        self.track_effect(&p.session_id, peer)
            .await
            .map_err(|e| Refusal(e.message))?;
        self.write_plan(session, p, &plan).await?;
        if let Some((from, to)) = &proposal.moved {
            proposal.client.close(from);
            proposal.client.notify(
                "workspace/didRenameFiles",
                json!({ "files": [ { "oldUri": uri::from_path(from), "newUri": uri::from_path(to) } ] }),
            );
        }
        for file in &plan {
            self.lsp_file_written(&session.io, &piarc_fs::display(&file.path));
        }
        let mut text = format!(
            "{}: {} changed.\n",
            proposal.summary,
            files_text(plan.len())
        );
        for file in &plan {
            let state = if file.expected.is_none() {
                " (created)"
            } else if file.after.is_none() {
                " (removed)"
            } else {
                ""
            };
            let _ = writeln!(
                text,
                "  {}{state} +{} -{}",
                file.label, file.diff.added, file.diff.removed
            );
        }
        for note in &proposal.notes {
            let _ = writeln!(text, "{note}");
        }
        Ok(LspRunResult {
            text: text.trim_end().to_owned(),
            is_error: false,
            changes: plan.into_iter().map(|f| f.diff).collect(),
        })
    }

    async fn rename_proposal(
        &self,
        session: &Session,
        input: &LspInput,
    ) -> Result<Proposal, Refusal> {
        let new_name = input
            .new_name
            .as_deref()
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .ok_or("`newName` is required for rename")?
            .to_owned();
        let at = self.pointed(session, input, true).await?;
        if !at.client.supports("textDocument/rename") {
            return Err(format!("{} does not support rename.", at.instance.spec.name).into());
        }
        let timeout = self.lsp.limits().request;
        if at.client.supports("textDocument/prepareRename") {
            let prepared = request(
                &at.client,
                "textDocument/prepareRename",
                at_params(&at),
                timeout,
            )
            .await?;
            if prepared.is_null() {
                return Err(format!(
                    "Nothing can be renamed at line {} column {}.",
                    at.line, at.column
                )
                .into());
            }
        }
        let mut params = at_params(&at);
        params["newName"] = Value::String(new_name.clone());
        let value = request(&at.client, "textDocument/rename", params, timeout).await?;
        let changes = parse(&value)?;
        let old = input.symbol.clone().unwrap_or_else(|| symbol_at(&at));
        Ok(Proposal {
            changes,
            summary: format!("Renamed `{old}` to `{new_name}`"),
            encoding: at.client.encoding(),
            client: at.client.clone(),
            moved: None,
            notes: Vec::new(),
        })
    }

    async fn action_proposal(
        &self,
        session: &Session,
        input: &LspInput,
    ) -> Result<Proposal, Refusal> {
        let wanted = input
            .action
            .as_deref()
            .map(str::trim)
            .filter(|a| !a.is_empty())
            .ok_or("`action` is required: the title or number from codeActions")?;
        let at = self.pointed(session, input, false).await?;
        let timeout = self.lsp.limits().request;
        let actions = code_actions(&at, timeout).await?;
        let action = choose(&actions, wanted)?;
        if let Some(reason) = action.pointer("/disabled/reason").and_then(Value::as_str) {
            return Err(format!("That action is unavailable: {reason}").into());
        }
        let title = action
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("code action")
            .to_owned();
        let mut action = action.clone();
        let is_command = action.get("command").is_some_and(Value::is_string);
        if !is_command && action.get("edit").is_none() && at.client.supports("codeAction/resolve") {
            action = request(&at.client, "codeAction/resolve", action, timeout).await?;
        }
        let mut changes = Vec::new();
        let mut notes = Vec::new();
        if let Some(edit) = action.get("edit") {
            changes.extend(parse(edit)?);
        }
        let command = if is_command {
            Some(action.clone())
        } else {
            action.get("command").cloned()
        };
        if let Some(command) = command {
            let name = command
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            if !changes.is_empty() {
                notes.push(format!(
                    "The action's follow-up command `{name}` was not run."
                ));
            } else if at.client.executes(&name) {
                let arguments = command.get("arguments").cloned().unwrap_or(json!([]));
                let (_, captured) = at
                    .client
                    .execute_capturing(&name, arguments, timeout)
                    .await
                    .map_err(|e| Refusal(format!("The action's command failed: {e}")))?;
                for edit in captured {
                    changes.extend(parse(&edit)?);
                }
            } else {
                return Err(format!(
                    "This action runs `{name}`, a command of the editor rather than the language server; PiArc cannot apply it."
                )
                .into());
            }
        }
        if changes.is_empty() {
            return Err(format!("The action `{title}` changes no file.").into());
        }
        Ok(Proposal {
            changes,
            summary: format!("Applied `{title}`"),
            encoding: at.client.encoding(),
            client: at.client.clone(),
            moved: None,
            notes,
        })
    }

    async fn move_proposal(
        &self,
        session: &Session,
        input: &LspInput,
    ) -> Result<Proposal, Refusal> {
        let from = self.lsp_file(session, input.path.as_deref())?;
        let raw = input
            .destination
            .as_deref()
            .map(str::trim)
            .filter(|d| !d.is_empty())
            .ok_or("`destination` is required for moveFile")?;
        let to = uri::plain(
            &session
                .io
                .scope
                .locate(raw)
                .map_err(|e| Refusal(e.to_string()))?,
        );
        if to.exists() {
            return Err(format!("{raw} already exists; choose another destination.").into());
        }
        let (instance, client, _) = self.lsp_open(session, &from).await?;
        client
            .wait_idle(
                std::time::Duration::from_millis(500),
                self.lsp.limits().ready,
            )
            .await;
        let mut changes = Vec::new();
        let mut notes = Vec::new();
        if client.supports("workspace/willRenameFiles") {
            let params = json!({ "files": [ { "oldUri": uri::from_path(&from), "newUri": uri::from_path(&to) } ] });
            match client
                .request(
                    "workspace/willRenameFiles",
                    params,
                    self.lsp.limits().request,
                )
                .await
            {
                Ok(value) if !value.is_null() => changes.extend(parse(&value)?),
                Ok(_) => {}
                Err(e) if e.is_unsupported() => notes.push(format!(
                    "{} does not update references to moved files; check the imports yourself.",
                    instance.spec.name
                )),
                // Any other failure stops the move before anything is written.
                Err(e) => {
                    return Err(format!(
                        "The language server could not prepare the move: {e}. Nothing was changed."
                    )
                    .into());
                }
            }
        } else {
            notes.push(format!(
                "{} does not update references to moved files; check the imports yourself.",
                instance.spec.name
            ));
        }
        changes.push(Change::Rename {
            from: from.clone(),
            to: to.clone(),
            overwrite: false,
            ignore_if_exists: false,
        });
        let label = |p: &Path| session.io.scope.label(p);
        Ok(Proposal {
            changes,
            summary: format!("Moved {} to {}", label(&from), label(&to)),
            encoding: client.encoding(),
            client,
            moved: Some((from, to)),
            notes,
        })
    }

    /// Writes a decided plan, rolling back on failure, and records it in the checkpoint.
    async fn write_plan(
        &self,
        session: &Session,
        p: &LspRunParams,
        plan: &[Planned],
    ) -> Result<(), Refusal> {
        let io = std::sync::Arc::clone(&session.io);
        // The replaced bytes go to the checkpoint store; without one (checkpoints off, no data
        // directory) to a store of their own, so a failed edit can still be put back.
        let store = match &self.checkpoints {
            Some(checkpoints) => checkpoints.store().clone(),
            None => piarc_checkpoint::ObjectStore::open(
                &self.lsp.data_dir().join("lsp").join("replaced"),
            )
            .map_err(|e| Refusal(format!("The edit was not written: {e}")))?,
        };
        let recorded = self.checkpoints_for(&io).await;
        let locks = std::sync::Arc::clone(&self.locks);
        let files = plan.to_vec();
        let written = tokio::task::spawn_blocking(move || write(&io, &locks, &store, &files))
            .await
            .map_err(|e| Refusal(format!("Writing the edit failed: {e}")))??;
        if let Some(checkpoints) = recorded {
            record(
                &checkpoints,
                &session.io,
                &p.session_id,
                p.turn_id.as_ref(),
                &written,
            );
        }
        let services = self.services().map_err(|e| Refusal(e.message))?;
        let detail = json!({
            "tool": "LSP",
            "toolCallId": p.tool_call_id,
            "files": plan.iter().map(|f| json!({ "path": f.label, "added": f.diff.added, "removed": f.diff.removed })).collect::<Vec<_>>(),
        });
        services
            .record("lsp", &p.session_id, session.io.project(), &detail)
            .await
            .map_err(|e| Refusal(e.message))?;
        Ok(())
    }
}

fn files_text(n: usize) -> String {
    if n == 1 {
        "1 file".into()
    } else {
        format!("{n} files")
    }
}

fn parse(value: &Value) -> Result<Vec<Change>, Refusal> {
    if value.is_null() {
        return Ok(Vec::new());
    }
    edit::parse_workspace_edit(value)
        .map_err(|e| Refusal(format!("The server's edit cannot be applied: {e}")))
}

/// The identifier under the pointed position (for the summary).
fn symbol_at(at: &Pointed) -> String {
    let index = piarc_lsp::LineIndex::new(&at.text);
    let offset = index.offset(at.position, at.client.encoding()).unwrap_or(0);
    let is_ident = |c: char| c.is_alphanumeric() || c == '_' || c == '$';
    let start = at.text[..offset]
        .char_indices()
        .rev()
        .take_while(|(_, c)| is_ident(*c))
        .last()
        .map_or(offset, |(i, _)| i);
    let end = at.text[offset..]
        .char_indices()
        .find(|(_, c)| !is_ident(*c))
        .map_or(at.text.len(), |(i, _)| offset + i);
    at.text[start..end].to_owned()
}

/// The action named by number (from 1) or title (exact, then the only one containing it).
fn choose<'a>(actions: &'a [Value], wanted: &str) -> Result<&'a Value, Refusal> {
    if let Ok(n) = wanted.trim_start_matches('#').parse::<usize>() {
        return actions.get(n.wrapping_sub(1)).ok_or_else(|| {
            format!(
                "There are {} code actions here; {n} is not one of them.",
                actions.len()
            )
            .into()
        });
    }
    let title = |a: &Value| {
        a.get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned()
    };
    let lower = wanted.to_lowercase();
    if let Some(exact) = actions.iter().find(|a| title(a).to_lowercase() == lower) {
        return Ok(exact);
    }
    let matching: Vec<&Value> = actions
        .iter()
        .filter(|a| title(a).to_lowercase().contains(&lower))
        .collect();
    match matching.as_slice() {
        [one] => Ok(one),
        [] => Err(format!(
            "No code action here matches `{wanted}`. Available: {}",
            actions
                .iter()
                .map(|a| format!("`{}`", title(a)))
                .collect::<Vec<_>>()
                .join(", ")
        )
        .into()),
        many => Err(format!(
            "Several code actions match `{wanted}`: {}. Give the exact title or its number.",
            many.iter()
                .map(|a| format!("`{}`", title(a)))
                .collect::<Vec<_>>()
                .join(", ")
        )
        .into()),
    }
}

/// A file as the plan sees it while applying changes in order.
struct Entry {
    path: PathBuf,
    expected: Option<[u8; 32]>,
    before: Option<Vec<u8>>,
    before_text: Option<String>,
    encoding: TextEncoding,
    text: Option<String>,
}

/// Plans `changes` on the current contents (blocking).
fn plan(io: &SessionIo, changes: &[Change], encoding: Encoding) -> Result<Vec<Planned>, Refusal> {
    let mut entries: HashMap<String, Entry> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    let mut load = |path: &Path, entries: &mut HashMap<String, Entry>| -> Result<String, Refusal> {
        let key = uri::key(path);
        if !entries.contains_key(&key) {
            entries.insert(key.clone(), read_entry(io, path)?);
            order.push(key.clone());
        }
        Ok(key)
    };
    for change in changes {
        match change {
            Change::Edit { path, edits, .. } => {
                let key = load(path, &mut entries)?;
                let entry = entries.get_mut(&key).ok_or("plan lost a file")?;
                let text = entry.text.as_deref().ok_or_else(|| {
                    format!(
                        "The edit changes {}, which does not exist.",
                        io.scope.label(path)
                    )
                })?;
                entry.text = Some(edit::apply(text, edits, encoding).map_err(|e| {
                    Refusal(format!(
                        "The server's edit of {} does not fit the file: {e}",
                        io.scope.label(path)
                    ))
                })?);
            }
            Change::Create {
                path,
                overwrite,
                ignore_if_exists,
            } => {
                let key = load(path, &mut entries)?;
                let entry = entries.get_mut(&key).ok_or("plan lost a file")?;
                match (&entry.text, overwrite, ignore_if_exists) {
                    (Some(_), false, true) => {}
                    (Some(_), false, false) => {
                        return Err(format!("{} already exists.", io.scope.label(path)).into());
                    }
                    _ => entry.text = Some(String::new()),
                }
            }
            Change::Rename {
                from,
                to,
                overwrite,
                ignore_if_exists,
            } => {
                let keys = (load(from, &mut entries)?, load(to, &mut entries)?);
                let replace = (*overwrite, *ignore_if_exists);
                plan_move(io, &mut entries, keys, (from, to), replace)?;
            }
            Change::Delete {
                path,
                recursive,
                ignore_if_not_exists,
            } => {
                if path.is_dir() || *recursive {
                    return Err(format!(
                        "The edit deletes the directory {}; PiArc applies file changes only.",
                        io.scope.label(path)
                    )
                    .into());
                }
                let key = load(path, &mut entries)?;
                let entry = entries.get_mut(&key).ok_or("plan lost a file")?;
                if entry.text.is_none() && !ignore_if_not_exists {
                    return Err(format!("{} does not exist.", io.scope.label(path)).into());
                }
                entry.text = None;
            }
        }
    }
    finish(io, order, entries)
}

/// Moves a planned file's content to another path; a target that exists is replaced only with
/// `overwrite` and left alone with `ignore_if_exists`.
fn plan_move(
    io: &SessionIo,
    entries: &mut HashMap<String, Entry>,
    (from_key, to_key): (String, String),
    (from, to): (&Path, &Path),
    (overwrite, ignore_if_exists): (bool, bool),
) -> Result<(), Refusal> {
    let moved = entries
        .get(&from_key)
        .and_then(|e| e.text.clone())
        .ok_or_else(|| format!("{} does not exist.", io.scope.label(from)))?;
    let source_encoding = entries
        .get(&from_key)
        .map_or(TextEncoding::NEW_FILE, |e| e.encoding);
    let target = entries.get_mut(&to_key).ok_or("plan lost a file")?;
    if target.text.is_some() && !overwrite {
        if ignore_if_exists {
            return Ok(());
        }
        return Err(format!("{} already exists.", io.scope.label(to)).into());
    }
    target.text = Some(moved);
    target.encoding = source_encoding;
    if let Some(source) = entries.get_mut(&from_key) {
        source.text = None;
    }
    Ok(())
}

/// The planned files whose content changed, in the order the plan first touched them.
fn finish(
    io: &SessionIo,
    order: Vec<String>,
    mut entries: HashMap<String, Entry>,
) -> Result<Vec<Planned>, Refusal> {
    let mut out = Vec::new();
    for key in order {
        let Some(entry) = entries.remove(&key) else {
            continue;
        };
        if entry.text == entry.before_text {
            continue;
        }
        let after = match &entry.text {
            Some(text) => Some(
                piarc_fs::encoding::encode(entry.encoding, text).map_err(|e| {
                    Refusal(format!(
                        "{} cannot hold the new text in its encoding: {e:?}",
                        io.scope.label(&entry.path)
                    ))
                })?,
            ),
            None => None,
        };
        let label = io.scope.label(&entry.path);
        let diff = piarc_diff::file_diff(
            &label,
            entry.before_text.as_deref(),
            entry.text.as_deref().unwrap_or(""),
        );
        out.push(Planned {
            path: entry.path,
            label,
            expected: entry.expected,
            before: entry.before,
            after,
            diff,
        });
    }
    Ok(out)
}

fn read_entry(io: &SessionIo, path: &Path) -> Result<Entry, Refusal> {
    let shown = piarc_fs::display(path);
    let current =
        piarc_fs::read_current(&io.scope, &shown, MAX_FILE_BYTES).map_err(|e| match e {
            piarc_fs::Error::NeedsApproval { .. } => Refusal(format!(
                "The edit would change {shown}, outside the workspace; nothing was changed."
            )),
            other => Refusal(other.to_string()),
        })?;
    match current {
        piarc_fs::Current::Missing => Ok(Entry {
            path: path.to_path_buf(),
            expected: None,
            before: None,
            before_text: None,
            encoding: TextEncoding::NEW_FILE,
            text: None,
        }),
        piarc_fs::Current::Bytes(bytes) => {
            let encoding = piarc_fs::encoding::detect(
                &bytes[..bytes
                    .len()
                    .min(usize::try_from(piarc_fs::DETECT_BYTES).unwrap_or(usize::MAX))],
            );
            let decoded = piarc_fs::encoding::decode(encoding, &bytes);
            let text = decoded
                .strip_prefix('\u{feff}')
                .map(str::to_owned)
                .unwrap_or(decoded);
            Ok(Entry {
                path: path.to_path_buf(),
                expected: Some(piarc_checkpoint::hash_of(&bytes)),
                before: Some(bytes),
                before_text: Some(text.clone()),
                encoding,
                text: Some(text),
            })
        }
        piarc_fs::Current::TooLarge { .. } => {
            Err(format!("{shown} is too large to edit through LSP.").into())
        }
    }
}

/// Writes the plan: checks every file first, then replaces them in order, putting the written
/// ones back when one fails (blocking).
fn write(
    io: &SessionIo,
    locks: &crate::tool_io::files::Locks,
    store: &piarc_checkpoint::ObjectStore,
    plan: &[Planned],
) -> Result<Vec<piarc_fs::Replaced>, Refusal> {
    for file in plan {
        let now = piarc_fs::current_sha256(&io.scope, &piarc_fs::display(&file.path))
            .map_err(|e| Refusal(e.to_string()))?;
        if now != file.expected {
            return Err(format!(
                "{} changed after the edit was planned; nothing was changed. Run the operation again.",
                file.label
            )
            .into());
        }
    }
    let mut done: Vec<(piarc_fs::Replaced, &Planned)> = Vec::new();
    for file in plan {
        let requested = piarc_fs::display(&file.path);
        let spec = piarc_fs::Replacement {
            requested: &requested,
            expected: file.expected,
            content: file.after.as_deref(),
            snapshots: store,
        };
        match piarc_fs::replace(&io.scope, &io.files, locks, &spec) {
            Ok(replaced) => done.push((replaced, file)),
            Err(error) => {
                let mut restored = Vec::new();
                for (replaced, earlier) in done.iter().rev() {
                    let back = piarc_fs::Replacement {
                        requested: &piarc_fs::display(&earlier.path),
                        expected: replaced.after_sha256,
                        content: earlier.before.as_deref(),
                        snapshots: store,
                    };
                    let ok = piarc_fs::replace(&io.scope, &io.files, locks, &back).is_ok();
                    restored.push(format!(
                        "{}{}",
                        earlier.label,
                        if ok { "" } else { " (could not be restored)" }
                    ));
                }
                let undone = if restored.is_empty() {
                    String::new()
                } else {
                    format!(" Restored: {}.", restored.join(", "))
                };
                return Err(format!(
                    "Writing {} failed: {error}. The edit was not applied.{undone}",
                    file.label
                )
                .into());
            }
        }
    }
    Ok(done.into_iter().map(|(r, _)| r).collect())
}

/// Adds the written files to the turn's checkpoint (one record per file).
fn record(
    checkpoints: &crate::checkpoints::Checkpoints,
    session: &SessionIo,
    session_id: &str,
    turn: Option<&piarc_protocol::turn::TurnId>,
    written: &[piarc_fs::Replaced],
) {
    let (session_id, owner, subagent) =
        crate::tool_io::subagents::checkpoint_owner(session, session_id);
    let current = lock(&owner.turn).clone();
    let turn = turn.map(|t| t.0.as_str()).or(current.as_deref());
    let records: Vec<crate::checkpoints::NewRecord> = written
        .iter()
        .filter(|r| r.changed)
        .map(|r| crate::checkpoints::NewRecord {
            path: piarc_fs::display(&r.path),
            before: r.before_sha256,
            after: r.after_sha256,
            operation: if r.before_sha256.is_none() {
                piarc_checkpoint::Operation::Create
            } else {
                piarc_checkpoint::Operation::Modify
            },
            subagent: subagent.map(str::to_owned),
        })
        .collect();
    if let Err(error) = checkpoints.record(session_id, turn, &records, None) {
        tracing::warn!(target: "piarc_core::checkpoints", session = %session_id, "recording an LSP edit failed: {error}");
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn actions_are_chosen_by_number_or_unique_title() {
        let actions = vec![
            json!({ "title": "Add missing import" }),
            json!({ "title": "Organize imports" }),
            json!({ "title": "Add all missing imports" }),
        ];
        assert_eq!(
            choose(&actions, "2").ok().and_then(|a| a["title"].as_str()),
            Some("Organize imports")
        );
        assert_eq!(
            choose(&actions, "organize")
                .ok()
                .and_then(|a| a["title"].as_str()),
            Some("Organize imports")
        );
        assert_eq!(
            choose(&actions, "add missing import")
                .ok()
                .and_then(|a| a["title"].as_str()),
            Some("Add missing import")
        );
        assert!(choose(&actions, "missing").is_err());
        assert!(choose(&actions, "9").is_err());
        assert!(choose(&actions, "rename").is_err());
    }
}
