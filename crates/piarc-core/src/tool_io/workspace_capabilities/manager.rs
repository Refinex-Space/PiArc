//! Discovery reads release metadata only. Every project manager launch uses normal command authorization.
use super::{
    Availability, Capability, ErrorObject, Observation, ProbeLimit, ProgramFact, ProgramSource,
    ToolIo, env_value, versions,
};
use piarc_protocol::workspace::PackageManagerFact;
use std::io::Read;
use std::path::Path;

impl Observation<'_> {
    pub(super) async fn package_manager(
        &self,
        io: &ToolIo,
    ) -> Result<PackageManagerFact, ErrorObject> {
        let project = io
            .project_declarations(self.session, &self.cwd, Capability::PackageManager)
            .await?;
        let mut program = ProgramFact {
            availability: Availability::Missing,
            path: None,
            source: None,
            version: None,
            checked_at_ms: None,
            declared_version: None,
            declared_compatibility: None,
            limit: None,
        };
        if let Some(path) = env_value(&self.env, "PATH") {
            for dir in std::env::split_paths(path) {
                if !dir.is_absolute() {
                    program.availability = Availability::Unknown;
                    program.limit = Some(ProbeLimit::CustomResolution);
                    break;
                }
                let entry = dir.join(if cfg!(windows) { "npm.cmd" } else { "npm" });
                if !entry.exists() {
                    continue;
                }
                program.availability = Availability::Unknown;
                program.limit = Some(ProbeLimit::UnverifiedProgram);
                program.source = Some(ProgramSource::CommandPath);
                program.path = Some(piarc_fs::display(&entry));
                if let Some(node) = io
                    .config
                    .verification_node
                    .as_ref()
                    .filter(|node| node.is_absolute())
                    && !self
                        .roots()
                        .iter()
                        .any(|root| entry.starts_with(root) || node.starts_with(root))
                    && let Some(cli) = crate::plugins::fetch::npm_cli(node)
                    && piarc_git::canonical(&entry).is_ok_and(|found| found == cli)
                {
                    program.declared_version = npm_release(&cli);
                }
                break;
            }
        } else {
            program.availability = Availability::Unknown;
            program.limit = Some(ProbeLimit::CustomResolution);
        }
        let mut constraints = project.declarations.clone();
        for declaration in &mut constraints {
            if declaration.field == "packageManager" {
                declaration.range = declaration
                    .range
                    .strip_prefix("npm@")
                    .unwrap_or("unsupported")
                    .to_owned();
            }
        }
        if project.complete {
            versions::compare_declaration(&mut program, &constraints, Capability::Node);
        }
        if !project.complete && program.path.is_some() {
            program.availability = Availability::Unknown;
            program.limit = Some(ProbeLimit::UnreadableDeclaration);
        }
        Ok(PackageManagerFact {
            program,
            declarations: project.declarations,
            declarations_complete: project.complete,
            lockfiles: project.lockfiles,
            npm_lock_version: project.npm_lock_version,
            project_npm_entry: project.project_npm_entry,
        })
    }
}

fn npm_release(cli: &Path) -> Option<String> {
    let root = cli.parent()?.parent()?;
    let dir = piarc_fs::DirectoryBinding::existing_directory(root).ok()?;
    let mut bytes = Vec::new();
    dir.open_file(&root.join("package.json"))
        .ok()?
        .take(65537)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > 65536 {
        return None;
    }
    let manifest: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    if manifest["name"] != "npm" {
        return None;
    }
    versions::parse_output(
        Capability::PackageManager,
        manifest["version"].as_str()?.as_bytes(),
        "",
    )
}
