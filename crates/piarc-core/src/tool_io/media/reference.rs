//! Release an independent, verified scratch copy for a separately authorized project operation.
use super::*;
use piarc_protocol::media::MediaRunParams;
use std::io::Read;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Reference {
    generation_id: Option<String>,
    action: Action,
}
#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Action {
    List,
    Status,
    PrepareCopy,
}

impl ToolIo {
    pub(super) async fn media_reference(&self, p: MediaRunParams, peer: &Peer) -> Result<Value> {
        self.claim_native_tool(
            "MediaArtifact",
            &p.session_id,
            &p.tool_call_id,
            &p.input,
            peer,
        )?;
        let request: Reference = serde_json::from_value(Value::Object(p.input))
            .map_err(|_| runway::invalid("Invalid media reference."))?;
        let session = self.session(&p.session_id)?;
        if session.subagent.is_some() || !policy::computer_trusted(self, &session).await? {
            return Err(fail(ErrorKind::PermissionDenied, "mediaPolicyDenied"));
        }
        if request.action == Action::List {
            let owner = p.session_id.clone();
            let rows = self
                .services()?
                .storage
                .run(move |s| s.recent_session_media(&owner))
                .await
                .map_err(db)?
                .map_err(sql)?;
            let list=rows.iter().map(|j|json!({"id":j.id,"phase":j.state["phase"],"kind":j.state["kind"],"source":j.state["provider"]})).collect::<Vec<_>>();
            return Ok(
                json!({"id":"session","phase":"completed","provider":"session","revision":0,"artifacts":list}),
            );
        }
        let id = request
            .generation_id
            .ok_or_else(|| runway::invalid("Expected a session artifact ID."))?;
        let session_id = p.session_id.clone();
        let job = self
            .services()?
            .storage
            .run(move |s| s.session_media_job(&session_id, &id))
            .await
            .map_err(db)?
            .map_err(sql)?
            .ok_or_else(|| runway::invalid("No such artifact on this session branch."))?;
        let mut result = public(&job);
        if request.action == Action::Status {
            return Ok(result);
        }
        if self.environment_mode(&p.session_id)? == piarc_protocol::policy::PermissionMode::Plan {
            return Err(fail(ErrorKind::PermissionDenied, "planMode"));
        }
        let path = self.prepare_media_copy(&p.session_id, &job).await?;
        result["sourcePath"] = json!(path);
        Ok(result)
    }
    async fn prepare_media_copy(&self, session: &str, job: &MediaJob) -> Result<PathBuf> {
        let a = &job.state["artifact"];
        let hash = a["hash"]
            .as_str()
            .filter(|s| is_hash(s))
            .ok_or_else(|| runway::invalid("Artifact not ready."))?
            .to_owned();
        let ext = match a["mime"].as_str() {
            Some("image/png") => "png",
            Some("image/jpeg") => "jpg",
            Some("image/webp") => "webp",
            Some("video/mp4") => "mp4",
            Some("audio/mpeg") => "mp3",
            Some("audio/wav" | "audio/x-wav") => "wav",
            _ => return Err(runway::invalid("Unknown original format.")),
        };
        let bytes = a["bytes"]
            .as_u64()
            .filter(|n| *n <= artifact::VIDEO_LIMIT)
            .ok_or_else(|| runway::invalid("Invalid artifact size."))?;
        let root = self.config.data_dir.clone();
        let session_id = session.to_owned();
        let path = tokio::task::spawn_blocking(move || {
            let dir = root
                .canonicalize()
                .map_err(disk)?
                .join("sessions")
                .join(&session_id);
            let src = dir.join("media");
            let target = dir.join("tmp");
            let source = piarc_fs::DirectoryBinding::existing_directory(&src)
                .map_err(|e| e.to_error_object())?;
            let tmp = piarc_fs::DirectoryBinding::existing_directory(&target)
                .map_err(|e| e.to_error_object())?;
            let name = format!("generated-{hash}.{ext}");
            let path = target.join(&name);
            if path.try_exists().map_err(disk)? {
                let f = tmp.open_file(&path).map_err(|e| e.to_error_object())?;
                if f.metadata().map_err(disk)?.len() != bytes || digest_file(f, bytes)? != hash {
                    return Err(runway::invalid(
                        "The scratch copy was changed. Remove it before preparing a new copy.",
                    ));
                }
                return Ok(path);
            }
            let input = source
                .open_file(&src.join(&hash))
                .map_err(|e| e.to_error_object())?;
            let mut output = tmp
                .new_private_file(&name)
                .map_err(|e| e.to_error_object())?;
            let identity = piarc_fs::DirectoryBinding::file_id(&output).map_err(disk)?;
            let copied = std::io::copy(&mut input.take(bytes + 1), &mut output)
                .map_err(disk)
                .and_then(|n| {
                    if n == bytes {
                        output.sync_all().map_err(disk)
                    } else {
                        Err(runway::invalid("Original size changed."))
                    }
                });
            drop(output);
            if let Err(e) = copied {
                tmp.remove_owned_file(&name, identity)
                    .map_err(|e| e.to_error_object())?;
                return Err(e);
            }
            let f = tmp.open_file(&path).map_err(|e| e.to_error_object())?;
            if digest_file(f, bytes)? != hash {
                tmp.remove_owned_file(&name, identity)
                    .map_err(|e| e.to_error_object())?;
                return Err(runway::invalid("Media copy failed its digest check."));
            }
            Ok(path)
        })
        .await
        .map_err(|_| fail(ErrorKind::InternalError, "mediaExportFailed"))??;
        Ok(path)
    }
}
pub(super) fn digest_file(file: std::fs::File, size: u64) -> Result<String> {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    let mut reader = file.take(size + 1);
    let mut buffer = [0u8; 32768];
    loop {
        let n = reader.read(&mut buffer).map_err(disk)?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
    }
    Ok(piarc_checkpoint::to_hex(&hash.finalize().into()))
}

impl ToolIo {
    /// Register only images from a delivered user message. Unsent composer drafts never appear.
    pub(crate) async fn remember_media_attachments(
        &self,
        session: &str,
        turn: &str,
        raw: &Value,
    ) -> Result<()> {
        if raw.as_array().is_none_or(Vec::is_empty) || self.media_budget()? == 0 {
            return Ok(());
        }
        let attachments: Vec<piarc_protocol::input::InputAttachment> =
            serde_json::from_value(raw.clone())
                .map_err(|_| runway::invalid("Invalid session attachment."))?;
        for a in attachments.into_iter().filter(|a| {
            a.kind == piarc_protocol::input::AttachmentKind::Image
                && a.blob.size <= 3_700_000
                && is_hash(&a.blob.sha256)
        }) {
            let token = format!("att-{}", a.blob.sha256);
            if self.media_by_call(session, turn, &token).await?.is_some() {
                continue;
            }
            let hash = a.blob.sha256.clone();
            let data = self.config.data_dir.clone();
            let owner = session.to_owned();
            let meta = tokio::task::spawn_blocking(move || {
                let stored = data.join("sessions").join(&owner).join("attachments");
                let root = data
                    .canonicalize()
                    .map_err(disk)?
                    .join("sessions")
                    .join(&owner);
                let dir = root.join("attachments");
                let parent = std::path::Path::new(&a.blob.path).parent();
                let checked = if parent == Some(dir.as_path()) {
                    &dir
                } else {
                    &stored
                };
                crate::composer::attachments::check_refs(std::slice::from_ref(&a), checked)
                    .map_err(db)?;
                let file = std::path::Path::new(&a.blob.path);
                let leaf = file
                    .file_name()
                    .ok_or_else(|| runway::invalid("Invalid attachment name."))?;
                let binding = piarc_fs::DirectoryBinding::existing_directory(&dir)
                    .map_err(|e| e.to_error_object())?;
                let input = binding
                    .open_file(&dir.join(leaf))
                    .map_err(|e| e.to_error_object())?;
                let mut bytes = Vec::new();
                input
                    .take(a.blob.size + 1)
                    .read_to_end(&mut bytes)
                    .map_err(disk)?;
                if bytes.len() as u64 != a.blob.size || artifact::digest(&bytes) != hash {
                    return Err(runway::invalid("Attachment changed."));
                }
                let mut original = artifact::Original::new(
                    &data,
                    &owner,
                    &crate::sessions::new_session_id().map_err(db)?,
                )?;
                std::io::Write::write_all(&mut original.file, &bytes).map_err(disk)?;
                original.commit(&a.mime_type, bytes.len() as u64, &hash)
            })
            .await
            .map_err(|_| fail(ErrorKind::InternalError, "mediaAttachmentFailed"))??;
            let j = MediaJob {
                id: crate::sessions::new_session_id().map_err(db)?,
                session: session.into(),
                turn: turn.into(),
                call: token.clone(),
                created: crate::storage::now_ms(),
                revision: 0,
                state: json!({"kind":"image","sourceGeneration":token,"provider":"attachment","model":"attachment","phase":"completed","artifact":meta}),
            };
            self.services()?
                .storage
                .run(move |s| s.add_inherited_media(&j))
                .await
                .map_err(db)?
                .map_err(sql)?;
        }
        Ok(())
    }
}
