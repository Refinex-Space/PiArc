//! Send one bounded, explicitly disclosed frame to the isolated settings Host. Only a
//! validated point can leave it, and a model prediction is never a successful action.
use super::{Ctx, lock};
use piarc_host::Peer;
use piarc_protocol::{
    ErrorKind, ErrorObject,
    computer::{LocateRequest, ModelsComputerLocate},
};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;
fn no(code: &str) -> ErrorObject {
    ErrorObject::new(ErrorKind::PermissionDenied, code, false)
}

fn model(ctx: &Ctx) -> Option<piarc_protocol::session::ModelRef> {
    let p = lock(&ctx.model_preferences);
    p.auxiliary
        .clone()
        .filter(|m| !p.disabled_providers.contains(&m.provider))
}
fn snapshot(
    ctx: &Ctx,
    id: &str,
    target: (&str, &str, &str),
    cancel: &CancellationToken,
) -> Result<Value, ErrorObject> {
    let (app, window, observation) = target;
    let p = ctx.tool_io.computer.local_preview(id);
    if p["app"] != app
        || p["window"] != window
        || p["observation"] != observation
        || cancel.is_cancelled()
    {
        return Err(no("staleObservation"));
    }
    Ok(p)
}
fn dimension(v: &Value) -> Result<u32, ErrorObject> {
    v.as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .filter(|n| *n > 0)
        .ok_or_else(|| no("invalidFrame"))
}
pub(crate) async fn locate(
    ctx: &Ctx,
    id: &str,
    call: &str,
    peer: &Peer,
    cancel: &CancellationToken,
    target: (&str, &str, &str),
    query: &str,
) -> Result<Value, ErrorObject> {
    if query.trim().is_empty() || query.len() > 256 {
        return Err(no("invalidRequest"));
    }
    let chosen = model(ctx).ok_or_else(|| no("auxiliaryVisionModelRequired"))?;
    let (app, _, observation) = target;
    let local = || snapshot(ctx, id, target, cancel);
    let before = local()?;
    let frame = &before["frame"];
    let area = frame.get("crop").unwrap_or(frame);
    let (w, h) = (dimension(&area["width"])?, dimension(&area["height"])?);
    if before["png"].as_str().is_none_or(|s| s.len() > 512 * 1024) {
        return Err(no("cropRequired"));
    }
    let host = super::provider_settings::start_settings_host(
        ctx,
        Arc::new(ctx.secrets.for_model_settings()),
    )
    .await
    .map_err(|_| no("visionUnavailable"))?;
    let req = describe(&chosen);
    let action = async {
        let recipient = host
            .call::<ModelsComputerLocate>(req.clone())
            .await
            .map_err(|_| no("visionUnavailable"))?
            .endpoint;
        let review = json!({"action":"Send this window image once to the isolated vision model to locate a control.",
            "app":ctx.tool_io.computer.app_name(id,app),"provider":chosen.provider,"model":chosen.id,"endpoint":recipient,
            "width":w,"height":h,"query":query,"retention":"Provider retention applies. Only a coordinate result returns to this conversation."});
        ctx.tool_io
            .ask_native_operation(
                id,
                &format!("computer-vision-{call}"),
                ("ComputerControl", app),
                review.to_string(),
                peer,
                cancel,
            )
            .await?;
        let _writer = ctx.provider_writer.lock().await;
        if model(ctx).as_ref() != Some(&chosen) || !ctx.tool_io.computer.enabled() {
            return Err(no("recipientChanged"));
        }
        check_capture_permission(ctx, cancel).await?;
        let image = local()?;
        let request = LocateRequest {
            recipient: Some(recipient.clone()),
            png: image["png"].as_str().map(str::to_owned),
            query: Some(query.into()),
            width: Some(w),
            height: Some(h),
            ..req
        };
        let answer = host
            .call_within::<ModelsComputerLocate>(request, std::time::Duration::from_secs(35))
            .await
            .map_err(|_| no("visionUnavailable"))?;
        if answer.endpoint != recipient {
            return Err(no("recipientChanged"));
        }
        let _ = local()?;
        match answer.point {
            Some([x, y]) if x < w && y < h => Ok(
                json!({"observation":observation,"point":[u64::from(x)+area["x"].as_u64().unwrap_or(0),u64::from(y)+area["y"].as_u64().unwrap_or(0)],"source":"vision"}),
            ),
            _ => Ok(json!({"observation":observation,"point":null})),
        }
    };
    let result = tokio::select! {biased; ()=cancel.cancelled()=>Err(no("cancelled")),()=peer.closed()=>Err(no("cancelled")),
    ()=ctx.cancel.cancelled()=>Err(no("cancelled")),r=action=>r};
    host.shutdown().await;
    result
}

fn describe(chosen: &piarc_protocol::session::ModelRef) -> LocateRequest {
    LocateRequest {
        provider: chosen.provider.clone(),
        model: chosen.id.clone(),
        recipient: None,
        query: None,
        png: None,
        width: None,
        height: None,
    }
}

async fn check_capture_permission(
    ctx: &Ctx,
    cancel: &CancellationToken,
) -> Result<(), ErrorObject> {
    let report = ctx
        .tool_io
        .computer
        .command(json!({"op":"status"}), cancel)
        .await
        .map_err(no)?;
    let p = &report["permissions"];
    let allowed = if cfg!(target_os = "macos") {
        p["accessibility"] == true && p["screenRecording"] == true
    } else {
        cfg!(windows) && p["ordinaryDesktop"] == true
    };
    if allowed {
        Ok(())
    } else {
        Err(no("osPermissionRequired"))
    }
}
