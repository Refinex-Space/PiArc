//! Persistent directory and checkout identity for workspace environment authorization.
use crate::error::Result;
use crate::sessions::environments::denied;
use piarc_fs::DirectoryBinding;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

// The catalog stores the spelling used by Git and Node. DirectoryBinding verifies the
// native canonical path, which includes the Windows verbatim prefix for drives and UNC.
fn native_directory(path: &Path) -> Result<PathBuf> {
    let native = std::fs::canonicalize(path).map_err(|_| denied("workspaceIdentityUnavailable"))?;
    if piarc_git::strip_verbatim(native.clone()) != path {
        return Err(denied("workspaceIdentityChanged"));
    }
    Ok(native)
}

/// Stable OS identity, paired with creation time to distinguish reuse after restart.
/// A missing creation timestamp cannot establish a persistent credential binding.
fn directory_stamp(path: &Path) -> Result<String> {
    let native = native_directory(path)?;
    let binding = DirectoryBinding::existing_directory(&native)
        .map_err(|_| denied("workspaceIdentityUnavailable"))?;
    let birth = std::fs::metadata(&native)
        .and_then(|m| m.created())
        .map_err(|_| denied("workspaceIdentityUnavailable"))?
        .duration_since(UNIX_EPOCH)
        .map_err(|_| denied("workspaceIdentityUnavailable"))?;
    binding
        .verify()
        .map_err(|_| denied("workspaceIdentityUnavailable"))?;
    let (volume, file) = binding.identity();
    Ok(format!("{volume}:{file}:{}", birth.as_nanos()))
}

pub(crate) fn fingerprint(path: &Path) -> Result<String> {
    let root = directory_stamp(path)?;
    let checkout = piarc_git::resolve(path).map_err(|_| denied("workspaceIdentityUnavailable"))?;
    let git = match checkout.kind {
        piarc_git::CheckoutKind::NotGit => String::from("none"),
        piarc_git::CheckoutKind::Repository => directory_stamp(&checkout.root.join(".git"))?,
        piarc_git::CheckoutKind::Independent | piarc_git::CheckoutKind::LinkedWorktree => {
            // Pin the actual per-worktree git directory as well as the workspace directory.
            let native = native_directory(&checkout.root)?;
            let marker = native.join(".git");
            let binding = DirectoryBinding::existing_directory(&native)
                .map_err(|_| denied("workspaceIdentityUnavailable"))?;
            let file = binding
                .open_file(&marker)
                .map_err(|_| denied("workspaceIdentityUnavailable"))?;
            use std::io::Read;
            let mut text = String::new();
            file.take(4097)
                .read_to_string(&mut text)
                .map_err(|_| denied("workspaceIdentityUnavailable"))?;
            if text.len() > 4096 {
                return Err(denied("workspaceIdentityUnavailable"));
            }
            let target = text
                .trim()
                .strip_prefix("gitdir:")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| denied("workspaceIdentityUnavailable"))?;
            let canonical = piarc_git::canonical(&checkout.root.join(target))
                .map_err(|_| denied("workspaceIdentityUnavailable"))?;
            directory_stamp(&canonical)?
        }
    };
    Ok(Sha256::digest(format!("{root}/{git}").as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}
