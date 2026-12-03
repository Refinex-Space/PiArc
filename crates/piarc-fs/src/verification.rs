//! Sample selected files through retained checkout handles.
use crate::{Access, Error, Scope, display};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Component, Path};
use std::time::UNIX_EPOCH;

/// One transcript window may recheck up to 64 distinct paths and two MiB in total.
const FILES: usize = 64;
const BYTES: u64 = 2 * 1024 * 1024;

/// Capture individual digests once across this page's observations. A missing normal file
/// has a distinct stamp. A redirect, denied access, a race or an exhausted budget has none.
#[must_use]
pub fn verification_files(scope: &Scope, paths: &[String]) -> BTreeMap<String, String> {
    let scope = scope.project_root();
    let mut remaining = BYTES;
    paths
        .iter()
        .take(FILES)
        .filter_map(|path| {
            Some((
                path.clone(),
                sample_file(&scope, Path::new(path), &mut remaining)?,
            ))
        })
        .collect()
}

fn sample_file(scope: &Scope, relative: &Path, remaining: &mut u64) -> Option<String> {
    if !relative
        .components()
        .all(|c| matches!(c, Component::Normal(_)))
    {
        return None;
    }
    let path = scope.root().join(relative);
    let bound = scope.bind(&display(&path), Access::Read).ok()?;
    if bound.path() != path {
        return None;
    }
    let mut handle = match bound.open_file() {
        Ok(handle) => handle,
        Err(Error::NotFound { .. }) => {
            bound.verify().ok()?;
            return Some("missing".into());
        }
        Err(_) => return None,
    };
    let before = handle.metadata().ok()?;
    if before.len() > *remaining {
        return None;
    }
    let modified = before.modified().ok()?;
    let mut bytes = Vec::new();
    (&mut handle)
        .take(*remaining + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    *remaining = remaining.saturating_sub(bytes.len() as u64);
    if before.len() != bytes.len() as u64 || handle.metadata().ok()?.modified().ok()? != modified {
        return None;
    }
    bound.verify().ok()?;
    let mut hash = Sha256::new();
    hash.update(
        modified
            .duration_since(UNIX_EPOCH)
            .ok()?
            .as_nanos()
            .to_le_bytes(),
    );
    hash.update(bytes);
    Some(crate::content::hex(&hash.finalize()))
}
