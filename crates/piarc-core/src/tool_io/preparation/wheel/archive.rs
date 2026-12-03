//! Parse only a pure, single-module distribution; RECORD is also the uninstall manifest.
use super::{MAX_WHEEL, Step};
use base64::Engine as _;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::io::{Cursor, Read};

fn field<'a>(text: &'a str, name: &str) -> Option<&'a str> {
    let mut fields = text
        .lines()
        .take_while(|line| !line.is_empty())
        .filter_map(|line| line.split_once(':'))
        .filter(|(k, _)| *k == name);
    let (_, value) = fields.next()?;
    fields.next().is_none().then(|| value.trim())
}

pub(super) fn unpack(bytes: &[u8], name: &str, version: &str) -> Step<BTreeMap<String, Vec<u8>>> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| "unsupportedWheel")?;
    if zip.len() != 4 {
        return Err("unsupportedWheel");
    }
    let info = format!("{name}-{version}.dist-info");
    let (metadata, wheel, record) = (
        format!("{info}/METADATA"),
        format!("{info}/WHEEL"),
        format!("{info}/RECORD"),
    );
    let mut allowed = BTreeSet::from([
        metadata.clone(),
        wheel.clone(),
        record.clone(),
        format!("{name}.py"),
        format!("{name}/__init__.py"),
    ]);
    let mut files = BTreeMap::new();
    let mut remaining = MAX_WHEEL;
    for i in 0..zip.len() {
        let member = zip.by_index(i).map_err(|_| "unsupportedWheel")?;
        let path = member.name().map_err(|_| "unsupportedWheel")?.into_owned();
        if !allowed.remove(&path) || member.is_symlink() || member.size() > remaining {
            return Err("unsupportedWheel");
        }
        let mut data = vec![];
        member
            .take(remaining + 1)
            .read_to_end(&mut data)
            .map_err(|_| "unsupportedWheel")?;
        remaining = remaining
            .checked_sub(data.len() as u64)
            .ok_or("unsupportedWheel")?;
        files.insert(path, data);
    }
    let as_text = |key: &str| {
        files
            .get(key)
            .and_then(|b| std::str::from_utf8(b).ok())
            .ok_or("unsupportedWheel")
    };
    let meta = as_text(&metadata)?;
    let tags = as_text(&wheel)?;
    if field(meta, "Name").is_none_or(|n| n.replace('-', "_") != name)
        || field(meta, "Version") != Some(version)
        || !matches!(
            field(meta, "Metadata-Version"),
            Some("2.1" | "2.2" | "2.3" | "2.4")
        )
        || meta
            .lines()
            .take_while(|line| !line.is_empty())
            .any(|line| {
                line.split_once(':').is_none_or(|(key, _)| {
                    !matches!(key, "Metadata-Version" | "Name" | "Version" | "Summary")
                })
            })
        || field(tags, "Wheel-Version") != Some("1.0")
        || field(tags, "Root-Is-Purelib") != Some("true")
        || field(tags, "Tag") != Some("py3-none-any")
    {
        return Err("unsupportedWheel");
    }
    let rows: Vec<_> = as_text(&record)?.lines().collect();
    let expected: BTreeSet<_> = files
        .iter()
        .map(|(path, data)| {
            if path == &record {
                format!("{path},,")
            } else {
                let hash =
                    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(data));
                format!("{path},sha256={hash},{}", data.len())
            }
        })
        .collect();
    if rows.len() != expected.len() || !expected.iter().all(|row| rows.contains(&row.as_str())) {
        return Err("invalidRecord");
    }
    Ok(files)
}
