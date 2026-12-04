//! Authorized media generation. The provider receives only the approved prompt and source.
mod artifact;
mod audio;
mod branches;
mod gateway;
pub(super) mod import;
mod reference;
mod routing;
pub(crate) use routing::MediaModels;
mod runway;
mod worker;
use super::{ToolIo, policy};
use base64::Engine as _;
use piarc_host::Peer;
use piarc_protocol::{ErrorKind, ErrorObject};
use piarc_store::media_jobs::MediaJob;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::path::PathBuf;
use tokio_util::sync::CancellationToken;

type Result<T> = std::result::Result<T, ErrorObject>;
fn fail(kind: ErrorKind, reason: &str) -> ErrorObject {
    ErrorObject::new(kind, reason, false)
}
fn db(e: crate::Error) -> ErrorObject {
    e.to_error_object()
}
fn sql(e: piarc_store::Error) -> ErrorObject {
    e.to_error_object()
}
fn disk(_: std::io::Error) -> ErrorObject {
    fail(ErrorKind::IoError, "mediaStorageFailed")
}

const VAULT: &str = "media/runway";
const DAY: i64 = 24 * 60 * 60 * 1000;
use piarc_protocol::media::MediaRunParams as Run;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    key: String,
    id: String,
    #[serde(skip)]
    gateway: Option<routing::Grant>,
}

impl Account {
    fn billing_detail(&self, credits: u32) -> String {
        self.gateway.as_ref().map_or_else(
            || format!("{credits} Runway credits (estimate)"),
            |g| {
                format!(
                    "API billing · price set by provider (unknown) · {}",
                    g.endpoint
                )
            },
        )
    }
}

struct SourceMedia {
    data_uri: String,
    ratio: Option<String>,
}

impl ToolIo {
    fn media_budget(&self) -> Result<u32> {
        let settings = crate::client_settings::read(&self.config.data_dir).map_err(db)?;
        let managed = self.config.managed.snapshot();
        let pointer = "/mediaGeneration/runwayDailyCredits";
        Ok(managed
            .managed
            .value
            .pointer(pointer)
            .or_else(|| settings.pointer(pointer))
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok())
            .filter(|v| *v <= 100_000)
            .unwrap_or(0))
    }

    async fn media_account(&self) -> Result<Option<Account>> {
        let Some(vault) = &self.secrets else {
            return Ok(None);
        };
        let Some(value) = vault.value_of(VAULT).await? else {
            return Ok(None);
        };
        serde_json::from_value(Value::Object(value))
            .map(Some)
            .map_err(|_| fail(ErrorKind::CredentialStoreUnavailable, "invalidMediaAccount"))
    }

    async fn committed_media_credits(&self) -> Result<f64> {
        let since = crate::storage::now_ms() - DAY;
        self.services()?
            .storage
            .run(move |s| s.media_credits_used(since))
            .await
            .map_err(db)?
            .map_err(sql)
    }
    pub(super) async fn offered_media_tools(
        &self,
        session: &str,
    ) -> Result<std::collections::BTreeMap<String, String>> {
        let candidates = self.media_candidates(session).await?;
        let mut tools = std::collections::BTreeMap::new();
        if candidates.is_empty() {
            return Ok(tools);
        }
        let remaining = f64::from(self.media_budget()?) - self.committed_media_credits().await?;
        for tool in runway::TOOLS {
            for account in &candidates {
                let source = if let Some(g) = &account.gateway {
                    let Some(model) = g.models.model(tool, false) else {
                        continue;
                    };
                    let inputs = if *tool == "GenerateVideo" && !g.models.first_frame {
                        " Text input only."
                    } else {
                        ""
                    };
                    format!(
                        "{} / {model}. API usage billed by this connection.{inputs}",
                        g.provider
                    )
                } else {
                    if !runway::eligible(tool, remaining) {
                        continue;
                    }
                    format!(
                        "Runway / {}. Billed in Runway credits.",
                        runway::tool_model(tool)
                    )
                };
                tools.insert((*tool).into(), source);
                break;
            }
        }
        Ok(tools)
    }
    pub(crate) async fn media_settings(&self) -> Result<Value> {
        let budget = self.media_budget()?;
        let key = self.media_account().await?.is_some();
        let credits = self.committed_media_credits().await?;
        let eligible = |tool| key && runway::eligible(tool, f64::from(budget) - credits);
        Ok(
            json!({"provider":"runway","hasKey":key,"dailyCredits":budget,"committedCredits":credits,"routing":self.media_catalog().await?,
            "capabilities":{"imageGeneration":eligible("GenerateImage"),"imageEditing":eligible("EditImage"),"textToVideo":eligible("GenerateVideo"),"imageToVideo":eligible("GenerateVideo"),"videoEditing":eligible("EditVideo"),
            "textToSpeech":eligible("GenerateSpeech"),"asyncJobSupport":true,"determinateProgress":"whenReported","partialImageStreaming":false,"videoExtension":false,"accountEntitlement":"unknownUntilProviderResponse"}}),
        )
    }

    pub(crate) async fn configure_media(&self, credits: u32, key: Option<String>) -> Result<Value> {
        if credits > 100_000
            || key.as_ref().is_some_and(|k| {
                k.is_empty() || k.len() > 512 || !k.bytes().all(|b| b.is_ascii_graphic())
            })
        {
            return Err(runway::invalid("Invalid media settings."));
        }
        let _guard = self.media_config_lock.lock().await;
        if let Some(key) = key {
            let vault = self
                .secrets
                .as_ref()
                .ok_or_else(|| fail(ErrorKind::CredentialStoreUnavailable, "missingVault"))?;
            let account = self.media_account().await?;
            if !account.as_ref().is_some_and(|a| a.key == key) {
                let id = crate::sessions::new_session_id().map_err(db)?;
                let mut v = Map::new();
                v.insert("id".into(), json!(id));
                v.insert("key".into(), json!(key));
                vault.store_value(VAULT, Some(v)).await?;
            }
        }
        if credits > 0 && self.media_account().await?.is_none() {
            return Err(runway::invalid("Save the Runway API key first."));
        }
        let data = self.config.data_dir.clone();
        let managed = self.config.managed.clone();
        tokio::task::spawn_blocking(move || {
            crate::client_settings::write_user_value(
                &data,
                &managed,
                "/mediaGeneration/runwayDailyCredits",
                Some(json!(credits)),
            )
        })
        .await
        .map_err(|_| fail(ErrorKind::InternalError, "mediaSettingsFailed"))?
        .map_err(db)?;
        self.media_settings().await
    }

    pub(super) async fn media_by_call(
        &self,
        id: &str,
        turn: &str,
        call: &str,
    ) -> Result<Option<MediaJob>> {
        let (id, turn, call) = (id.to_owned(), turn.to_owned(), call.to_owned());
        self.services()?
            .storage
            .run(move |s| s.media_job_for_call(&id, &turn, &call))
            .await
            .map_err(db)?
            .map_err(sql)
    }

    pub(crate) async fn media_detail(&self, id: &str, turn: &str, call: &str) -> Result<Value> {
        Ok(self
            .media_by_call(id, turn, call)
            .await?
            .as_ref()
            .map_or(Value::Null, public))
    }

    fn media_dir(&self, id: &str) -> PathBuf {
        self.config.data_dir.join("sessions").join(id).join("media")
    }

    async fn media_source(
        &self,
        session: &str,
        request: &runway::Request,
    ) -> Result<Option<SourceMedia>> {
        let Some(source) = request.source().map(str::to_owned) else {
            return Ok(None);
        };
        let owner = session.to_owned();
        let row = self
            .services()?
            .storage
            .run(move |s| s.session_media_job(&owner, &source))
            .await
            .map_err(db)?
            .map_err(sql)?
            .ok_or_else(|| runway::invalid("Source artifact is unavailable in this session."))?;
        let a = &row.state["artifact"];
        let (Some(hash), Some(mime), Some(size)) =
            (a["hash"].as_str(), a["mime"].as_str(), a["bytes"].as_u64())
        else {
            return Err(runway::invalid("Source artifact is not ready."));
        };
        if row.state["phase"] != "completed"
            || !is_hash(hash)
            || size > 3_700_000
            || (if request.tool == "EditVideo" {
                mime != "video/mp4" || a["seconds"].as_f64().is_none_or(|n| n > 10.0)
            } else {
                !matches!(mime, "image/png" | "image/jpeg" | "image/webp")
            })
        {
            return Err(runway::invalid(
                "Unsupported reference type, duration or upload size.",
            ));
        }
        let path = self.media_dir(session).join(hash);
        let meta = tokio::fs::symlink_metadata(&path).await.map_err(disk)?;
        if !meta.is_file() || meta.len() != size {
            return Err(runway::invalid("Media reference changed."));
        }
        let bytes = tokio::fs::read(path).await.map_err(disk)?;
        if artifact::digest(&bytes) != hash {
            return Err(runway::invalid("Media reference changed."));
        }
        let ratio = a["width"]
            .as_u64()
            .zip(a["height"].as_u64())
            .map(|(w, h)| format!("{w}:{h}"));
        Ok(Some(SourceMedia {
            data_uri: format!(
                "data:{mime};base64,{}",
                base64::engine::general_purpose::STANDARD.encode(bytes)
            ),
            ratio,
        }))
    }

    pub(super) async fn media_run(&self, p: Run, peer: Peer) -> Result<Value> {
        if p.tool.name() == "MediaArtifact" {
            return self.media_reference(p, &peer).await;
        }

        let (_, _, mode) = self.claim_native_tool(
            p.tool.name(),
            &p.session_id,
            &p.tool_call_id,
            &p.input,
            &peer,
        )?;
        let s = self.session(&p.session_id)?;
        if s.subagent.is_some()
            || mode == piarc_protocol::policy::PermissionMode::Plan
            || !policy::computer_trusted(self, &s).await?
        {
            return Err(fail(ErrorKind::PermissionDenied, "mediaPolicyDenied"));
        }
        let turn = s
            .root_turn()
            .ok_or_else(|| runway::invalid("Missing active turn."))?;
        if let Some(job) = self
            .media_by_call(&p.session_id, &turn, &p.tool_call_id)
            .await?
        {
            return Ok(public(&job));
        }
        let (account, req, budget) = self.generation_route(&p).await?;
        let route = account.gateway.as_ref();
        if let Some(g) = route {
            self.check_gateway_target(&g.endpoint)?;
        } else {
            self.media_origin()?;
        }
        let model = route
            .and_then(|g| g.models.model(&req.tool, req.source().is_some()))
            .unwrap_or_else(|| req.model());
        let recipient = route.map_or("Runway", |g| g.provider.as_str());
        let cost = account.billing_detail(req.reserve());
        let fingerprint = artifact::digest(
            json!([account.id, p.tool.name(), p.input])
                .to_string()
                .as_bytes(),
        );
        let id = crate::sessions::new_session_id().map_err(db)?;
        let token = CancellationToken::new();
        let token_id = format!("media:{}", p.tool_call_id);
        super::lock(&s.running).insert(token_id.clone(), token.clone());
        let result = async {
            let reference = req.source().map(|id| format!("\nReference artifact: {id}")).unwrap_or_default();
            let detail = format!("{} · {} · {}\n{}{}", p.tool.name(), model, cost, req.prompt, reference);
            self.ask_native_operation(&p.session_id, &id, ("MediaGeneration", recipient), detail, &peer, &token).await?;
            let source = self.media_source(&p.session_id, &req).await?;
            let ratio=req.ratio().map(str::to_owned).or_else(||source.as_ref().and_then(|r|r.ratio.clone()));
            let source=source.map(|r|r.data_uri);
            if token.is_cancelled() || peer.is_closed()
                || self.environment_mode(&p.session_id)? == piarc_protocol::policy::PermissionMode::Plan
                || !policy::computer_trusted(self, &s).await?
                || !self.media_candidates(&p.session_id).await?.iter().any(|a| a.id == account.id)
                || (route.is_none() && self.media_budget()? != budget) {
                return Err(fail(ErrorKind::PermissionDenied, "mediaAuthorizationChanged"));
            }
            let now = crate::storage::now_ms();
            let mut job = MediaJob {
                id, session: p.session_id.clone(), turn: turn.clone(), call: p.tool_call_id.clone(),
                created: now, revision: 0,
                state: json!({
                    "phase": "submitting", "fingerprint": fingerprint, "workspace": s.project(), "account": account.id,
                    "tool": p.tool.name(), "kind": req.kind(), "model": model, "ratio": ratio,
                    "provider":route.map_or("runway",|g|&g.provider),"connection":route.map(|g|&g.provider),"billing":if route.is_some() {"api"}else{"runwayCredits"},
                    "duration": req.seconds(), "voice": req.voice(), "source": req.source(), "reservedCredits": route.is_none().then(||req.reserve()),
                }),
            };
            self.reserve_and_submit(&mut job,budget,&req,&account,source,&token).await
        }.await;
        super::lock(&s.running).remove(&token_id);
        result
    }
    async fn reserve_and_submit(
        &self,
        job: &mut MediaJob,
        budget: u32,
        req: &runway::Request,
        account: &Account,
        source: Option<String>,
        token: &CancellationToken,
    ) -> Result<Value> {
        let insert = job.clone();
        let job_created = job.created;
        let services = self.services()?;
        let reserved = services
            .storage
            .run(move |store| store.reserve_media_job(&insert, job_created - DAY, budget))
            .await
            .map_err(db)?
            .map_err(sql)?;
        if !reserved {
            if let Some(existing) = self
                .media_by_call(&job.session, &job.turn, &job.call)
                .await?
            {
                return Ok(public(&existing));
            }
            return Err(fail(
                ErrorKind::Busy,
                "Duplicate attempt or media budget, storage or concurrency limit reached.",
            ));
        }
        let audit = json!({
            "provider": job.state["provider"], "model": job.state["model"], "tool": req.tool, "toolCallId": job.call,
            "generationId": job.id, "reservedCredits": job.state["reservedCredits"], "hasReference": req.source().is_some(),
        });
        if let Err(error) = services
            .record(
                "mediaGeneration",
                &job.session,
                self.session(&job.session)?.project(),
                &audit,
            )
            .await
        {
            job.state["phase"] = json!("failed");
            job.state["reason"] = json!("auditFailed");
            job.state["reservedCredits"] = json!(0);
            self.persist_job(job).await?;
            return Err(error);
        }
        if account.gateway.is_some() {
            self.submit_gateway(job, account, req, source, token)
                .await?;
        } else {
            self.submit_media(job, account, req, source, token).await?;
        }
        Ok(public(job))
    }
}
fn is_hash(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn public(j: &MediaJob) -> Value {
    let mut result =
        json!({"id":j.id,"created":j.created,"revision":j.revision,"provider":"runway"});
    if let Some(provider) = j.state.get("provider") {
        result["provider"] = provider.clone();
    }
    for key in [
        "phase",
        "tool",
        "kind",
        "billing",
        "model",
        "ratio",
        "duration",
        "voice",
        "source",
        "reservedCredits",
        "providerEstimateCredits",
        "credits",
        "progress",
        "artifact",
        "ended",
        "reason",
        "received",
        "total",
    ] {
        if let Some(v) = j.state.get(key) {
            result[key] = v.clone();
        }
    }
    result
}
