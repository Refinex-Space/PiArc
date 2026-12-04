//! Poll the original receipt. This worker has no path to a generation POST.
use super::*;
use piarc_web::{Call, MediaKind, Method, Reach};

use std::time::Duration;

const ORIGIN: &str = "https://api.dev.runwayml.com/v1";

fn runway_origin(fixture: Option<&str>, test_vault: bool) -> Result<&str> {
    match fixture {
        Some(value)
            if piarc_web::parse_target(value).is_ok_and(|u| {
                u.scheme() == "https"
                    && matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
                    && u.port().is_some()
                    && u.path() == "/v1"
                    && u.query().is_none()
                    && u.fragment().is_none()
            }) =>
        {
            Ok(value)
        }
        Some(_) => Err(fail(
            ErrorKind::PermissionDenied,
            "Invalid isolated media endpoint.",
        )),
        None if test_vault => Err(fail(
            ErrorKind::HostUnavailable,
            "The isolated test vault requires a local media fixture.",
        )),
        None => Ok(ORIGIN),
    }
}

impl ToolIo {
    pub(super) fn media_origin(&self) -> Result<&str> {
        runway_origin(
            self.config
                .web
                .media_fixture
                .as_ref()
                .map(|(url, _)| url.as_str()),
            self.secrets
                .as_ref()
                .is_none_or(crate::secrets::SecretsService::has_test_key),
        )
    }
    pub(super) fn media_fetcher(&self) -> Result<std::sync::Arc<piarc_web::Fetcher>> {
        if let Some((_, ca)) = &self.config.web.media_fixture {
            return self
                .media_test_client
                .get_or_init(|| {
                    piarc_web::Fetcher::fixture(ca)
                        .map(std::sync::Arc::new)
                        .map_err(|e| e.to_error_object())
                })
                .clone();
        }
        self.web.fetcher(&self.config.web)
    }
    async fn runway_call(
        &self,
        account: &Account,
        method: Method,
        path: &str,
        body: Vec<u8>,
        token: &CancellationToken,
    ) -> Result<(u16, Value)> {
        let fetcher = self.media_fetcher()?;
        let origin = self.media_origin()?;
        let proxy = self.proxy.effective(&self.config.data_dir);
        let result = fetcher
            .call_with_proxy(
                &Call {
                    method,
                    url: format!("{origin}/{path}"),
                    headers: vec![
                        ("Authorization".into(), format!("Bearer {}", account.key)),
                        ("Content-Type".into(), "application/json".into()),
                        ("X-Runway-Version".into(), "2024-11-06".into()),
                    ],
                    body,
                    max_body_bytes: 256 * 1024,
                },
                Reach::Public,
                proxy.as_deref(),
                token,
            )
            .await
            .map_err(|_| fail(ErrorKind::IoError, "mediaNetworkFailed"))?;
        let data = if result.truncated || result.body.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&result.body).unwrap_or(Value::Null)
        };
        Ok((result.status, data))
    }

    pub(super) async fn persist_job(&self, j: &mut MediaJob) -> Result<()> {
        let mut update = j.clone();
        if !self
            .services()?
            .storage
            .run(move |s| s.advance_media_job(&mut update))
            .await
            .map_err(db)?
            .map_err(sql)?
        {
            return Err(fail(ErrorKind::Busy, "mediaStateChanged"));
        }
        j.revision += 1;
        Ok(())
    }

    pub(super) async fn submit_media(
        &self,
        j: &mut MediaJob,
        acct: &Account,
        r: &runway::Request,
        source: Option<String>,
        token: &CancellationToken,
    ) -> Result<()> {
        let body = serde_json::to_vec(&r.body(source))
            .map_err(|_| runway::invalid("Invalid media input."))?;
        let response = self
            .runway_call(acct, Method::Post, r.endpoint(), body, token)
            .await;
        match response {
            Ok((200..=299, v)) if v["id"].as_str().is_some_and(runway::task_id) => {
                j.state["remoteId"] = v["id"].clone();
                if let Some(estimate) = v
                    .pointer("/estimatedCost/credits")
                    .and_then(Value::as_f64)
                    .filter(|n| n.is_finite() && *n >= 0.)
                {
                    j.state["providerEstimateCredits"] = json!(estimate);
                    let reserved = j.state["reservedCredits"].as_f64().unwrap_or(0.);
                    j.state["reservedCredits"] = json!(reserved.max(estimate));
                }
                j.state["phase"] = json!("queued");
            }
            Ok((status @ (400 | 401 | 403 | 402 | 404 | 422 | 429), _)) => {
                j.state["phase"] = json!("failed");
                j.state["reason"] = json!(status_reason(status));
                j.state["ended"] = json!(crate::storage::now_ms());
                // A rejected submission never yielded an accepted task.
                j.state["reservedCredits"] = json!(0);
            }
            _ => {
                j.state["phase"] = json!("submissionUnknown");
                j.state["reason"] = json!("deliveryUnknown");
            }
        }
        self.persist_job(j).await?;
        self.media_wake.notify_one();
        Ok(())
    }

    pub(crate) fn start_media_worker(&self, cancel: CancellationToken) {
        let io = self.clone();
        tokio::spawn(async move {
            loop {
                let jobs = match io.services() {
                    Ok(s) => s.storage.run(|s| s.recoverable_media_jobs()).await,
                    Err(_) => return,
                };
                match jobs {
                    Ok(Ok(jobs)) if jobs.is_empty() => {
                        tokio::select! {()=cancel.cancelled()=>return,()=io.media_wake.notified()=>{}}
                        continue;
                    }
                    Ok(Ok(jobs)) => {
                        for mut job in jobs {
                            if cancel.is_cancelled() {
                                return;
                            }
                            if job.state["nextCheck"].as_i64().unwrap_or(0)
                                > crate::storage::now_ms()
                            {
                                continue;
                            }
                            if let Err(error) = io.poll_media(&mut job, &cancel).await
                                && !cancel.is_cancelled()
                                && error.data.kind != ErrorKind::Busy
                            {
                                // Keep provider identity; slow down after a transient fault.
                                let attempts = job.state["pollFailures"].as_u64().unwrap_or(0) + 1;
                                job.state["pollFailures"] = json!(attempts);
                                job.state["reason"] = json!("pollFailed");
                                job.state["nextCheck"] = json!(
                                    crate::storage::now_ms()
                                        + i64::try_from(5000_u64 << attempts.min(6))
                                            .unwrap_or(300000)
                                );
                                if attempts >= 12 {
                                    job.state["phase"] = json!("paused");
                                }
                                if let Err(e) = io.persist_job(&mut job).await
                                    && e.data.kind != ErrorKind::Busy
                                {
                                    tracing::warn!("cannot persist media polling failure");
                                }
                            }
                        }
                    }
                    _ if cancel.is_cancelled() => return,
                    _ => tracing::warn!("cannot read remote media tasks"),
                }
                tokio::select! {()=cancel.cancelled()=>return,()=io.media_wake.notified()=>{},()=io.tasks.clock().sleep(Duration::from_secs(5))=>{}}
            }
        });
    }

    async fn authorized_media_account(&self, j: &MediaJob) -> Result<Option<Account>> {
        let session = j.session.clone();
        let archived = self
            .services()?
            .storage
            .run(move |s| s.session(&session))
            .await
            .map_err(db)?
            .map_err(sql)?
            .is_some_and(|r| r.archived);
        let Some(path) = j.state["workspace"].as_str() else {
            return Ok(None);
        };
        if archived
            || !self
                .services()?
                .trust
                .state(std::path::Path::new(path))
                .await
                .is_trusted()
        {
            return Ok(None);
        }
        self.job_account(j).await
    }
    async fn poll_media(&self, j: &mut MediaJob, token: &CancellationToken) -> Result<()> {
        let Some(acct) = self.authorized_media_account(j).await? else {
            j.state["phase"] = json!("paused");
            j.state["reason"] = json!("authorizationChanged");
            return self.persist_job(j).await;
        };
        let id = j.state["remoteId"]
            .as_str()
            .filter(|s| runway::task_id(s))
            .ok_or_else(|| runway::invalid("Invalid task ID."))?;
        let (status, v) = if acct.gateway.is_some() {
            self.gateway_poll(&acct, id, token).await?
        } else {
            self.runway_call(&acct, Method::Get, &format!("tasks/{id}"), vec![], token)
                .await?
        };
        if status == 429 || status >= 500 {
            return Err(fail(ErrorKind::IoError, "temporaryProviderFailure"));
        }
        let cancelling = j.state["phase"] == "cancelRequested";
        if cancelling && status == 404 {
            j.state["phase"] = json!("cancelled");
            j.state["reason"] = json!("cancelSent");
            j.state["ended"] = json!(crate::storage::now_ms());
            return self.persist_job(j).await;
        }
        if !(200..300).contains(&status) {
            j.state["phase"] = json!("paused");
            j.state["reason"] = json!(status_reason(status));
            return self.persist_job(j).await;
        }
        if v["id"] != id {
            return Err(fail(ErrorKind::InvalidRequest, "mismatchedTaskId"));
        }
        let phase = apply_status(j, &v)?;
        if cancelling && !matches!(phase, "cancelled" | "failed") {
            j.state["phase"] = json!(if phase == "downloading" {
                "cancelled"
            } else {
                "cancelRequested"
            });
            j.state["reason"] = json!(if phase == "downloading" {
                "lateCompletion"
            } else {
                "cancelSent"
            });
            return self.persist_job(j).await;
        }
        self.persist_job(j).await?;
        if phase == "downloading" {
            if let Err(e) = self.retrieve_media(j, &acct, &v, token).await {
                if token.is_cancelled() {
                    return Err(e);
                }
                if e.data.kind == ErrorKind::Busy {
                    return Err(e);
                }
                j.state["phase"] = json!("downloadFailed");
                j.state["reason"] = json!(e.message);
            }
            self.persist_job(j).await?;
            if j.state["phase"] == "completed" {
                self.tasks.add_notice(&j.session,crate::tasks::Notice{
                    key:format!("media:{}",j.id),source:j.id.clone(),
                    kind:piarc_protocol::context::ReminderType::BackgroundTask,
                    text:format!("The requested {} is ready. Its session artifact ID is {}. MediaArtifact can inspect it or prepare a project copy.",j.state["kind"].as_str().unwrap_or("media"),j.id),
                    wake:false,
                });
            }
        }
        Ok(())
    }

    async fn retrieve_media(
        &self,
        j: &mut MediaJob,
        acct: &Account,
        v: &Value,
        token: &CancellationToken,
    ) -> Result<()> {
        let id = j.state["remoteId"]
            .as_str()
            .filter(|id| runway::task_id(id))
            .ok_or_else(|| runway::invalid("Invalid task ID."))?;
        let content;
        let (url, key) = if let Some(url) = v.pointer("/output/0").and_then(Value::as_str) {
            (url, None)
        } else if let Some(grant) = &acct.gateway {
            content = format!("{}/videos/{id}/content", grant.endpoint);
            (content.as_str(), Some(acct.key.as_str()))
        } else {
            return Err(runway::invalid("Missing media result."));
        };
        self.download_artifact(j, url, key, token).await
    }

    pub(super) async fn download_artifact(
        &self,
        j: &mut MediaJob,
        url: &str,
        first_hop_key: Option<&str>,
        cancel: &CancellationToken,
    ) -> Result<()> {
        let data = self.config.data_dir.clone();
        let owner = j.session.clone();
        let id = j.id.clone();
        let original =
            tokio::task::spawn_blocking(move || artifact::Original::new(&data, &owner, &id))
                .await
                .map_err(|_| fail(ErrorKind::InternalError, "mediaStorageFailed"))??;
        let mut file = tokio::fs::File::from_std(original.file.try_clone().map_err(disk)?);
        let token = cancel;
        let image = j.state["kind"] == "image";
        let audio = j.state["kind"] == "audio";
        let max = if image {
            piarc_fs::project::images::MAX_IMAGE_BYTES as u64
        } else if audio {
            16 * 1024 * 1024
        } else {
            artifact::VIDEO_LIMIT
        };
        let proxy = self.proxy.effective(&self.config.data_dir);
        let fetcher = self.media_fetcher()?;
        let kind = if image {
            MediaKind::Image
        } else if audio {
            MediaKind::Audio
        } else {
            MediaKind::Video
        };
        let (tx, mut rx) = tokio::sync::watch::channel((0u64, None));
        let output = {
            let transfer = fetcher.download_media(
                piarc_web::MediaDownload {
                    url,
                    first_hop_key,
                    kind,
                    max_bytes: max,
                    proxy: proxy.as_deref(),
                    cancel: token,
                },
                &mut file,
                |size, total| {
                    tx.send_replace((size, total));
                },
            );
            tokio::pin!(transfer);
            loop {
                tokio::select! {
                    result=&mut transfer=>break result.map_err(|_|fail(ErrorKind::IoError,"mediaDownloadFailed"))?,
                    updated=rx.changed()=>{
                        if updated.is_err(){return Err(fail(ErrorKind::IoError,"mediaDownloadFailed"));}
                        let (size,total)=*rx.borrow_and_update();
                        j.state["received"]=json!(size);j.state["total"]=json!(total);
                        self.persist_job(j).await?;
                    }
                }
            }
        };
        drop(file);
        let hash = piarc_checkpoint::to_hex(&output.digest);
        j.state["received"] = json!(output.size);
        j.state["total"] = json!(output.size);
        j.state["artifact"] =
            tokio::task::spawn_blocking(move || original.commit(&output.mime, output.size, &hash))
                .await
                .map_err(|_| fail(ErrorKind::InternalError, "mediaDecodeFailed"))??;
        j.state["phase"] = json!("completed");
        j.state["ended"] = json!(crate::storage::now_ms());
        Ok(())
    }

    pub(crate) async fn media_control(
        &self,
        id: &str,
        turn: &str,
        call: &str,
        retry: bool,
    ) -> Result<Value> {
        let mut j = self
            .media_by_call(id, turn, call)
            .await?
            .ok_or_else(|| runway::invalid("Unknown media call."))?;
        if !matches!(
            j.state["phase"].as_str(),
            Some("queued" | "generating" | "downloading" | "downloadFailed" | "paused")
        ) {
            return Err(runway::invalid("Media task cannot be changed."));
        }
        let remote = j.state["remoteId"]
            .as_str()
            .filter(|id| runway::task_id(id))
            .ok_or_else(|| runway::invalid("Missing provider receipt."))?
            .to_owned();
        let account = self
            .authorized_media_account(&j)
            .await?
            .ok_or_else(|| fail(ErrorKind::PermissionDenied, "mediaAuthorizationChanged"))?;
        if retry {
            if !matches!(j.state["phase"].as_str(), Some("downloadFailed" | "paused")) {
                return Err(runway::invalid("Media job is active."));
            }
            j.state["phase"] = json!("queued");
            j.state["pollFailures"] = json!(0);
            j.state["nextCheck"] = json!(0);
        } else if account.gateway.is_some()
            || matches!(
                j.state["phase"].as_str(),
                Some("downloading" | "downloadFailed")
            )
        {
            j.state["phase"] = json!("paused");
            j.state["reason"] = json!(if account.gateway.is_some() {
                "localPause"
            } else {
                "downloadPaused"
            });
        } else {
            j.state["phase"] = json!("cancelRequested");
            self.persist_job(&mut j).await?;
            let result = self
                .runway_call(
                    &account,
                    Method::Delete,
                    &format!("tasks/{remote}"),
                    vec![],
                    &CancellationToken::new(),
                )
                .await;
            let accepted = matches!(result, Ok((200..=299, _)));
            j.state["phase"] = json!(if accepted {
                "cancelRequested"
            } else {
                "paused"
            });
            j.state["nextCheck"] = json!(0);
            j.state["reason"] = json!(if accepted {
                "cancelSent"
            } else {
                "cancelUnconfirmed"
            });
        }
        self.persist_job(&mut j).await?;
        self.media_wake.notify_one();
        Ok(public(&j))
    }
}
fn apply_status(j: &mut MediaJob, v: &Value) -> Result<&'static str> {
    j.state["pollFailures"] = json!(0);
    j.state["reason"] = Value::Null;
    j.state["nextCheck"] = json!(crate::storage::now_ms() + 5000);
    let phase = match v["status"].as_str() {
        Some("PENDING" | "THROTTLED") => "queued",
        Some("RUNNING") => "generating",
        Some("FAILED") => "failed",
        Some("CANCELLED") => "cancelled",
        Some("SUCCEEDED") => "downloading",
        _ => return Err(fail(ErrorKind::InvalidRequest, "unknownProviderState")),
    };
    j.state["phase"] = json!(phase);
    j.state["progress"] = if phase == "generating" {
        v["progress"]
            .as_f64()
            .filter(|n| (0.0..=1.0).contains(n))
            .map_or(Value::Null, |n| json!(n))
    } else {
        Value::Null
    };
    if let Some(cost) = v
        .pointer("/cost/credits")
        .and_then(Value::as_f64)
        .filter(|n| *n >= 0.0)
    {
        j.state["credits"] = json!(cost);
    }
    if matches!(phase, "failed" | "cancelled") {
        j.state["ended"] = json!(crate::storage::now_ms());
    }
    Ok(phase)
}
pub(super) fn status_reason(status: u16) -> &'static str {
    match status {
        401 | 403 => "unauthorized",
        402 => "insufficientCredits",
        404 => "taskOrModelUnavailable",
        429 => "rateLimited",
        _ => "providerRejected",
    }
}

#[cfg(test)]
mod egress_tests {
    #[test]
    fn an_isolated_media_account_has_no_public_fallback() {
        assert!(super::runway_origin(None, true).is_err());
        assert!(super::runway_origin(Some("https://unconfigured.invalid/v1"), true).is_err());
        assert_eq!(
            super::runway_origin(Some("https://localhost:8443/v1"), true).unwrap(),
            "https://localhost:8443/v1"
        );
        assert_eq!(super::runway_origin(None, false).unwrap(), super::ORIGIN);
    }
}
