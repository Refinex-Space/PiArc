//! Persistent directory and checkout identity for workspace environment authorization.
use crate::error::Result;
use crate::sessions::environments::denied;
use piarc_fs::DirectoryBinding;
use sha2::{Digest, Sha256};
use std::path::Path;
use std::time::UNIX_EPOCH;
/// Stable OS identity, paired with creation time to distinguish reuse after restart.
/// A missing creation timestamp cannot establish a persistent credential binding.
fn directory_stamp(path: &Path) -> Result<String> {
    let binding = DirectoryBinding::existing_directory(path)
        .map_err(|_| denied("workspaceIdentityUnavailable"))?;
    let birth = std::fs::metadata(path)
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
    let canonical =
        piarc_git::canonical(path).map_err(|_| denied("workspaceIdentityUnavailable"))?;
    if canonical != path {
        return Err(denied("workspaceIdentityChanged"));
    }
    let root = directory_stamp(path)?;
    let checkout = piarc_git::resolve(path).map_err(|_| denied("workspaceIdentityUnavailable"))?;
    let git = match checkout.kind {
        piarc_git::CheckoutKind::NotGit => String::from("none"),
        piarc_git::CheckoutKind::Repository => directory_stamp(&checkout.root.join(".git"))?,
        piarc_git::CheckoutKind::Independent | piarc_git::CheckoutKind::LinkedWorktree => {
            // Pin the actual per-worktree git directory as well as the workspace directory.
            let marker = checkout.root.join(".git");
            let binding = DirectoryBinding::existing_directory(&checkout.root)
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
