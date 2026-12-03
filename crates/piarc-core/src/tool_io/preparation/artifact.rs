//! Select from the product lock. Archive pathnames never become extraction destinations.
use flate2::read::GzDecoder;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, Read, Seek, Write};
use std::path::{Component, Path};
use std::sync::OnceLock;

const MAX_MEMBER: u64 = 160 * 1024 * 1024;
const MAX_EXPANDED: u64 = 600 * 1024 * 1024;
const MAX_ENTRIES: usize = 40_000;
#[derive(Deserialize)]
struct Lock {
    binaries: Binaries,
}
#[derive(Deserialize)]
struct Binaries {
    node: Node,
}
#[derive(Deserialize)]
struct Node {
    version: String,
    artefacts: BTreeMap<String, Artifact>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Artifact {
    pub url: String,
    pub size: u64,
    pub sha256: String,
    pub root: String,
    pub member_sha256: String,
}
pub(super) fn host() -> Option<(&'static str, &'static str, &'static Artifact)> {
    let platform = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "darwin-arm64",
        ("macos", "x86_64") => "darwin-x64",
        ("windows", "aarch64") => "win32-arm64",
        ("windows", "x86_64") => "win32-x64",
        _ => return None,
    };
    static LOCK: OnceLock<Option<Lock>> = OnceLock::new();
    let node = &LOCK
        .get_or_init(|| {
            serde_json::from_str(include_str!(
                "../../../../../third-party/binaries.lock.json"
            ))
            .ok()
        })
        .as_ref()?
        .binaries
        .node;
    Some((platform, &node.version, node.artefacts.get(platform)?))
}

pub(super) fn digest(mut input: impl Read) -> Result<String, &'static str> {
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 128 * 1024];
    let mut read = 0u64;
    loop {
        let n = input.read(&mut buffer).map_err(|_| "disk")?;
        if n == 0 {
            break;
        }
        read += n as u64;
        if read > MAX_MEMBER {
            return Err("integrity");
        }
        hash.update(&buffer[..n]);
    }
    if read == 0 || read > MAX_MEMBER {
        return Err("integrity");
    }
    Ok(piarc_checkpoint::to_hex(&hash.finalize().into()))
}

fn copy(entry: impl Read, size: u64, out: &mut impl Write) -> Result<(), &'static str> {
    if size == 0 || size > MAX_MEMBER {
        return Err("archive");
    }
    if io::copy(&mut entry.take(size + 1), out).map_err(|e| {
        if e.kind() == io::ErrorKind::StorageFull {
            "diskFull"
        } else {
            "archive"
        }
    })? != size
    {
        return Err("archive");
    }
    Ok(())
}

fn safe(path: &Path) -> bool {
    path.components()
        .all(|p| matches!(p, Component::Normal(_) | Component::CurDir))
        && !path.to_string_lossy().contains(['\\', ':'])
}

fn tar_node(file: File, wanted: &Path, out: &mut File) -> Result<(), &'static str> {
    let mut archive = tar::Archive::new(GzDecoder::new(file).take(MAX_EXPANDED + 1));
    let mut found = false;
    let mut total = 0u64;
    for (n, item) in archive
        .entries()
        .map_err(|_| "archive")?
        .raw(true)
        .enumerate()
    {
        let mut entry = item.map_err(|_| "archive")?;
        let path = entry.path().map_err(|_| "archive")?;
        total = total.saturating_add(entry.size()).saturating_add(512);
        if n >= MAX_ENTRIES || total > MAX_EXPANDED || !safe(&path) {
            return Err("archive");
        }
        if path == wanted {
            if found || !entry.header().entry_type().is_file() {
                return Err("archive");
            }
            let size = entry.size();
            copy(&mut entry, size, out)?;
            found = true;
        }
    }
    found.then_some(()).ok_or("archive")
}

fn zip_node(file: File, wanted: &Path, out: &mut File) -> Result<(), &'static str> {
    let mut archive = zip::ZipArchive::new(file).map_err(|_| "archive")?;
    if archive.len() > MAX_ENTRIES {
        return Err("archive");
    }
    let mut found = None;
    let mut total = 0u64;
    for i in 0..archive.len() {
        let entry = archive.by_index_raw(i).map_err(|_| "archive")?;
        let raw = entry.name().map_err(|_| "archive")?;
        let name = Path::new(raw.as_ref());
        total = total.saturating_add(entry.size());
        if total > MAX_EXPANDED || !safe(name) {
            return Err("archive");
        }
        if name == wanted {
            if found.is_some() || !entry.is_file() || entry.is_symlink() || entry.encrypted() {
                return Err("archive");
            }
            found = Some(i);
        }
    }
    let entry = archive
        .by_index(found.ok_or("archive")?)
        .map_err(|_| "archive")?;
    let size = entry.size();
    copy(entry, size, out)
}

pub(super) fn extract(
    mut archive: File,
    mut out: File,
    asset: &Artifact,
) -> Result<(), &'static str> {
    archive.rewind().map_err(|_| "disk")?;
    if archive.metadata().map_err(|_| "disk")?.len() != asset.size
        || digest(&archive)? != asset.sha256
    {
        return Err("integrity");
    }
    archive.rewind().map_err(|_| "disk")?;
    let root = Path::new(&asset.root);
    if asset.url.ends_with(".zip") {
        zip_node(archive, &root.join("node.exe"), &mut out)?;
    } else {
        tar_node(archive, &root.join("bin/node"), &mut out)?;
    }
    out.flush().map_err(|_| "disk")?;
    out.rewind().map_err(|_| "disk")?;
    if digest(&out)? != asset.member_sha256 {
        return Err("integrity");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        out.set_permissions(std::fs::Permissions::from_mode(0o500))
            .map_err(|_| "disk")?;
    }
    out.sync_all().map_err(|_| "disk")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    fn files(label: &str) -> (std::path::PathBuf, File, File) {
        let dir =
            std::env::temp_dir().join(format!("piarc h10 archive {label} {}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let open = |name| {
            File::options()
                .read(true)
                .write(true)
                .create_new(true)
                .open(dir.join(name))
                .unwrap()
        };
        let a = open("archive");
        let b = open("out");
        (dir, a, b)
    }

    #[test]
    fn a_tar_link_named_like_the_expected_member_is_never_followed() {
        let (dir, mut file, mut out) = files("tar-link");
        let gz = flate2::write::GzEncoder::new(&mut file, flate2::Compression::fast());
        let mut tar = tar::Builder::new(gz);
        let mut h = tar::Header::new_gnu();
        h.set_size(0);
        h.set_entry_type(tar::EntryType::Symlink);
        tar.append_link(&mut h, "node/bin/node", "../../untouched")
            .unwrap();
        tar.into_inner().unwrap().finish().unwrap();
        file.rewind().unwrap();
        assert_eq!(
            tar_node(file, Path::new("node/bin/node"), &mut out),
            Err("archive")
        );
        assert_eq!(out.metadata().unwrap().len(), 0);
        drop(out);
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn a_zip_with_an_escaping_entry_never_writes_outside_staging() {
        let (dir, mut file, mut out) = files("zip-path");
        let mut zip = zip::ZipWriter::new(&mut file);
        zip.start_file("../outside", zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(b"not extracted").unwrap();
        zip.finish().unwrap();
        file.rewind().unwrap();
        assert_eq!(
            zip_node(file, Path::new("root/node.exe"), &mut out),
            Err("archive")
        );
        assert_eq!(out.metadata().unwrap().len(), 0);
        drop(out);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_expansion_limit_is_checked_before_any_bytes_are_copied() {
        let (dir, file, mut out) = files("bounds");
        drop(file);
        assert_eq!(
            copy(Cursor::new(b"x"), MAX_MEMBER + 1, &mut out),
            Err("archive")
        );
        assert_eq!(out.metadata().unwrap().len(), 0);
        drop(out);
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn content_from_a_different_executable_cannot_satisfy_the_member_lock() {
        let (dir, mut file, out) = files("wrong-member");
        let mut zip = zip::ZipWriter::new(&mut file);
        zip.start_file("root/node.exe", zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(b"wrong image for target").unwrap();
        zip.finish().unwrap();
        file.rewind().unwrap();
        let asset = Artifact {
            url: "https://nodejs.org/test.zip".into(),
            root: "root".into(),
            size: file.metadata().unwrap().len(),
            sha256: digest(&file).unwrap(),
            member_sha256: "0".repeat(64),
        };
        assert_eq!(extract(file, out, &asset), Err("integrity"));
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn supplied_official_archives_yield_the_four_independently_pinned_members() {
        let Some(dir) = std::env::var_os("PIARC_H10_ARCHIVES") else {
            eprintln!(
                "NOT RUN four official archives: set PIARC_H10_ARCHIVES to the verified distribution directory"
            );
            return;
        };
        let lock: Lock = serde_json::from_str(include_str!(
            "../../../../../third-party/binaries.lock.json"
        ))
        .unwrap();
        for (platform, asset) in lock.binaries.node.artefacts {
            let archive =
                File::open(Path::new(&dir).join(asset.url.rsplit('/').next().unwrap())).unwrap();
            let (work, unused, out) = files(&platform);
            drop(unused);
            extract(archive, out, &asset).unwrap();
            println!(
                "{} {} {}",
                platform,
                std::fs::metadata(work.join("out")).unwrap().len(),
                asset.member_sha256
            );
            std::fs::remove_dir_all(work).unwrap();
        }
    }
    #[test]
    fn storage_exhaustion_during_extraction_reports_disk_full() {
        struct Full;
        impl Write for Full {
            fn write(&mut self, _: &[u8]) -> io::Result<usize> {
                Err(io::ErrorKind::StorageFull.into())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        assert_eq!(copy(Cursor::new(b"x"), 1, &mut Full), Err("diskFull"));
    }
}
