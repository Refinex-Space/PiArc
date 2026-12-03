//! Transcript-only passive media. Returned bytes are never part of an agent/tool result.
use base64::Engine as _;
use piarc_web::{Fetcher, MediaKind};
use serde_json::{Value, json};
use std::sync::OnceLock;

use super::Hub;
use crate::error::{Error, Result};

impl Hub {
    pub(crate) async fn reply_media(
        &self,
        id: String,
        url: String,
        kind: String,
        range: Option<String>,
    ) -> Result<Value> {
        if self.live(&id).is_none() {
            self.indexed_location(&id).await?;
        }
        let invalid = || Error::InvalidArgument {
            field: "media",
            reason: "invalid media request".into(),
        };
        let kind = match kind.as_str() {
            "image" => MediaKind::Image,
            "audio" => MediaKind::Audio,
            "video" => MediaKind::Video,
            _ => return Err(invalid()),
        };
        if url.len() > 8192 {
            return Err(invalid());
        }
        let range = range
            .as_deref()
            .map(|s| {
                let (a, b) = s.split_once('-').ok_or_else(invalid)?;
                Ok::<_, Error>((
                    a.parse().map_err(|_| invalid())?,
                    b.parse().map_err(|_| invalid())?,
                ))
            })
            .transpose()?;
        static FETCHER: OnceLock<Result<Fetcher>> = OnceLock::new();
        let fetcher = FETCHER
            .get_or_init(|| {
                Fetcher::new(Default::default(), Default::default())
                    .map_err(|e| Error::feature(&e.to_error_object()))
            })
            .as_ref()
            .map_err(Clone::clone)?;
        let proxy = self.ctx.proxy.effective(self.ctx.storage.dirs().data());
        let part = fetcher
            .reply_media(&url, kind, range, proxy.as_deref(), &self.ctx.cancel)
            .await
            .map_err(|e| Error::feature(&e.to_error_object()))?;
        Ok(
            json!({ "mime": part.mime, "range": part.content_range, "data": base64::engine::general_purpose::STANDARD.encode(part.bytes) }),
        )
    }
}
