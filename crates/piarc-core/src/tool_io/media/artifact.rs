//! Validate the downloaded original before publishing a session-scoped content address.
use super::{Result, fail};
use piarc_protocol::ErrorKind;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

pub(super) const VIDEO_LIMIT: u64 = 128 * 1024 * 1024;
fn bad() -> piarc_protocol::ErrorObject {
    fail(ErrorKind::InvalidParams, "invalidMedia")
}
fn u32be(b: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_be_bytes(
        b.get(offset..offset.checked_add(4)?)?.try_into().ok()?,
    ))
}
fn u64be(b: &[u8], offset: usize) -> Option<u64> {
    Some(u64::from_be_bytes(
        b.get(offset..offset.checked_add(8)?)?.try_into().ok()?,
    ))
}

fn child<'a>(mut data: &'a [u8], kind: &[u8; 4]) -> Option<&'a [u8]> {
    while data.len() >= 8 {
        let size = usize::try_from(u32be(data, 0)?).ok()?;
        if size < 8 || size > data.len() {
            return None;
        }
        if data.get(4..8)? == kind {
            return Some(&data[8..size]);
        }
        data = &data[size..];
    }
    None
}

fn track_dimensions(mut data: &[u8]) -> Option<(u32, u32)> {
    while data.len() >= 8 {
        let size = usize::try_from(u32be(data, 0)?).ok()?;
        if size < 8 || size > data.len() {
            return None;
        }
        if &data[4..8] == b"trak" {
            let track = &data[8..size];
            let video = child(track, b"mdia")
                .and_then(|m| child(m, b"hdlr"))
                .and_then(|h| h.get(8..12))
                == Some(b"vide");
            if video {
                let header = child(track, b"tkhd")?;
                let offset = match header.first()? {
                    0 => 76,
                    1 => 88,
                    _ => return None,
                };
                let (w, h) = (
                    u32be(header, offset)? >> 16,
                    u32be(header, offset + 4)? >> 16,
                );
                return ((1..=8192).contains(&w) && (1..=8192).contains(&h)).then_some((w, h));
            }
        }
        data = &data[size..];
    }
    None
}

fn mp4(mut f: &std::fs::File, size: u64) -> Option<(u32, u32, f64)> {
    let mut offset = 0;
    let mut video = None;
    let mut payload = false;
    let mut count = 0;
    while offset < size {
        count += 1;
        if count > 8192 {
            return None;
        }
        f.seek(SeekFrom::Start(offset)).ok()?;
        let mut head = [0u8; 8];
        f.read_exact(&mut head).ok()?;
        let (length, header) = match u32be(&head, 0)? {
            0 => (size - offset, 8),
            1 => {
                let mut ext = [0; 8];
                f.read_exact(&mut ext).ok()?;
                (u64::from_be_bytes(ext), 16)
            }
            n => (u64::from(n), 8),
        };
        if length < header || length > size - offset || (offset == 0 && &head[4..] != b"ftyp") {
            return None;
        }
        if &head[4..] == b"mdat" && length > header {
            payload = true;
        }
        if &head[4..] == b"moov" {
            if length > 4 * 1024 * 1024 {
                return None;
            }
            let mut meta = vec![0; usize::try_from(length - header).ok()?];
            f.read_exact(&mut meta).ok()?;
            let h = child(&meta, b"mvhd")?;
            let (scale, duration) = match h.first()? {
                0 => (u32be(h, 12)?, u64::from(u32be(h, 16)?)),
                1 => (u32be(h, 20)?, u64be(h, 24)?),
                _ => return None,
            };
            let secs = duration as f64 / f64::from(scale);
            if !(0.01..=120.).contains(&secs) {
                return None;
            }
            let (w, h) = track_dimensions(&meta)?;
            video = Some((w, h, secs));
        }
        offset += length;
    }
    video.filter(|_| payload)
}

fn metadata(file: &std::fs::File, mime: &str, size: u64) -> Result<Value> {
    if mime.starts_with("audio/") {
        if size > 16 * 1024 * 1024 {
            return Err(bad());
        }
        let bytes = bounded_bytes(file, size)?;
        let secs = super::audio::duration(mime, &bytes)
            .filter(|s| *s <= 1200.)
            .ok_or_else(bad)?;
        return Ok(json!({"seconds":secs}));
    }
    if mime == "video/mp4" {
        let (w, h, secs) = mp4(file, size).ok_or_else(bad)?;
        return Ok(json!({"width":w,"height":h,"seconds":secs}));
    }
    if size > piarc_fs::project::images::MAX_IMAGE_BYTES as u64 {
        return Err(bad());
    }
    let bytes = bounded_bytes(file, size)?;
    let (actual, w, h) = piarc_fs::project::images::generated_image(&bytes).map_err(|_| bad())?;
    if actual != mime {
        return Err(bad());
    }
    Ok(json!({"width":w,"height":h}))
}

pub(super) fn digest(data: &[u8]) -> String {
    piarc_checkpoint::to_hex(&Sha256::digest(data).into())
}

fn bounded_bytes(mut f: &std::fs::File, size: u64) -> Result<Vec<u8>> {
    f.rewind().map_err(super::disk)?;
    let mut b = Vec::new();
    f.take(size + 1).read_to_end(&mut b).map_err(super::disk)?;
    if b.len() as u64 != size {
        return Err(bad());
    }
    Ok(b)
}
/// The producer writes to an exclusive handle. Decode, validation, publication and cleanup
/// refer to that same file and its retained parent directory.
pub(super) struct Original {
    dir: piarc_fs::DirectoryBinding,
    path: std::path::PathBuf,
    name: String,
    identity: (u64, u64),
    pub file: std::fs::File,
}
impl Original {
    pub(super) fn new(data: &Path, session: &str, job: &str) -> Result<Self> {
        let root = data.canonicalize().map_err(super::disk)?;
        let dir = piarc_fs::DirectoryBinding::existing_directory(&root)
            .and_then(|d| d.private_child("sessions", true))
            .and_then(|d| d.private_child(session, true))
            .and_then(|d| d.private_child("media", true))
            .map_err(|e| e.to_error_object())?;
        let path = root.join("sessions").join(session).join("media");
        let name = format!("{job}.part");
        if path.join(&name).try_exists().map_err(super::disk)? {
            let stale = dir
                .open_file(&path.join(&name))
                .map_err(|e| e.to_error_object())?;
            let id = piarc_fs::DirectoryBinding::file_id(&stale).map_err(super::disk)?;
            drop(stale);
            dir.remove_owned_file(&name, id)
                .map_err(|e| e.to_error_object())?;
        }
        let file = dir
            .new_private_file(&name)
            .map_err(|e| e.to_error_object())?;
        let identity = piarc_fs::DirectoryBinding::file_id(&file).map_err(super::disk)?;
        Ok(Self {
            dir,
            path,
            name,
            identity,
            file,
        })
    }
    pub(super) fn commit(self, mime: &str, size: u64, hash: &str) -> Result<Value> {
        self.file.sync_all().map_err(super::disk)?;
        if self.file.metadata().map_err(super::disk)?.len() != size {
            return Err(bad());
        }
        let mut meta = metadata(&self.file, mime, size)?;
        if !self
            .dir
            .publish_digest(&self.name, self.identity, hash)
            .map_err(|e| e.to_error_object())?
        {
            let existing = self
                .dir
                .open_file(&self.path.join(hash))
                .map_err(|e| e.to_error_object())?;
            if existing.metadata().map_err(super::disk)?.len() != size
                || super::reference::digest_file(existing, size)? != hash
            {
                return Err(bad());
            }
        }
        meta["mime"] = json!(mime);
        meta["bytes"] = json!(size);
        meta["hash"] = json!(hash);
        Ok(meta)
    }
}
impl Drop for Original {
    fn drop(&mut self) {
        if self
            .dir
            .remove_owned_file(&self.name, self.identity)
            .is_err()
        {
            tracing::warn!("cannot clean up private media staging file");
        }
    }
}
