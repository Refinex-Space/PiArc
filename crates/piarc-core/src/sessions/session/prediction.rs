//! A speculative request never starts a host or acquires an exclusive session operation.
use super::Request;
use crate::error::{Error, Result};
use crate::sessions::{host_error, path_text};
use piarc_protocol::session::{PredictionParams, SessionPrediction};
use piarc_protocol::turn::TurnId;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::sync::Semaphore;

static CAPACITY: Semaphore = Semaphore::const_new(2);

impl super::SessionActor {
    pub(super) fn start_prediction(
        &mut self,
        turn: String,
        request: String,
        cancel: bool,
        reply: tokio::sync::oneshot::Sender<Result<Value>>,
    ) {
        let mut foreground = self.ctx.foreground.subscribe();
        if !cancel {
            if *foreground.borrow_and_update()
                || self.prediction_turn.as_ref() != Some(&turn)
                || self.exclusive
                || self.starting > 0
                || self.active_turn.is_some()
            {
                let _ = reply.send(Ok(Value::Null));
                return;
            }
            self.prediction_turn = None;
        }
        let parent = self.request();
        let seq = self.last_seq.clone();
        let revision = seq.load(std::sync::atomic::Ordering::Acquire);
        self.ctx.handle.spawn(async move {
            let task = parent.prediction(turn.clone(), request.clone(), cancel);
            tokio::pin!(task);
            let result = tokio::select! {
                result = &mut task => result,
                _ = foreground.changed(), if !cancel => {
                    let control = parent.prediction(turn, request, true);
                    let (result, _) = tokio::join!(task, control);
                    result.map(|_| Value::Null)
                }
            };
            let current = seq.load(std::sync::atomic::Ordering::Acquire) == revision
                && !parent.cancel.is_cancelled();
            let _ = reply.send(if current { result } else { Ok(Value::Null) });
        });
    }
}

impl Request {
    pub(super) async fn prediction(
        &self,
        turn: String,
        request: String,
        cancel: bool,
    ) -> Result<Value> {
        if [turn.as_str(), request.as_str()].iter().any(|s| {
            s.is_empty()
                || s.len() > 128
                || !s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        }) {
            return Err(Error::InvalidArgument {
                field: "prediction",
                reason: "invalid request identity".into(),
            });
        }
        let route = if cancel {
            None
        } else {
            self.tool_io.prediction_route(&self.id.0)?
        };
        let _permit = if cancel {
            None
        } else {
            if route.is_none() {
                return Ok(Value::Null);
            }
            let Ok(p) = CAPACITY.try_acquire() else {
                return Ok(Value::Null);
            };
            Some(p)
        };
        let Some(host) = self.ws.peek().await else {
            return Ok(Value::Null);
        };
        let params = PredictionParams {
            session_id: self.id.clone(),
            route: route.unwrap_or_default(),
            turn_id: TurnId(turn),
            request_id: request,
            cancel,
        };
        let answer = host
            .session_call_within::<SessionPrediction>(&self.id, params, Duration::from_secs(60))
            .await
            .map_err(host_error)?;
        let accounting = if let Some(usage) = answer.usage {
            Some(self.record_prediction_usage(usage).await?)
        } else {
            None
        };
        if self.tool_io.prediction_route(&self.id.0)?.is_none() {
            return Ok(Value::Null);
        }
        Ok(
            json!({"text":answer.text, "leaf":answer.leaf, "outcome":answer.outcome, "accounting":accounting,"phase":answer.phase,"timing":answer.timing}),
        )
    }
    async fn record_prediction_usage(
        &self,
        u: piarc_protocol::session::SideChatUsage,
    ) -> Result<Value> {
        use crate::usage::{PriceBook, Pricing, Tokens, dollars};
        let id = self.id.0.clone();
        let workspace = path_text(&self.ws.path);
        let user_prices = self.tool_io.prediction_prices();
        self.storage
            .run(move |db| {
                let tokens = Tokens {
                    input: u.input.into(),
                    output: u.output.into(),
                    cache_read: u.cache_read.into(),
                    cache_write: u.cache_write.into(),
                    cache_write_1h: u.cache_write_1h.into(),
                };
                let record = piarc_store::RequestUsage {
                    entry_id: None,
                    at: Some(crate::storage::now_ms()),
                    kind: "auxiliary",
                    purpose: Some("promptPrediction".into()),
                    provider: u.model.provider.clone(),
                    model: u.model.id.clone(),
                    input: u.input.into(),
                    output: u.output.into(),
                    cache_read: u.cache_read.into(),
                    cache_write: u.cache_write.into(),
                    cache_write_1h: u.cache_write_1h.into(),
                    reasoning: u.reasoning.into(),
                };
                db.record_side_chat(&id, &workspace, &[record])?;
                let prices = match (db.model_prices(), user_prices) {
                    (Ok(catalog), Ok(user)) => Some(PriceBook::new(&catalog, user.as_ref())),
                    _ => {
                        tracing::warn!("prediction usage was recorded without a price");
                        None
                    }
                };
                let cost = prices
                    .as_ref()
                    .and_then(|book| book.price(&u.model.provider, &u.model.id).0)
                    .and_then(Pricing::of)
                    .map(|price| dollars(price.request_pico(tokens)));
                Ok::<_, piarc_store::Error>(json!({
                    "model": u.model, "cost": cost, "input": u.input, "output": u.output,
                    "cacheRead": u.cache_read, "cacheWrite": u.cache_write,
                }))
            })
            .await?
            .map_err(Into::into)
    }
}
