//! Persistent directory and checkout identity for workspace environment authorization.
use crate::error::Result;
use crate::sessions::environments::denied;
use piarc_fs::DirectoryBinding;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

// The catalog stores the spelling used by Git and Node. DirectoryBinding verifies the
// native canonical path, which includes the Windows verbatim prefix for drives and UNC.
// Callers reach this from both spellings: the session catalog holds the plain one, the file
// scope keeps its roots verbatim (W2). Both are compared plain, so only a directory that
// really moved, was replaced or is spelled differently on disk counts as changed.
fn native_directory(path: &Path) -> Result<PathBuf> {
    let native = std::fs::canonicalize(path).map_err(|_| denied("workspaceIdentityUnavailable"))?;
    if piarc_git::strip_verbatim(native.clone()) != piarc_git::strip_verbatim(path.to_owned()) {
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

#[cfg(test)]
mod tests {
    use super::fingerprint;

    /// The session catalog holds the plain spelling of a workspace, the file scope the native
    /// one, which on Windows carries the `\\?\` prefix (W2). A goal drafted through the scope
    /// is read back through the catalog, so both have to name the same identity.
    #[test]
    fn the_native_and_plain_spellings_of_a_directory_have_one_identity() {
        let dir = std::env::temp_dir().join(format!("piarc identity {}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("directory");
        let native = std::fs::canonicalize(&dir).expect("native spelling");
        let plain = piarc_git::strip_verbatim(native.clone());
        assert_eq!(
            fingerprint(&plain).expect("plain spelling"),
            fingerprint(&native).expect("native spelling")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
