//! Explicit Images JSON and asynchronous Videos JSON contracts on an authorized connection.
use super::*;
use piarc_web::{Call, Method, Reach};
use std::io::Write;

impl ToolIo {
    pub(super) fn check_gateway_target(&self, endpoint: &str) -> Result<()> {
        if self
            .secrets
            .as_ref()
            .is_none_or(crate::secrets::SecretsService::has_test_key)
        {
            let fixture = self
                .config
                .web
                .media_fixture
                .as_ref()
                .and_then(|(s, _)| piarc_web::parse_target(s).ok());
            let target = piarc_web::parse_target(endpoint)
                .map_err(|_| runway::invalid("Invalid media endpoint."))?;
            if !fixture.is_some_and(|u| {
                matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
                    && u.port().is_some()
                    && u.origin() == target.origin()
            }) {
                return Err(fail(ErrorKind::PermissionDenied, "mediaTestOriginRequired"));
            }
        }
        Ok(())
    }

    async fn gateway_transport(
        &self,
        acct: &Account,
        method: Method,
        path: &str,
        body: Value,
        max: usize,
        token: &CancellationToken,
    ) -> Result<piarc_web::Reply> {
        let grant = acct
            .gateway
            .as_ref()
            .ok_or_else(|| runway::invalid("Missing media connection."))?;
        self.check_gateway_target(&grant.endpoint)?;
        self.media_fetcher()?
            .call_with_proxy_deadline(
                &Call {
                    method,
                    url: format!("{}/{path}", grant.endpoint),
                    headers: vec![
                        ("Authorization".into(), format!("Bearer {}", acct.key)),
                        ("Content-Type".into(), "application/json".into()),
                    ],
                    body: if body.is_null() {
                        vec![]
                    } else {
                        serde_json::to_vec(&body)
                            .map_err(|_| runway::invalid("Invalid media input."))?
                    },
                    max_body_bytes: max,
                },
                if grant.endpoint.starts_with("http://") {
                    Reach::Loopback
                } else {
                    Reach::Configured
                },
                self.proxy.effective(&self.config.data_dir).as_deref(),
                token,
                std::time::Duration::from_secs(300),
            )
            .await
            .map_err(|_| fail(ErrorKind::IoError, "mediaNetworkFailed"))
    }
    async fn gateway_call(
        &self,
        acct: &Account,
        method: Method,
        path: &str,
        body: Value,
        max: usize,
        token: &CancellationToken,
    ) -> Result<(u16, Value)> {
        let reply = self
            .gateway_transport(acct, method, path, body, max, token)
            .await?;
        let value = if reply.truncated {
            Value::Null
        } else {
            serde_json::from_slice(&reply.body).unwrap_or(Value::Null)
        };
        Ok((reply.status, value))
    }

    pub(super) async fn submit_gateway(
        &self,
        j: &mut MediaJob,
        acct: &Account,
        req: &runway::Request,
        source: Option<String>,
        token: &CancellationToken,
    ) -> Result<()> {
        if req.kind() == "audio" {
            return self.submit_gateway_speech(j, acct, req, token).await;
        }
        let image = req.kind() == "image";
        let mut body = json!({"model":j.state["model"],"prompt":req.prompt});
        let path = if image {
            body["size"] = json!(req.ratio().unwrap_or("1024:1024").replace(':', "x"));
            body["n"] = json!(1);
            if let Some(uri) = source {
                body["images"] = json!([{"image_url":uri}]);
                "images/edits"
            } else {
                "images/generations"
            }
        } else {
            body["seconds"] = json!(req.seconds().unwrap_or(5).to_string());
            body["size"] = json!(req.ratio().unwrap_or("1280:720").replace(':', "x"));
            if let Some(uri) = source {
                body["input_reference"] = json!({"image_url":uri});
            }
            "videos"
        };
        let max = if image {
            piarc_fs::project::images::MAX_IMAGE_BYTES.div_ceil(3) * 4 + 64 * 1024
        } else {
            256 * 1024
        };
        let response = self
            .gateway_call(acct, Method::Post, path, body, max, token)
            .await;
        match response {
            Ok((200..=299, v)) if image => {
                // Synchronous image creation has no reusable receipt. Do not POST again on loss.
                let result = self.gateway_image(j, &v, token).await;
                if let Err(error) = result {
                    j.state["reason"] = json!(error.message);
                    j.state["phase"] = json!("failed");
                }
                j.state["ended"] = json!(crate::storage::now_ms());
            }
            Ok((200..=299, v)) if v["id"].as_str().is_some_and(runway::task_id) => {
                j.state["remoteId"] = v["id"].clone();
                j.state["phase"] = json!("queued");
            }
            Ok((status @ (400 | 401 | 402 | 403 | 404 | 405 | 413 | 415 | 422 | 429), v)) => {
                j.state["phase"] = json!("failed");
                let code = v.pointer("/error/code").and_then(Value::as_str);
                let reason = match (status, code) {
                    (
                        _,
                        Some("content_policy_violation" | "moderation_blocked" | "content_filter"),
                    ) => "contentRejected",
                    (405 | 415, _) => "unsupportedEndpoint",
                    _ => super::worker::status_reason(status),
                };
                j.state["reason"] = json!(reason);
                j.state["ended"] = json!(crate::storage::now_ms());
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
    async fn submit_gateway_speech(
        &self,
        j: &mut MediaJob,
        acct: &Account,
        req: &runway::Request,
        token: &CancellationToken,
    ) -> Result<()> {
        let body = json!({"model":j.state["model"],"input":req.prompt,"voice":req.voice(),"response_format":"mp3"});
        let response = self
            .gateway_transport(
                acct,
                Method::Post,
                "audio/speech",
                body,
                16 * 1024 * 1024,
                token,
            )
            .await;
        match response {
            Ok(r) if (200..300).contains(&r.status) => {
                let result = if !r.truncated
                    && r.content_type
                        .as_deref()
                        .and_then(|s| s.split(';').next())
                        .is_some_and(|s| {
                            matches!(
                                s.trim(),
                                "audio/mpeg" | "audio/mp3" | "audio/wav" | "audio/x-wav"
                            )
                        }) {
                    let mime =
                        if r.content_type.as_deref().is_some_and(|s| {
                            s.starts_with("audio/mpeg") || s.starts_with("audio/mp3")
                        }) {
                            "audio/mpeg"
                        } else {
                            "audio/wav"
                        };
                    self.store_gateway_bytes(j, r.body, Some(mime)).await
                } else {
                    Err(runway::invalid("invalidMediaResponse"))
                };
                if let Err(e) = result {
                    j.state["phase"] = json!("failed");
                    j.state["reason"] = json!(e.message);
                }
                j.state["ended"] = json!(crate::storage::now_ms());
            }
            Ok(r)
                if matches!(
                    r.status,
                    400 | 401 | 402 | 403 | 404 | 405 | 413 | 415 | 422 | 429
                ) =>
            {
                j.state["phase"] = json!("failed");
                j.state["reason"] = json!(super::worker::status_reason(r.status));
                j.state["ended"] = json!(crate::storage::now_ms());
            }
            _ => {
                j.state["phase"] = json!("submissionUnknown");
                j.state["reason"] = json!("deliveryUnknown");
            }
        }
        self.persist_job(j).await
    }
    async fn gateway_image(
        &self,
        j: &mut MediaJob,
        v: &Value,
        token: &CancellationToken,
    ) -> Result<()> {
        let item = v["data"]
            .as_array()
            .filter(|a| a.len() == 1)
            .and_then(|a| a.first())
            .ok_or_else(|| runway::invalid("invalidMediaResponse"))?;
        if let Some(b64) = item["b64_json"].as_str() {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(b64)
                .map_err(|_| runway::invalid("invalidMediaResponse"))?;
            return self.store_gateway_bytes(j, bytes, None).await;
        }
        let url = item["url"]
            .as_str()
            .ok_or_else(|| runway::invalid("invalidMediaResponse"))?;
        self.download_artifact(j, url, None, token).await
    }
    async fn store_gateway_bytes(
        &self,
        j: &mut MediaJob,
        bytes: Vec<u8>,
        mime: Option<&'static str>,
    ) -> Result<()> {
        let dir = self.config.data_dir.clone();
        let session = j.session.clone();
        let id = j.id.clone();
        j.state["artifact"] = tokio::task::spawn_blocking(move || {
            let kind = match mime {
                Some(m) => m,
                None => {
                    piarc_fs::project::images::generated_image(&bytes)
                        .map_err(|_| runway::invalid("invalidMediaResponse"))?
                        .0
                }
            };
            let mut original = artifact::Original::new(&dir, &session, &id)?;
            original.file.write_all(&bytes).map_err(disk)?;
            original.commit(kind, bytes.len() as u64, &artifact::digest(&bytes))
        })
        .await
        .map_err(|_| fail(ErrorKind::InternalError, "mediaDecodeFailed"))??;
        j.state["phase"] = json!("completed");
        Ok(())
    }
    pub(super) async fn gateway_poll(
        &self,
        acct: &Account,
        id: &str,
        token: &CancellationToken,
    ) -> Result<(u16, Value)> {
        let (status, v) = self
            .gateway_call(
                acct,
                Method::Get,
                &format!("videos/{id}"),
                Value::Null,
                256 * 1024,
                token,
            )
            .await?;
        if !(200..300).contains(&status) {
            return Ok((status, Value::Null));
        }
        if v["id"] != id {
            return Err(runway::invalid("mismatchedTaskId"));
        }
        let state = match v["status"].as_str() {
            Some("queued" | "pending") => "PENDING",
            Some("in_progress" | "processing") => "RUNNING",
            Some("completed") => "SUCCEEDED",
            Some("failed" | "expired") => "FAILED",
            Some("cancelled" | "canceled") => "CANCELLED",
            _ => return Err(runway::invalid("unknownProviderState")),
        };
        let progress = v["progress"]
            .as_f64()
            .filter(|p| (0.0..=100.0).contains(p))
            .map(|p| p / 100.);
        Ok((
            status,
            json!({"id":id,"status":state,"progress":progress,"output":[v["video_url"]]}),
        ))
    }
}
