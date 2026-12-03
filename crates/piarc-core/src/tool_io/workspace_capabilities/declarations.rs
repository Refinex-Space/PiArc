//! Fixed, root-bound reads. Declarations and wrappers cannot execute during discovery.
use std::path::{Path, PathBuf};

use piarc_fs::{Access, Scope, display};
use piarc_protocol::fs::FileKind;
use piarc_protocol::workspace::{Capability, VersionDeclaration, WrapperEntry, WrapperKind};

use crate::tool_io::policy::ReadDeny;

const DECLARATION_LIMIT: u64 = 256 * 1024;
const ANCESTORS: usize = 12;

#[derive(Default)]
pub(super) struct Project {
    pub declarations: Vec<VersionDeclaration>,
    pub wrappers: Vec<WrapperEntry>,
    pub complete: bool,
    pub lockfiles: Vec<String>,
    pub npm_lock_version: Option<u64>,
    pub project_npm_entry: Option<String>,
}

struct Scan<'a> {
    scope: &'a Scope,
    rules: Option<&'a ReadDeny>,
    project: Project,
}

pub(super) fn inspect(
    scope: &Scope,
    cwd: &Path,
    kind: Capability,
    rules: Option<&ReadDeny>,
    trusted: bool,
) -> Project {
    let mut scan = Scan {
        scope,
        rules,
        project: Project {
            complete: true,
            ..Project::default()
        },
    };
    for (depth, dir) in cwd
        .ancestors()
        .take_while(|p| p.starts_with(scope.root()))
        .enumerate()
    {
        if depth == ANCESTORS {
            scan.project.complete = false;
            break;
        }
        if kind == Capability::PackageManager {
            scan.manager(dir, trusted);
            continue;
        }
        if kind == Capability::Node {
            scan.node(dir);
        } else {
            scan.java(dir, trusted);
        }
        if let Some(contents) = scan.read(&dir.join(".tool-versions")) {
            let tool = if kind == Capability::Node {
                "nodejs"
            } else {
                "java"
            };
            for line in contents
                .lines()
                .filter(|line| !line.trim_start().starts_with('#'))
            {
                let mut fields = line.split_ascii_whitespace();
                if fields.next() == Some(tool) {
                    let mut value = fields.take_while(|s| !s.starts_with('#'));
                    if let Some(one) = value.next() {
                        if value.next().is_none() {
                            scan.add(dir.join(".tool-versions"), tool, one);
                        } else {
                            scan.project.complete = false;
                        }
                    }
                }
            }
        }
    }
    scan.project
}

impl Scan<'_> {
    fn node(&mut self, dir: &Path) {
        let manifest = dir.join("package.json");
        if let Some(contents) = self.read(&manifest) {
            match serde_json::from_str::<serde_json::Value>(&contents) {
                Ok(doc) if doc.is_object() => {
                    if let Some(range) = doc.pointer("/engines/node") {
                        if let Some(range) = range.as_str() {
                            self.add(manifest, "engines.node", range);
                        } else {
                            self.project.complete = false;
                        }
                    }
                }
                _ => self.project.complete = false,
            }
        }
        for name in [".nvmrc", ".node-version"] {
            let path = dir.join(name);
            if let Some(contents) = self.read(&path) {
                let mut lines = contents
                    .lines()
                    .map(str::trim)
                    .filter(|l| !l.is_empty() && !l.starts_with('#'));
                if let Some(value) = lines.next() {
                    if lines.next().is_none() {
                        self.add(
                            path,
                            "version",
                            value.split('#').next().unwrap_or(value).trim(),
                        );
                    } else {
                        self.project.complete = false;
                    }
                }
            }
        }
    }

    fn manager(&mut self, dir: &Path, trusted: bool) {
        let manifest = dir.join("package.json");
        if let Some(contents) = self.read(&manifest) {
            if let Ok(doc) = serde_json::from_str::<serde_json::Value>(&contents) {
                for (pointer, field) in [
                    ("/engines/npm", "engines.npm"),
                    ("/packageManager", "packageManager"),
                ] {
                    if let Some(value) = doc.pointer(pointer) {
                        if let Some(value) = value.as_str() {
                            self.add(manifest.clone(), field, value);
                        } else {
                            self.project.complete = false;
                        }
                    }
                }
            } else {
                self.project.complete = false;
            }
        }
        for name in [
            "npm-shrinkwrap.json",
            "package-lock.json",
            "pnpm-lock.yaml",
            "yarn.lock",
        ] {
            let path = dir.join(name);
            if self.file(&path, u64::MAX).is_none() {
                continue;
            }
            self.project.lockfiles.push(display(
                path.strip_prefix(self.scope.root()).unwrap_or(&path),
            ));
            if name.ends_with(".json") && self.project.npm_lock_version.is_none() {
                self.project.npm_lock_version = self.read(&path).and_then(|data| {
                    serde_json::from_str::<serde_json::Value>(&data).ok()?["lockfileVersion"]
                        .as_u64()
                });
                if !matches!(self.project.npm_lock_version, Some(1..=3)) {
                    self.project.complete = false;
                }
            }
        }
        if trusted && self.project.project_npm_entry.is_none() {
            let path = dir.join("node_modules/npm/bin/npm-cli.js");
            if let Some(entry) = self.file(&path, DECLARATION_LIMIT) {
                self.project.project_npm_entry = Some(display(&entry));
            }
        }
    }

    fn java(&mut self, dir: &Path, trusted: bool) {
        let path = dir.join(".java-version");
        if let Some(contents) = self.read(&path) {
            self.add(path, "version", contents.trim());
        }
        let sdkman = dir.join(".sdkmanrc");
        if let Some(contents) = self.read(&sdkman) {
            for line in contents
                .lines()
                .filter_map(|line| line.trim().strip_prefix("java="))
            {
                self.add(sdkman.clone(), "java", line.trim());
            }
        }
        let pom = dir.join("pom.xml");
        if let Some(contents) = self.read(&pom) {
            let xml = strip_xml_comments(&contents);
            for name in [
                "java.version",
                "maven.compiler.release",
                "maven.compiler.source",
                "maven.compiler.target",
            ] {
                let opening = format!("<{name}>");
                let closing = format!("</{name}>");
                for content in xml.split(&opening).skip(1) {
                    if let Some((value, _)) = content.split_once(&closing) {
                        self.add(pom.clone(), name, value.trim());
                    }
                }
            }
        }
        for (kind, entry, marker) in [
            (
                WrapperKind::Maven,
                if cfg!(windows) { "mvnw.cmd" } else { "mvnw" },
                ".mvn/wrapper/maven-wrapper.properties",
            ),
            (
                WrapperKind::Gradle,
                if cfg!(windows) {
                    "gradlew.bat"
                } else {
                    "gradlew"
                },
                "gradle/wrapper/gradle-wrapper.properties",
            ),
        ] {
            if self.project.wrappers.iter().any(|w| w.kind == kind) {
                continue;
            }
            let entry = dir.join(entry);
            if let Some(path) = self.file(&entry, u64::MAX) {
                let marker = dir.join(marker);
                let contents = self.read(&marker);
                let marked = contents.is_some();
                let (distribution_host, distribution_sha256) =
                    contents.as_deref().map(wrapper_source).unwrap_or_default();
                self.project.wrappers.push(WrapperEntry {
                    kind,
                    path: display(&entry),
                    cwd: display(dir),
                    marker: display(&marker),
                    runnable_entry: marked && executable(&path),
                    project_trusted: trusted,
                    distribution_host,
                    distribution_sha256,
                });
            }
        }
    }

    fn add(&mut self, path: PathBuf, field: &str, range: &str) {
        // Keep only a short version expression. Manifests are data, including invalid ones.
        if range.is_empty()
            || range.len() > 96
            || self.project.declarations.len() == 24
            || !range
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".+-_^~<>=*| @$\x7b\x7d".contains(&b))
        {
            self.project.complete = false;
            return;
        }
        self.project.declarations.push(VersionDeclaration {
            file: display(path.strip_prefix(self.scope.root()).unwrap_or(&path)),
            field: field.to_owned(),
            range: range.to_owned(),
        });
    }

    fn file(&mut self, path: &Path, limit: u64) -> Option<PathBuf> {
        let requested = display(path);
        let allowed = |p: &Path| self.rules.is_none_or(|rules| !rules.restricted_evidence(p));
        let result = self.scope.check(&requested, Access::Read).and_then(|p| {
            if !allowed(path) || !allowed(&p) {
                return Ok(None);
            }
            let stat = piarc_fs::stat(self.scope, &requested, false)?;
            Ok((stat.kind == FileKind::File && stat.size <= limit).then_some(p))
        });
        match result {
            Ok(Some(path)) => Some(path),
            Err(piarc_fs::Error::NotFound { .. }) => None,
            _ => {
                self.project.complete = false;
                None
            }
        }
    }

    fn read(&mut self, path: &Path) -> Option<String> {
        let physical = self.file(path, DECLARATION_LIMIT)?;
        let read = piarc_fs::read_text(
            self.scope,
            &Default::default(),
            &display(&physical),
            0,
            Some(DECLARATION_LIMIT),
        );
        if let Ok(result) = read
            && result.eof
            && result.size <= DECLARATION_LIMIT
            && result.encoding.is_none()
        {
            return result.text;
        }
        self.project.complete = false;
        None
    }
}

fn wrapper_source(properties: &str) -> (Option<String>, Option<String>) {
    let single = |key| {
        let mut values = properties
            .lines()
            .filter_map(|line| line.trim().split_once('='))
            .filter(|(k, _)| k.trim() == key);
        let (_, value) = values.next()?;
        values.next().is_none().then(|| value.trim())
    };
    let host =
        single("distributionUrl").and_then(|url| piarc_web::rule_host(&url.replace(r"\:", ":")));
    let checksum = single("distributionSha256Sum")
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_ascii_lowercase);
    (host, checksum)
}

fn strip_xml_comments(mut xml: &str) -> String {
    let mut result = String::new();
    while let Some((head, tail)) = xml.split_once("<!--") {
        result.push_str(head);
        let Some((_, rest)) = tail.split_once("-->") else {
            return result;
        };
        xml = rest;
    }
    result.push_str(xml);
    result
}

fn executable(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|m| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            m.is_file() && m.permissions().mode() & 0o111 != 0
        }
        #[cfg(not(unix))]
        m.is_file()
    })
}
