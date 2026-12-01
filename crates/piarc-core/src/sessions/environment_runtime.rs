//! Resolve environmental authority solely from a live Core session. The session actor and
//! tool policy use the same attachment and revision checks as the settings window.
use super::environment_resources::{Mysql, visible_environment};
use super::environments::denied;
use crate::error::Error;
use piarc_protocol::environment::EnvironmentInput;
use piarc_protocol::policy::PermissionMode;
use piarc_store::environment_resources::Resource;
use piarc_store::environments::EnvironmentCatalog;
use serde_json::{Value, json};
use std::path::Path;

use super::environment_resources::Target;
use crate::error::Result;
use crate::storage::Storage;

pub(crate) async fn bound(
    storage: &Storage,
    session: &str,
    workspace: &Path,
) -> Result<Option<(Target, i64)>> {
    let project = workspace.to_owned();
    let id = session.to_owned();
    storage
        .run(move |s| {
            let path = super::path_text(&project);
            if !s.has_environment_owner(&path)? {
                return Ok(None);
            }
            let identity = match crate::environment_identity::fingerprint(&project) {
                Ok(v) => v,
                Err(e) => {
                    s.suspend_environment_owner(&path)?;
                    return Err(e);
                }
            };
            let EnvironmentCatalog::Ready {
                owner: Some(owner),
                environments,
            } = s.environment_catalog(&path, &identity)?
            else {
                return Ok(None);
            };
            let binding = s.session_environment(&id, &owner)?;
            let Some(env) = environments
                .into_iter()
                .find(|r| Some(&r.id) == binding.environment.as_ref() && r.fields.enabled)
            else {
                return Ok(None);
            };
            Ok(Some((
                Target {
                    workspace: project,
                    fingerprint: identity,
                    owner,
                    environment: env.id,
                    environment_revision: env.revision,
                },
                binding.revision,
            )))
        })
        .await?
}

pub(crate) async fn available(storage: &Storage, session: &str, workspace: &Path) -> Result<bool> {
    let Some((t, _)) = bound(storage, session, workspace).await? else {
        return Ok(false);
    };
    storage
        .run(move |s| {
            Ok(s.resources(&t.scope()?)?.is_some_and(|rows| {
                rows.iter()
                    .any(|r| r.fields.agent_access && r.fields.enabled && r.secret_id.is_some())
            }))
        })
        .await?
}

pub(super) fn summary(r: &piarc_store::environment_resources::Resource) -> Value {
    json!({"resourceId":r.id,"alias":r.fields.alias,"type":r.kind,"purpose":r.fields.description})
}

pub(super) async fn invoke(
    ctx: &super::Ctx,
    params: serde_json::Map<String, Value>,
    peer: piarc_host::Peer,
) -> std::result::Result<Value, piarc_protocol::ErrorObject> {
    use piarc_protocol::{ErrorKind, ErrorObject};
    let invalid = || {
        ErrorObject::new(
            ErrorKind::InvalidParams,
            "Invalid environment request",
            false,
        )
    };
    let unavailable = || ErrorObject::new(ErrorKind::PermissionDenied, "NoEnvironment", false);
    let id = params
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    let call = params
        .get("toolCallId")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    let input = params
        .get("input")
        .and_then(Value::as_object)
        .ok_or_else(invalid)?;
    let (owner, project, mode) = ctx.tool_io.claim_environment(id, call, input, &peer)?;
    if !ctx.trust.state(&project).await.is_trusted() {
        return Err(unavailable());
    }
    let raw = Value::Object(input.clone());
    let parsed: EnvironmentInput = serde_json::from_value(raw.clone()).map_err(|_| invalid())?;
    if serde_json::to_value(&parsed).map_err(|_| invalid())? != raw {
        return Err(invalid());
    }
    let (target, revision) = bound(&ctx.storage, &owner, &project)
        .await
        .map_err(|e| e.to_error_object())?
        .ok_or_else(unavailable)?;
    let resources = ctx
        .resource_rows(&target)
        .await
        .map_err(|e| e.to_error_object())?;
    let permitted = resources
        .into_iter()
        .filter(|r| r.fields.enabled && r.fields.agent_access && r.secret_id.is_some());
    if matches!(parsed, EnvironmentInput::List) {
        return Ok(
            json!({"status":"success","data":{"untrusted":true,"resources":permitted.map(|r|summary(&r)).collect::<Vec<_>>()}}),
        );
    }
    let (resource_id, operation) = operation(parsed).map_err(|e| e.to_error_object())?;
    let resource = permitted
        .into_iter()
        .find(|r| r.id == resource_id)
        .ok_or_else(unavailable)?;
    let grant = Call {
        id,
        call,
        root: &owner,
        binding: revision,
        target: &target,
        resource: &resource,
        op: &operation,
        peer: &peer,
    };
    let result = run(ctx, grant, mode)
        .await
        .map_err(|e| e.to_error_object())?;
    Ok(result)
}

fn operation(input: EnvironmentInput) -> Result<(String, Value)> {
    match input {
        EnvironmentInput::List => Err(denied("UnsupportedOperation")),
        EnvironmentInput::Check { resource_id } => Ok((resource_id, json!({"kind":"check"}))),
        EnvironmentInput::Inspect {
            resource_id,
            kind,
            table,
        } => Ok((resource_id, json!({"kind":kind,"table":table}))),
        EnvironmentInput::Execute {
            resource_id,
            operation,
        } => Ok((
            resource_id,
            serde_json::to_value(operation).map_err(|_| denied("invalidRequest"))?,
        )),
    }
}

struct Call<'a> {
    id: &'a str,
    call: &'a str,
    root: &'a str,
    binding: i64,
    target: &'a Target,
    resource: &'a Resource,
    op: &'a Value,
    peer: &'a piarc_host::Peer,
}

fn digest(value: &Value) -> Result<String> {
    use hmac::{Hmac, KeyInit, Mac};
    let mut key = zeroize::Zeroizing::new([0u8; 32]);
    getrandom::fill(&mut *key).map_err(|_| denied("ApprovalUnavailable"))?;
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(key.as_slice())
        .map_err(|_| denied("ApprovalUnavailable"))?;
    mac.update(&serde_json::to_vec(value).map_err(|_| denied("invalidRequest"))?);
    Ok(mac
        .finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

async fn check_context(ctx: &super::Ctx, c: &Call<'_>, write: bool) -> Result<()> {
    if c.peer.is_closed() || ctx.cancel.is_cancelled() {
        return Err(denied("Cancelled"));
    }
    if !ctx.trust.state(&c.target.workspace).await.is_trusted() {
        return Err(denied("UntrustedWorkspace"));
    }
    if write
        && ctx
            .tool_io
            .environment_mode(c.id)
            .map_err(|e| Error::feature(&e))?
            == PermissionMode::Plan
    {
        return Err(denied("ScopeDenied"));
    }
    let (t, b) = bound(&ctx.storage, c.root, &c.target.workspace)
        .await?
        .ok_or_else(|| denied("NoEnvironment"))?;
    if b != c.binding || &t != c.target {
        return Err(denied("ConfigChanged"));
    }
    let latest = ctx
        .resource(&t, &c.resource.id, c.resource.revision)
        .await?;
    if !latest.fields.agent_access
        || !latest.fields.enabled
        || latest.secret_id != c.resource.secret_id
    {
        return Err(denied("ConfigChanged"));
    }
    Ok(())
}

async fn admit_operation(
    ctx: &super::Ctx,
    c: &Call<'_>,
    cfg: &Mysql,
    kind: &str,
    mode: PermissionMode,
) -> Result<(piarc_store::environments::Environment, bool)> {
    let write = matches!(kind, "insert" | "update" | "delete");
    if let Some(table) = c.op["table"].as_str()
        && !cfg.tables.iter().any(|t| t == table)
    {
        return Err(denied("ScopeDenied"));
    }
    if kind == "routines" {
        return Err(denied("ScopeDenied"));
    }
    if write && (!cfg.allow_writes || mode == PermissionMode::Plan) {
        return Err(denied("ScopeDenied"));
    }
    let t = c.target.clone();
    let env = ctx
        .storage
        .run(move |s| visible_environment(s, &t))
        .await??;
    if !env.fields.enabled
        || (cfg.development_plaintext
            && !matches!(env.fields.kind.as_str(), "development" | "local" | "test"))
    {
        return Err(denied("ScopeDenied"));
    }
    if write && env.fields.kind == "production" {
        return Err(denied("ProductionWriteGrantRequired"));
    }
    let approved = ctx
        .resolve_resource(c.target, &c.resource.id, c.resource.revision)
        .await?;
    if cfg.addresses.is_empty() || approved != cfg.addresses {
        return Err(denied("TargetConfirmationRequired"));
    }
    Ok((env, write))
}

async fn run(ctx: &super::Ctx, c: Call<'_>, mode: PermissionMode) -> Result<Value> {
    let cfg: Mysql =
        serde_json::from_str(&c.resource.config).map_err(|_| denied("invalidConfiguration"))?;
    let kind = c.op["kind"]
        .as_str()
        .ok_or_else(|| denied("invalidRequest"))?;
    let (env, write) = admit_operation(ctx, &c, &cfg, kind, mode).await?;
    let operation_id = super::new_session_id()?;
    let detail = json!({"environment":env.fields.name,"resource":c.resource.fields.alias,"database":cfg.database,"operation":c.op,
        "workspaceId":c.target.owner.id,"environmentId":env.id,"resourceId":c.resource.id,"sessionId":c.id,
        "bindingRevision":c.binding,"configRevision":c.resource.revision,"secretRevision":c.resource.secret_id});
    let hash = digest(&detail)?;
    let now = crate::storage::now_ms();
    let record_id = operation_id.clone();
    let (session, call, workspace, environment, resource) = (
        c.id.to_owned(),
        c.call.to_owned(),
        c.target.owner.id.clone(),
        env.id.clone(),
        c.resource.id.clone(),
    );
    let (binding, config, op) = (c.binding, c.resource.revision, kind.to_owned());
    let reserved = ctx
        .storage
        .run(move |s| {
            s.reserve_environment_operation(&piarc_store::environment_sessions::Operation {
                id: &record_id,
                session: &session,
                call: &call,
                workspace: &workspace,
                environment: &environment,
                resource: &resource,
                binding,
                config,
                kind: &op,
                risk: if write { 2 } else { 1 },
                digest: &hash,
                now,
            })
        })
        .await??;
    if !reserved {
        return Err(denied("DuplicateOperation"));
    }
    let result = execute_reviewed(ctx, &c, &cfg, write, &operation_id, &detail).await;
    let (decision, status, affected) = match &result {
        Ok(data) => (
            if write { "approved" } else { "read" },
            "success",
            data["affectedRows"].as_i64(),
        ),
        Err(e) => (
            "refusedOrFailed",
            match e.to_string().as_str() {
                "OutcomeUnknown" => "outcomeUnknown",
                "ApprovalDenied" => "denied",
                "Cancelled" => "cancelled",
                _ => "failed",
            },
            None,
        ),
    };
    let finished = operation_id.clone();
    let elapsed = crate::storage::now_ms().saturating_sub(now);
    ctx.storage
        .run(move |s| {
            s.finish_environment_operation(&finished, decision, status, elapsed, affected)
        })
        .await??;
    let data = result?;
    Ok(
        json!({"status":"success","data":{"operationId":operation_id,"environment":env.fields.name,"resource":c.resource.fields.alias,"untrusted":true,"durationMs":elapsed,"result":data}}),
    )
}

async fn execute_reviewed(
    ctx: &super::Ctx,
    c: &Call<'_>,
    cfg: &Mysql,
    write: bool,
    id: &str,
    detail: &Value,
) -> Result<Value> {
    if write {
        let review=serde_json::to_string_pretty(&json!({"environment":detail["environment"],"resource":detail["resource"],"database":cfg.database,"operation":c.op})).map_err(|_|denied("invalidRequest"))?;
        if review.len() > 8192 {
            return Err(denied("ResultLimitExceeded"));
        }
        ctx.tool_io
            .ask_environment(
                c.id,
                id,
                detail["environment"].as_str().unwrap_or_default(),
                review,
                c.peer,
                &ctx.cancel,
            )
            .await
            .map_err(|e| Error::feature(&e))?;
    }
    let _guard = ctx.environment_writer.lock().await;
    check_context(ctx, c, write).await?;
    let ips = ctx
        .resolve_resource(c.target, &c.resource.id, c.resource.revision)
        .await?;
    if ips != cfg.addresses {
        return Err(denied("ConfigChanged"));
    }
    let mut op = c.op.clone();
    if op["table"].is_null()
        && let Some(map) = op.as_object_mut()
    {
        map.remove("table");
    }
    // Metadata discovery is bounded to the configured table set at the SQL server.
    if op["kind"] == "tables" {
        op["fields"] = json!(cfg.tables);
    }
    let operation_id = id.to_owned();
    if !ctx
        .storage
        .run(move |s| {
            s.start_environment_operation(&operation_id, if write { "approved" } else { "read" })
        })
        .await??
    {
        return Err(denied("DuplicateOperation"));
    }
    let job = ctx.drive_resource(c.target, c.resource, cfg, ips[0], &op, write);
    let data = tokio::select! {biased;
        ()=c.peer.closed()=>return Err(denied(if write{"OutcomeUnknown"}else{"Cancelled"})),
        result=job=>result?.map_err(denied)?,
    };
    match op["kind"].as_str() {
        Some("select") => Ok(
            json!({"rowCount":data["rows"].as_array().map_or(0,Vec::len),"columns":op["fields"],"visibility":"summary"}),
        ),
        Some("count") => {
            let total = &data["rows"][0][0];
            if !total.is_u64()
                && !total
                    .as_str()
                    .is_some_and(|s| s.len() <= 20 && s.bytes().all(|b| b.is_ascii_digit()))
            {
                return Err(denied("invalidResult"));
            }
            Ok(json!({"count":total}))
        }
        Some("routines") => Err(denied("ScopeDenied")),
        _ => Ok(data),
    }
}
