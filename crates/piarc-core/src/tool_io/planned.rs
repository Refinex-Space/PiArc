//! Edits Core plans across several files and writes itself: the `LSP` tool's renames, code
//! actions and moves (ADR-0148) and `AstEdit` (ADR-0149).
//!
//! A plan holds, for every file, the hash of the bytes it was computed from and the bytes to
//! write. Writing first checks every file against its hash (a file changed since the plan
//! stops the whole edit before anything is written), then replaces the files one by one with
//! `piarc_fs::replace`, each old content kept in the turn's checkpoint; when one fails, the
//! files already written are put back. One checkpoint record per file is added at the end.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use piarc_protocol::diff::FileDiff;

use super::{SessionIo, ToolIo, lock};

/// One file of a plan.
#[derive(Debug, Clone)]
pub(super) struct PlannedFile {
    pub path: PathBuf,
    /// The path as the model and the user see it (relative to the file root).
    pub label: String,
    /// The hash of the bytes the plan read; `None`: there was no file.
    pub expected: Option<[u8; 32]>,
    /// The bytes read, for putting them back when a later file fails.
    pub before: Option<Vec<u8>>,
    /// The bytes to write; `None`: remove the file.
    pub after: Option<Vec<u8>>,
    pub diff: FileDiff,
}

impl ToolIo {
    /// Writes a decided plan, rolling back on failure, and records it in the turn's
    /// checkpoint. Without a checkpoint store (checkpoints off) the replaced bytes go to an
    /// object store at `spare`, so a failed edit can still be put back.
    ///
    /// # Errors
    ///
    /// The reason for the model: a file changed since the plan, or a write failed (the files
    /// already written were put back).
    pub(super) async fn write_planned(
        &self,
        io: &Arc<SessionIo>,
        session_id: &str,
        turn: Option<&piarc_protocol::turn::TurnId>,
        plan: &[PlannedFile],
        spare: &Path,
    ) -> Result<(), String> {
        let store = match &self.checkpoints {
            Some(checkpoints) => checkpoints.store().clone(),
            None => piarc_checkpoint::ObjectStore::open(spare)
                .map_err(|e| format!("The edit was not written: {e}"))?,
        };
        let recorded = self.checkpoints_for(io).await;
        let locks = Arc::clone(&self.locks);
        let files = plan.to_vec();
        let session = Arc::clone(io);
        let written = tokio::task::spawn_blocking(move || write(&session, &locks, &store, &files))
            .await
            .map_err(|e| format!("Writing the edit failed: {e}"))??;
        if let Some(checkpoints) = recorded {
            record(&checkpoints, io, session_id, turn, &written);
        }
        Ok(())
    }
}

/// Writes the plan: checks every file first, then replaces them in order, putting the written
/// ones back when one fails (blocking).
fn write(
    io: &SessionIo,
    locks: &super::files::Locks,
    store: &piarc_checkpoint::ObjectStore,
    plan: &[PlannedFile],
) -> Result<Vec<piarc_fs::Replaced>, String> {
    for file in plan {
        let now = piarc_fs::current_sha256(&io.scope, &piarc_fs::display(&file.path))
            .map_err(|e| e.to_string())?;
        if now != file.expected {
            return Err(format!(
                "{} changed after the edit was planned; nothing was changed. Run the operation again.",
                file.label
            ));
        }
    }
    let mut done: Vec<(piarc_fs::Replaced, &PlannedFile)> = Vec::new();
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
                ));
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
    let (session_id, owner, subagent) = super::subagents::checkpoint_owner(session, session_id);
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
        tracing::warn!(target: "piarc_core::checkpoints", session = %session_id, "recording a planned edit failed: {error}");
    }
}
