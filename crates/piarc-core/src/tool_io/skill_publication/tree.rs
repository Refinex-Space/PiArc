//! Pin all bytes, file modes and relative names before showing a publication to the user.
use super::{ErrorObject, invalid, problem};
use piarc_fs::DirectoryBinding;
use piarc_protocol::skills::SkillPublicationKind;
use std::collections::{BTreeMap, BTreeSet};
#[cfg(unix)]
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use unicode_normalization::UnicodeNormalization;

const MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_ENTRIES: usize = 1024;

#[derive(PartialEq, Eq)]
pub(super) struct Member {
    bytes: Vec<u8>,
    executable: bool,
}
#[derive(PartialEq, Eq, Default)]
pub(super) struct Tree {
    pub files: BTreeMap<PathBuf, Member>,
    pub directories: BTreeSet<PathBuf>,
}
pub(super) fn portable_part(s: &str) -> bool {
    let stem = s.split('.').next().unwrap_or("").to_ascii_uppercase();
    !s.is_empty()
        && !s.ends_with(['.', ' '])
        && !s.eq_ignore_ascii_case(".git")
        && !s
            .chars()
            .any(|c| c.is_control() || "\\/:*?\"<>|".contains(c))
        && !matches!(stem.as_str(), "CON" | "NUL" | "AUX" | "PRN")
        && !(stem.len() == 4
            && (stem.starts_with("LPT") || stem.starts_with("COM"))
            && stem.as_bytes()[3].is_ascii_digit())
}

impl Tree {
    pub fn capture(root: &Path, denied: &dyn Fn(&Path) -> bool) -> Result<Self, ErrorObject> {
        Self::read(root, denied, false)
    }

    pub fn source(root: &Path, denied: &dyn Fn(&Path) -> bool) -> Result<Self, ErrorObject> {
        Self::read(root, denied, true)
    }

    fn read(
        root: &Path,
        denied: &dyn Fn(&Path) -> bool,
        source: bool,
    ) -> Result<Self, ErrorObject> {
        let mut tree = Self::default();
        let binding = DirectoryBinding::existing_directory(root).map_err(problem)?;
        let mut remaining = MAX_BYTES;
        let mut pending = vec![PathBuf::new()];
        while let Some(rel) = pending.pop() {
            let here = root.join(&rel);
            let held = DirectoryBinding::existing_directory(&here).map_err(problem)?;
            let mut siblings = BTreeSet::new();
            for item in held.entries().map_err(problem)? {
                let item = item.map_err(problem)?;
                let name = item
                    .file_name()
                    .into_string()
                    .map_err(|_| invalid("A skill filename is not UTF-8."))?;
                // A repository may itself be a skill. Its VCS database is not a bundle resource.
                if source && rel.as_os_str().is_empty() && name.eq_ignore_ascii_case(".git") {
                    continue;
                }
                if !portable_part(&name) || !siblings.insert(name.to_lowercase()) {
                    return Err(invalid(
                        "The skill contains a reserved name or a filename collision.",
                    ));
                }
                let child = rel.join(name);
                if tree.files.len() + tree.directories.len() >= MAX_ENTRIES
                    || child.components().count() > 32
                {
                    return Err(invalid(
                        "Skill directory exceeds the entry or nesting limit.",
                    ));
                }
                let file = root.join(&child);
                if denied(&file) {
                    return Err(invalid("Read policy prevents inspecting the entire skill."));
                }
                let kind = item.file_type().map_err(problem)?;
                if kind.is_dir() {
                    tree.directories.insert(child.clone());
                    pending.push(child);
                } else if kind.is_file() {
                    let f = held.open_file(&file).map_err(problem)?;
                    let meta = f.metadata().map_err(problem)?;
                    if meta.len() > remaining as u64 {
                        return Err(invalid("Skill exceeds 16 MiB."));
                    }
                    #[cfg(unix)]
                    let executable = {
                        use std::os::unix::fs::PermissionsExt as _;
                        meta.permissions().mode() & 0o111 != 0
                    };
                    #[cfg(not(unix))]
                    let executable = false;
                    let mut bytes = Vec::new();
                    f.take(remaining as u64 + 1)
                        .read_to_end(&mut bytes)
                        .map_err(problem)?;
                    remaining = remaining
                        .checked_sub(bytes.len())
                        .ok_or_else(|| invalid("Skill exceeds 16 MiB."))?;
                    tree.files.insert(child, Member { bytes, executable });
                } else {
                    return Err(invalid(
                        "Skill trees must contain only ordinary files and directories.",
                    ));
                }
            }
            held.verify().map_err(problem)?;
        }
        binding.verify().map_err(problem)?;
        Ok(tree)
    }
    pub fn entry(&self) -> Result<&str, ErrorObject> {
        let md = &self
            .files
            .get(Path::new("SKILL.md"))
            .ok_or_else(|| invalid("The selected directory needs a SKILL.md."))?
            .bytes;
        if md.len() as u64 > piarc_config::skills::MAX_FILE_BYTES {
            return Err(invalid("SKILL.md exceeds the loader limit."));
        }
        std::str::from_utf8(md).map_err(problem)
    }
    pub fn describe(
        &self,
        directory_name: &str,
        kind: SkillPublicationKind,
    ) -> Result<(String, String), ErrorObject> {
        let doc = piarc_config::frontmatter::split(self.entry()?);
        let map = piarc_config::frontmatter::mapping(
            doc.yaml
                .ok_or_else(|| invalid("SKILL.md needs YAML frontmatter."))?,
        )
        .map_err(|e| invalid(&e.message))?;
        let field = |name: &str| {
            map.get(name)
                .and_then(|v| v.as_str())
                .filter(|v| !v.trim().is_empty())
        };
        let name = match field("name") {
            Some(name) => name,
            None if !map.contains_key("name") && kind == SkillPublicationKind::Install => {
                directory_name
            }
            None => return Err(invalid("A skill name is required.")),
        };
        let desc =
            field("description").ok_or_else(|| invalid("A skill description is required."))?;
        if !portable_part(name) || !piarc_config::skills::valid_name(name) {
            return Err(invalid("Invalid skill name."));
        }
        if kind == SkillPublicationKind::Create {
            let normalized: String = name.nfkc().collect();
            if !normalized.chars().eq(directory_name.nfkc())
                || normalized != normalized.to_lowercase()
                || normalized.chars().count() > 64
                || !normalized.chars().all(|c| c.is_alphanumeric() || c == '-')
                || name.starts_with('-')
                || name.ends_with('-')
                || name.contains("--")
                || desc.chars().count() > 1024
                || doc.body.trim().is_empty()
            {
                return Err(invalid(
                    "Use a matching 1–64 character lowercase name, a 1–1024 character description, and Markdown instructions.",
                ));
            }
            if map.contains_key("allowed-tools") && field("allowed-tools").is_none() {
                return Err(invalid(
                    "Portable allowed-tools must be a space-separated string.",
                ));
            }
            for key in ["compatibility", "license"] {
                if map.contains_key(key)
                    && field(key).is_none_or(|v| key == "compatibility" && v.chars().count() > 500)
                {
                    return Err(invalid(&format!("Invalid {key}.")));
                }
            }
            if map.get("metadata").is_some_and(|v| {
                v.as_object()
                    .is_none_or(|m| m.values().any(|v| !v.is_string()))
            }) {
                return Err(invalid("metadata must map strings to strings."));
            }
        }
        let mut effects = String::new();
        for key in ["hooks", "allowed-tools"] {
            if let Some(value) = map.get(key) {
                let line = format!("{key}: {value}\n");
                effects.push_str(&line);
            }
        }
        Ok((name.to_owned(), effects))
    }
    pub fn write(&self, stage: &DirectoryBinding) -> Result<(), ErrorObject> {
        let mut dirs = BTreeMap::from([(PathBuf::new(), stage.clone())]);
        for path in &self.directories {
            let (parent, name) = split(path)?;
            let child = dirs[parent].private_child(name, false).map_err(problem)?;
            dirs.insert(path.clone(), child);
        }
        for (path, member) in &self.files {
            let (parent, name) = split(path)?;
            let mut file = dirs[parent].new_private_file(name).map_err(problem)?;
            file.write_all(&member.bytes).map_err(problem)?;
            #[cfg(unix)]
            if member.executable {
                use std::os::unix::fs::PermissionsExt as _;
                file.set_permissions(fs::Permissions::from_mode(0o700))
                    .map_err(problem)?;
            }
            file.sync_all().map_err(problem)?;
        }
        Ok(())
    }
}
fn split(path: &Path) -> Result<(&Path, &str), ErrorObject> {
    path.parent()
        .zip(path.file_name().and_then(|v| v.to_str()))
        .ok_or_else(|| invalid("Invalid skill member."))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draft(front: &str) -> Tree {
        let mut tree = Tree::default();
        tree.files.insert(
            "SKILL.md".into(),
            Member {
                bytes: format!("---\n{front}\n---\nKeep evidence.\n").into_bytes(),
                executable: false,
            },
        );
        tree
    }

    #[test]
    fn authored_skills_accept_portable_optional_fields_and_check_their_types() {
        let valid = "name: note-book\ndescription: Summarize field notes\nlicense: MIT\ncompatibility: Needs Git\nmetadata:\n  revision: '1'\nallowed-tools: Read Glob";
        let parsed = draft(valid)
            .describe("note-book", SkillPublicationKind::Create)
            .unwrap();
        assert_eq!(parsed.0, "note-book");
        assert!(
            draft("name: 会议记录\ndescription: 整理会议")
                .describe("会议记录", SkillPublicationKind::Create)
                .is_ok()
        );
        assert_eq!(
            draft("description: Summarize field notes")
                .describe("notes", SkillPublicationKind::Install)
                .unwrap()
                .0,
            "notes"
        );
        assert!(parsed.1.contains("Read Glob"));
        for (old, new) in [
            ("note-book", "note--book"),
            ("Needs Git", "42"),
            ("revision: '1'", "revision: 1"),
            ("Read Glob", "[Read, Glob]"),
        ] {
            assert!(
                draft(&valid.replace(old, new))
                    .describe("note-book", SkillPublicationKind::Create)
                    .is_err()
            );
        }
        assert!(
            draft(valid)
                .describe("other", SkillPublicationKind::Create)
                .is_err()
        );
        assert!(
            draft(valid)
                .describe("other", SkillPublicationKind::Install)
                .is_ok()
        );
        assert!(
            draft(&format!(
                "name: note-book\ndescription: {}",
                "a".repeat(1025)
            ))
            .describe("note-book", SkillPublicationKind::Create)
            .is_err()
        );
    }
}
