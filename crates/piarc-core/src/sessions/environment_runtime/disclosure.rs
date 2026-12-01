//! Native approval binds the source evidence, the receiver and the release of a bounded result.
use super::{Call, check_context};
use crate::error::{Error, Result};
use crate::sessions::{Ctx, environments::denied, lock};
use serde_json::{Value, json};

pub(super) fn managed_blocks(ctx: &Ctx, key: &str) -> bool {
    ctx.tool_io
        .managed()
        .snapshot()
        .managed
        .value
        .get(key)
        .is_some_and(|v| v.as_bool() != Some(false))
}

fn analysis_model(ctx: &Ctx) -> Result<piarc_protocol::session::ModelRef> {
    let prefs = lock(&ctx.model_preferences);
    prefs
        .auxiliary
        .clone()
        .filter(|m| !prefs.disabled_providers.contains(&m.provider))
        .ok_or_else(|| denied("AuxiliaryModelRequired"))
}

pub(super) async fn analyze(ctx: &Ctx, c: &Call<'_>, id: &str, environment: &str) -> Result<Value> {
    if managed_blocks(ctx, "disableEnvironmentDisclosure") {
        return Err(denied("ManagedPolicyDenied"));
    }
    let model = analysis_model(ctx)?;
    let purpose = c.op["purpose"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 256 && !s.chars().any(char::is_control))
        .ok_or_else(|| denied("invalidRequest"))?;
    let host = crate::sessions::provider_settings::start_settings_host(
        ctx,
        std::sync::Arc::new(ctx.secrets.for_model_settings()),
    )
    .await?;
    let result = approved_analysis(ctx, c, id, environment, &model, purpose, &host).await;
    host.shutdown().await;
    result
}

async fn approved_analysis(
    ctx: &Ctx,
    c: &Call<'_>,
    id: &str,
    environment: &str,
    model: &piarc_protocol::session::ModelRef,
    purpose: &str,
    host: &piarc_host::HostSupervisor,
) -> Result<Value> {
    use piarc_protocol::environment::{AnalysisRequest, ModelsEnvironmentAnalysis};
    let request = AnalysisRequest {
        provider: model.provider.clone(),
        model: model.id.clone(),
        recipient: None,
        purpose: None,
        rows: None,
    };
    let recipient = host
        .call::<ModelsEnvironmentAnalysis>(request.clone())
        .await
        .map_err(|_| denied("AnalysisUnavailable"))?
        .endpoint;
    let count = {
        let guard = ctx.environment_writer.lock().await;
        guard
            .analysis_rows(c.target, c.resource, c.id, c.binding, c.op)?
            .len()
    };
    let review = json!({"action":"Disclose selected fields to an isolated model for analysis","recipient":recipient,"provider":model.provider,"model":model.id,"resource":c.resource.fields.alias,"evidence":c.op["operationId"],"fields":c.op["fields"],"rows":count,"purpose":purpose,"retention":"The provider receives these values under its own retention policy. Only PASS, FAIL or INCONCLUSIVE enters session history."});
    ctx.tool_io
        .ask_environment(
            c.id,
            id,
            environment,
            serde_json::to_string_pretty(&review).map_err(|_| denied("invalidRequest"))?,
            c.peer,
            &ctx.cancel,
        )
        .await
        .map_err(|e| Error::feature(&e))?;
    let _providers = ctx.provider_writer.lock().await;
    let guard = ctx.environment_writer.lock().await;
    check_context(ctx, c, false).await?;
    if managed_blocks(ctx, "disableEnvironmentDisclosure") || &analysis_model(ctx)? != model {
        return Err(denied("ConfigChanged"));
    }
    let preferences = lock(&ctx.model_preferences).clone();
    refresh_recipient(host, preferences).await?;
    let rows = guard.analysis_rows(c.target, c.resource, c.id, c.binding, c.op)?;
    if rows.len() != count
        || serde_json::to_vec(&rows)
            .map_err(|_| denied("invalidResult"))?
            .len()
            > 64 * 1024
    {
        return Err(denied("ResultLimitExceeded"));
    }
    let record = id.to_owned();
    if !ctx
        .storage
        .run(move |s| s.start_environment_operation(&record, "approved"))
        .await??
    {
        return Err(denied("DuplicateOperation"));
    }
    let req = AnalysisRequest {
        recipient: Some(recipient.clone()),
        purpose: Some(purpose.to_owned()),
        rows: Some(rows),
        ..request
    };
    let receipt = tokio::select! {biased;
        ()=ctx.cancel.cancelled()=>return Err(denied("Cancelled")),
        ()=c.peer.closed()=>return Err(denied("Cancelled")),
        result=host.call_within::<ModelsEnvironmentAnalysis>(req,std::time::Duration::from_secs(35))=>result.map_err(|_|denied("AnalysisUnavailable"))?,
    };
    if receipt.endpoint != recipient
        || !matches!(
            receipt.verdict.as_deref(),
            Some("PASS" | "FAIL" | "INCONCLUSIVE")
        )
    {
        return Err(denied("invalidResult"));
    }
    Ok(json!({"verdict":receipt.verdict}))
}

pub(super) async fn resolve_copy(
    ctx: &Ctx,
    c: &Call<'_>,
    access: &crate::sessions::environment_resources::ResourceAccess,
    op: &mut Value,
) -> Result<()> {
    let Some(raw) = op.as_object_mut().and_then(|m| m.remove("source")) else {
        return Ok(());
    };
    if managed_blocks(ctx, "disableEnvironmentTransfers") {
        return Err(denied("ManagedPolicyDenied"));
    }
    let source: piarc_protocol::environment::EvidenceSource =
        serde_json::from_value(raw).map_err(|_| denied("invalidRequest"))?;
    if source.resource_id == c.resource.id {
        return Err(denied("ScopeDenied"));
    }
    let row = ctx
        .resource_rows(c.target)
        .await?
        .into_iter()
        .find(|r| r.id == source.resource_id)
        .ok_or_else(|| denied("ScopeDenied"))?;
    let value = access.copy_value(c.target, &row, c.id, c.binding, &source)?;
    if value.to_string().len() > 16384 {
        return Err(denied("ResultLimitExceeded"));
    }
    match op["kind"].as_str() {
        Some("insert") => op["values"] = json!([value]),
        Some("putObject") => {
            op["content"] = json!(
                value
                    .as_str()
                    .map_or_else(|| value.to_string(), str::to_owned)
            )
        }
        _ => return Err(denied("ScopeDenied")),
    }
    Ok(())
}

async fn refresh_recipient(
    host: &piarc_host::HostSupervisor,
    preferences: piarc_protocol::models::ModelPreferences,
) -> Result<()> {
    host.call::<piarc_protocol::models::ModelsReload>(piarc_protocol::models::ModelsReloadParams {
        allow_network: false,
        preferences: Some(preferences),
    })
    .await
    .map_err(|_| denied("AnalysisUnavailable"))?;
    Ok(())
}
