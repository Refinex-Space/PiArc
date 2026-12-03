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

/// Commons advertises standard-size thumbnails on a separate media host. Only its public,
/// unmodified original photo URLs have this layout. Leave signed URLs and animations alone.
fn commons_thumbnail(original: &Url) -> Option<Url> {
    if original.scheme() != "https"
        || original.host_str() != Some("upload.wikimedia.org")
        || original.port().is_some()
        || original.query().is_some()
        || !original.username().is_empty()
        || original.password().is_some()
    {
        return None;
    }
    let file_path = original.path().strip_prefix("/wikipedia/commons/")?;
    let mut parts = file_path.split('/');
    let (first, second, filename) = (parts.next()?, parts.next()?, parts.next()?);
    let lower = filename.to_ascii_lowercase();
    if parts.next().is_some()
        || first.len() != 1
        || second.len() != 2
        || !second.starts_with(first)
        || !second.bytes().all(|c| c.is_ascii_hexdigit())
        || lower.contains("%2f")
        || lower.contains("%5c")
        || !matches!(lower.rsplit_once('.')?.1, "jpg" | "jpeg" | "png")
    {
        return None;
    }
    Url::parse(&format!(
        "https://thumb.wikimedia.org/wikipedia/commons/thumb/{file_path}/960px-{filename}"
    ))
    .ok()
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
            let original = parse_target(text)?;
            let thumbnail = if matches!(kind, MediaKind::Image) && range.is_none() {
                commons_thumbnail(&original)
            } else {
                None
            };
            let (mut current, mut fallback) = match thumbnail {
                Some(thumbnail) => (thumbnail, Some(original)),
                None => (original, None),
            };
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
                // Some small originals have no thumbnail at this size. Only retry a missing
                // rendition, never a rate limit, a refused address, or a transport error.
                if matches!(
                    response.status,
                    StatusCode::BAD_REQUEST | StatusCode::NOT_FOUND
                ) && let Some(original) = fallback.take()
                {
                    current = original;
                    continue;
                }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commons_original_photos_use_the_published_display_size() {
        let original = Url::parse(
            "https://upload.wikimedia.org/wikipedia/commons/6/6d/Gala_%28cropped%29.jpg",
        )
        .unwrap();
        let thumb = commons_thumbnail(&original).unwrap();
        assert_eq!(
            thumb.as_str(),
            "https://thumb.wikimedia.org/wikipedia/commons/thumb/6/6d/Gala_%28cropped%29.jpg/960px-Gala_%28cropped%29.jpg"
        );
        for source in [
            thumb.as_str(),
            "https://media.example.org/wikipedia/commons/c/ce/Photo.jpg",
            "https://upload.wikimedia.org/wikipedia/commons/c/ce/Photo.jpg?signature=123",
            "https://upload.wikimedia.org/wikipedia/commons/thumb/c/ce/Photo.jpg/320px-Photo.jpg",
            "https://upload.wikimedia.org/wikipedia/commons/c/ce/Animation.gif",
            "https://upload.wikimedia.org/wikipedia/commons/c/ce/sub%2FPhoto.jpg",
            "http://upload.wikimedia.org/wikipedia/commons/c/ce/Photo.jpg",
        ] {
            assert!(
                commons_thumbnail(&Url::parse(source).unwrap()).is_none(),
                "{source}"
            );
        }
    }
}
