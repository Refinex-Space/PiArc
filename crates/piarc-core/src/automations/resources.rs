//! Materialize only explicitly selected declarative skills and named HTTP MCP tools.
use super::{Ctx, invalid};
use crate::error::Result;
use piarc_protocol::automation::{AutomationMcpGrant, AutomationResources};
use piarc_protocol::mcp::{McpAvailability, McpTransport};
use sha2::{Digest, Sha256};
use std::path::Path;

#[derive(Default)]
pub(super) struct Resources {
    pub skills: Vec<String>,
    pub tools: Vec<AutomationMcpGrant>,
    pub digest: String,
}
fn name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}
pub(super) async fn resolve(
    ctx: &Ctx,
    workspace: &Path,
    selection: &AutomationResources,
) -> Result<Resources> {
    let mut out = Resources::default();
    if selection.skills.is_empty() && selection.mcp.is_empty() {
        return Ok(out);
    }
    if selection.skills.len() + selection.mcp.len() > 8 {
        return Err(invalid("resourceLimit"));
    }
    let mut hash = Sha256::new();
    let mut unique = std::collections::BTreeSet::new();
    if !selection.skills.is_empty() {
        out.skills = selected_skills(ctx, workspace, selection, &mut hash).await?;
    }
    if !selection.mcp.is_empty() {
        let source = crate::mcp::McpConfigSource::new(
            ctx.trust.clone(),
            ctx.storage.clone(),
            ctx.tool_io.clone(),
        );
        let config = source.servers(workspace).await?;
        for pair in &selection.mcp {
            if !name(&pair.server)
                || !name(&pair.tool)
                || pair.server.len() + pair.tool.len() > 56
                || !unique.insert(("mcp", pair.server.as_str(), pair.tool.as_str()))
            {
                return Err(invalid("invalidMcpSelection"));
            }
            let server = config
                .servers
                .iter()
                .find(|s| {
                    s.name == pair.server
                        && s.availability == McpAvailability::Ready
                        && s.transport == McpTransport::Http
                })
                .ok_or_else(|| invalid("httpMcpUnavailable"))?;
            let http = server
                .http
                .as_ref()
                .ok_or_else(|| invalid("httpMcpUnavailable"))?;
            hash.update(serde_json::to_vec(server).map_err(invalid)?);
            let mut names: Vec<_> = http.headers.iter().collect();
            names.sort();
            let mut binding = Sha256::new();
            binding.update(http.url.as_bytes());
            for (k, v) in names {
                binding.update([0]);
                binding.update(k.as_bytes());
                binding.update([0]);
                binding.update(v.as_bytes());
            }
            // A changing OAuth account/credential requires review. Persist only the digest.
            if crate::mcp::uses_oauth(http) {
                let value = ctx
                    .secrets
                    .value_of(&format!("mcp/{}", pair.server))
                    .await
                    .map_err(|e| crate::Error::feature(&e))?;
                hash.update(serde_json::to_vec(&value).map_err(invalid)?);
            }
            out.tools.push(AutomationMcpGrant {
                server: pair.server.clone(),
                tool: pair.tool.clone(),
                connection_key: binding
                    .finalize()
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect(),
            });
        }
    }
    out.digest = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
    Ok(out)
}

async fn selected_skills(
    ctx: &Ctx,
    workspace: &Path,
    selection: &AutomationResources,
    hash: &mut Sha256,
) -> Result<Vec<String>> {
    let mut unique = std::collections::BTreeSet::new();
    let mut skills = Vec::new();
    let (catalog, _) = ctx
        .tool_io
        .skills_view(workspace, workspace)
        .await
        .map_err(|e| crate::Error::feature(&e))?;
    let mut size = 0;
    for key in &selection.skills {
        if !unique.insert(key) {
            return Err(invalid("duplicateSkill"));
        }
        let skill = catalog
            .skills
            .iter()
            .find(|s| s.info.name == *key && s.info.model_invocable)
            .ok_or_else(|| invalid("skillUnavailable"))?;
        if skill.hooks.is_some()
            || skill.fork.is_some()
            || !skill.info.allowed_tools.is_empty()
            || !skill.info.paths.is_empty()
            || piarc_config::skills::has_dynamic_command(&skill.body)
        {
            return Err(invalid("skillRequiresAdditionalExecution"));
        }
        size += skill.body.len();
        if size > 16384 {
            return Err(invalid("skillContextLimit"));
        }
        hash.update(skill.info.path.as_bytes());
        hash.update(Sha256::digest(&skill.body));
        skills.push(format!("{}\n{}", key, skill.body));
    }
    Ok(skills)
}

pub(super) async fn choices(ctx: &Ctx, workspace: &str) -> Result<serde_json::Value> {
    let path = std::path::PathBuf::from(workspace);
    let key = workspace.to_owned();
    if !ctx
        .storage
        .run(move |db| {
            Ok::<_, piarc_store::Error>(
                db.workspace(&key)?.is_some() && !db.removed_workspaces()?.contains(&key),
            )
        })
        .await??
    {
        return Err(invalid("projectUnavailable"));
    }
    let (catalog, _) = ctx
        .tool_io
        .skills_view(&path, &path)
        .await
        .map_err(|e| crate::Error::feature(&e))?;
    let skills: Vec<_> = catalog
        .skills
        .iter()
        .filter(|s| {
            s.info.model_invocable
                && s.hooks.is_none()
                && s.fork.is_none()
                && s.info.allowed_tools.is_empty()
                && s.info.paths.is_empty()
                && !piarc_config::skills::has_dynamic_command(&s.body)
        })
        .map(|s| &s.info.name)
        .collect();
    let servers = crate::mcp::McpConfigSource::new(
        ctx.trust.clone(),
        ctx.storage.clone(),
        ctx.tool_io.clone(),
    )
    .servers(&path)
    .await?
    .servers;
    let mcp: Vec<_> = servers
        .iter()
        .filter(|s| s.availability == McpAvailability::Ready && s.transport == McpTransport::Http)
        .map(|s| &s.name)
        .collect();
    Ok(serde_json::json!({"skills":skills,"mcp":mcp}))
}
