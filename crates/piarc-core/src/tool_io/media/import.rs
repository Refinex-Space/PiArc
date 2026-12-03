//! Staging handles belong to Core. No path supplied by an MCP server is ever opened.
use super::*;
use piarc_protocol::media::{ImportStep, McpMediaRef, MediaImportParams, MediaImportResult};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{Read, Seek, Write},
    time::Duration,
};
pub(in crate::tool_io) struct Stage {
    session: String,
    call: String,
    index: u8,
    expected: u64,
    mime: String,
    directory: piarc_fs::DirectoryBinding,
    name: String,
    identity: (u64, u64),
    file: File,
}
impl Drop for Stage {
    fn drop(&mut self) {
        if self
            .directory
            .remove_owned_file(&self.name, self.identity)
            .is_err()
        {
            tracing::warn!("could not unlink media staging file");
        }
    }
}
fn kind(mime: &str) -> Option<&'static str> {
    match mime {
        "image/png" | "image/jpeg" | "image/webp" => Some("image"),
        "video/mp4" => Some("video"),
        "audio/mpeg" | "audio/wav" | "audio/x-wav" => Some("audio"),
        _ => None,
    }
}
impl ToolIo {
    pub(in crate::tool_io) async fn import_media(
        &self,
        p: MediaImportParams,
        peer: Peer,
    ) -> Result<Value> {
        let session = self.session(&p.session_id)?;
        self.require_mcp_owner(
            &p.session_id,
            &p.tool_call_id,
            &p.server,
            &p.server_tool,
            &peer,
        )?;
        let turn = session
            .root_turn()
            .ok_or_else(|| runway::invalid("No active MCP media call."))?;
        if session.subagent.is_some() {
            return Err(fail(
                ErrorKind::PermissionDenied,
                "Child media import unavailable",
            ));
        }
        let reply = match &p.step {
            ImportStep::Open { index, mime, bytes } => {
                self.open_media_transfer(&p, peer, *index, mime.clone(), *bytes)
                    .await?
            }
            ImportStep::Seal { ticket } => self.seal_media_transfer(&p, turn, ticket).await?,
        };
        super::super::to_value(&reply)
    }
    async fn open_media_transfer(
        &self,
        p: &MediaImportParams,
        peer: Peer,
        index: u8,
        mime: String,
        bytes: u64,
    ) -> Result<MediaImportResult> {
        let media = kind(&mime).ok_or_else(|| runway::invalid("Unsupported MCP media type."))?;
        let limit = if media == "image" {
            8 * 1024 * 1024
        } else {
            16 * 1024 * 1024
        };
        if index >= 4 || bytes == 0 || bytes > limit {
            return Err(runway::invalid("MCP media size or count exceeded."));
        }
        let owner = p.session_id.clone();
        let (used, total) = self
            .services()?
            .storage
            .run(move |s| s.media_storage_used(&owner))
            .await
            .map_err(db)?
            .map_err(sql)?;
        let staging = super::super::lock(&self.media_imports)
            .values()
            .map(|s| s.expected)
            .sum::<u64>();
        if used.saturating_add_unsigned(staging + bytes) > 512 * 1024 * 1024
            || total.saturating_add_unsigned(staging + bytes) > 2 * 1024 * 1024 * 1024
        {
            return Err(fail(ErrorKind::Busy, "mediaStorageQuota"));
        }
        let ticket = crate::sessions::new_session_id().map_err(db)?;
        let name = format!("mcp-media-{ticket}");
        let data = self.config.data_dir.clone();
        let session_id = p.session_id.clone();
        let bind = tokio::task::spawn_blocking(move || {
            let dir = data
                .canonicalize()
                .map_err(disk)?
                .join("sessions")
                .join(session_id)
                .join("tmp");
            std::fs::create_dir_all(&dir).map_err(disk)?;
            let directory = piarc_fs::DirectoryBinding::existing_directory(&dir)
                .map_err(|e| e.to_error_object())?;
            let file = directory
                .new_private_file(&name)
                .map_err(|e| e.to_error_object())?;
            let identity = piarc_fs::DirectoryBinding::file_id(&file).map_err(disk)?;
            Ok::<_, ErrorObject>((directory, file, name, identity))
        })
        .await
        .map_err(|_| fail(ErrorKind::InternalError, "mediaStagingFailed"))??;
        let stage = Stage {
            session: p.session_id.clone(),
            call: p.tool_call_id.clone(),
            index,
            expected: bytes,
            mime,
            directory: bind.0,
            file: bind.1,
            name: bind.2,
            identity: bind.3,
        };
        {
            let mut stages = super::super::lock(&self.media_imports);
            if stages.len() >= 8 {
                return Err(fail(ErrorKind::Busy, "Too many MCP transfers."));
            }
            stages.insert(ticket.clone(), stage);
        }
        let stages = self.media_imports.clone();
        let key = ticket.clone();
        tokio::spawn(async move {
            tokio::select! {()=peer.closed()=>{},()=tokio::time::sleep(Duration::from_secs(60))=>{}}
            let retired = super::super::lock(&stages).remove(&key);
            drop(retired);
        });
        Ok(MediaImportResult::Open { ticket })
    }
    async fn seal_media_transfer(
        &self,
        p: &MediaImportParams,
        turn: String,
        ticket: &str,
    ) -> Result<MediaImportResult> {
        let stage = {
            let mut entries = super::super::lock(&self.media_imports);
            if !entries
                .get(ticket)
                .is_some_and(|s| s.session == p.session_id && s.call == p.tool_call_id)
            {
                return Err(runway::invalid("Unknown media transfer."));
            }
            entries
                .remove(ticket)
                .ok_or_else(|| runway::invalid("Expired media transfer."))?
        };
        let id = crate::sessions::new_session_id().map_err(db)?;
        let media = kind(&stage.mime).ok_or_else(|| runway::invalid("Invalid media type."))?;
        let index = stage.index;
        let data = self.config.data_dir.clone();
        let owner = p.session_id.clone();
        let file_id = id.clone();
        let meta = tokio::task::spawn_blocking(move || seal_staging(stage, data, owner, file_id))
            .await
            .map_err(|_| fail(ErrorKind::InternalError, "mediaImportFailed"))??;
        let call = format!("{}#media-{index}", p.tool_call_id);
        let job = MediaJob {
            id: id.clone(),
            session: p.session_id.clone(),
            turn: turn.clone(),
            call: call.clone(),
            created: crate::storage::now_ms(),
            revision: 0,
            state: json!({"provider":"mcp","model":p.server,"serverTool":p.server_tool,"sourceCall":p.tool_call_id,"kind":media,"phase":"completed","artifact":meta}),
        };
        self.services()?
            .storage
            .run(move |s| s.add_inherited_media(&job))
            .await
            .map_err(db)?
            .map_err(sql)?;
        let stored = self
            .media_by_call(&p.session_id, &turn, &call)
            .await?
            .ok_or_else(|| runway::invalid("Missing MCP artifact."))?;
        Ok(MediaImportResult::Sealed {
            artifact: McpMediaRef {
                id: stored.id,
                kind: media.into(),
                index,
            },
        })
    }
}

fn seal_staging(mut stage: Stage, data: PathBuf, owner: String, file_id: String) -> Result<Value> {
    if stage.file.metadata().map_err(disk)?.len() != stage.expected {
        return Err(runway::invalid("Incomplete MCP media."));
    }
    let mut original = artifact::Original::new(&data, &owner, &file_id)?;
    let mut digest = Sha256::new();
    let mut n = 0u64;
    let mut buffer = [0u8; 32768];
    stage.file.rewind().map_err(disk)?;
    loop {
        let count = stage.file.read(&mut buffer).map_err(disk)?;
        if count == 0 {
            break;
        }
        n += count as u64;
        if n > stage.expected {
            return Err(runway::invalid("MCP media grew during transfer."));
        }
        original.file.write_all(&buffer[..count]).map_err(disk)?;
        digest.update(&buffer[..count]);
    }
    if n != stage.expected {
        return Err(runway::invalid("MCP media was truncated."));
    }
    original.commit(
        &stage.mime,
        n,
        &piarc_checkpoint::to_hex(&digest.finalize().into()),
    )
}
