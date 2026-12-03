//! Passive media from a model reply. Each HTTPS hop uses the public-address connection,
//! including when an upstream proxy is configured. No page headers or credentials are forwarded.
use super::*;

#[derive(Clone, Copy)]
pub enum MediaKind {
    Image,
    Audio,
    Video,
}
impl MediaKind {
    fn accepts(self, mime: &str) -> bool {
        match self {
            Self::Image => matches!(
                mime,
                "image/png"
                    | "image/jpeg"
                    | "image/webp"
                    | "image/gif"
                    | "image/avif"
                    | "image/bmp"
                    | "image/svg+xml"
            ),
            Self::Audio => matches!(
                mime,
                "audio/mpeg"
                    | "audio/wav"
                    | "audio/x-wav"
                    | "audio/wave"
                    | "audio/vnd.wave"
                    | "audio/ogg"
                    | "audio/opus"
                    | "audio/mp4"
                    | "audio/x-m4a"
                    | "audio/aac"
                    | "audio/flac"
                    | "audio/x-flac"
                    | "audio/webm"
            ),
            Self::Video => matches!(
                mime,
                "video/mp4" | "video/webm" | "video/ogg" | "video/quicktime" | "video/x-m4v"
            ),
        }
    }
}

pub struct MediaPart {
    pub mime: String,
    pub content_range: Option<String>,
    pub bytes: Vec<u8>,
}

impl Fetcher {
    /// Read one image or player byte range, following public HTTPS redirects. Servers that
    /// ignore Range can still serve a complete short clip within the same memory budget.
    pub async fn reply_media(
        &self,
        text: &str,
        kind: MediaKind,
        range: Option<(u64, u64)>,
        proxy: Option<&str>,
        cancel: &CancellationToken,
    ) -> Result<MediaPart, FetchError> {
        let run = async {
            let mut current = parse_target(text)?;
            let accept = match kind {
                MediaKind::Image => "image/*",
                MediaKind::Audio => "audio/*",
                MediaKind::Video => "video/*",
            };
            let mut headers = vec![("Accept".to_owned(), accept.to_owned())];
            if let Some((start, end)) = range {
                if end < start || end - start >= 1024 * 1024 {
                    return Err(FetchError::InvalidUrl("invalid media range".into()));
                }
                headers.push(("Range".into(), format!("bytes={start}-{end}")));
            }
            let outgoing = Outgoing {
                method: http::Method::GET,
                headers: &headers,
                body: &[],
                max_body_bytes: self.limits.max_body_bytes,
            };
            for _ in 0..=self.limits.max_redirects {
                if current.scheme() != "https" {
                    return Err(FetchError::InvalidUrl("media requires HTTPS".into()));
                }
                let response = self
                    .request(&current, Reach::Public, proxy, &outgoing)
                    .await?;
                if response.status.is_redirection()
                    && let Some(location) = response.location
                {
                    current = parse_target(
                        current
                            .join(&location)
                            .map_err(|_| FetchError::InvalidUrl("invalid media redirect".into()))?
                            .as_str(),
                    )?;
                    continue;
                }
                if !matches!(
                    response.status,
                    StatusCode::OK | StatusCode::PARTIAL_CONTENT
                ) || response.truncated
                    || response.body.is_empty()
                {
                    return Err(FetchError::Http(format!(
                        "incomplete media or HTTP {}",
                        response.status
                    )));
                }
                let mime = response
                    .content_type
                    .as_deref()
                    .unwrap_or_default()
                    .split(';')
                    .next()
                    .unwrap_or_default()
                    .trim()
                    .to_ascii_lowercase();
                if !kind.accepts(&mime) {
                    return Err(FetchError::UnsupportedContent(mime));
                }
                let content_range = if response.status == StatusCode::PARTIAL_CONTENT {
                    let header = response
                        .content_range
                        .filter(|v| valid_range(v, range, response.body.len()))
                        .ok_or_else(|| FetchError::Http("invalid media range response".into()))?;
                    Some(header)
                } else {
                    None
                };
                return Ok(MediaPart {
                    mime,
                    content_range,
                    bytes: response.body,
                });
            }
            Err(FetchError::TooManyRedirects(self.limits.max_redirects))
        };
        tokio::select! {
            () = cancel.cancelled() => Err(FetchError::Cancelled),
            result = tokio::time::timeout(self.limits.timeout, run) => result.unwrap_or(Err(FetchError::Timeout(self.limits.timeout))),
        }
    }
}
fn valid_range(value: &str, requested: Option<(u64, u64)>, size: usize) -> bool {
    let Some((bounds, total)) = value.strip_prefix("bytes ").and_then(|v| v.split_once('/')) else {
        return false;
    };
    let Some((a, b)) = bounds.split_once('-') else {
        return false;
    };
    let (Ok(start), Ok(end), Ok(total), Some((from, to))) = (
        a.parse::<u64>(),
        b.parse::<u64>(),
        total.parse::<u64>(),
        requested,
    ) else {
        return false;
    };
    start == from
        && end <= to
        && end < total
        && end.checked_sub(start).and_then(|n| n.checked_add(1)) == Some(size as u64)
}
