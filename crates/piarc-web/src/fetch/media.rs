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

/// One checked result download. The file is a fresh private staging handle.
pub struct MediaDownload<'a> {
    pub url: &'a str,
    /// Only for an adapter-constructed API content endpoint. Cleared on every redirect.
    pub first_hop_key: Option<&'a str>,
    pub kind: MediaKind,
    pub max_bytes: u64,
    pub proxy: Option<&'a str>,
    pub cancel: &'a CancellationToken,
}
/// Verified transfer length, response type and SHA-256 of exactly the bytes written.
pub struct DownloadedMedia {
    pub size: u64,
    pub mime: String,
    pub digest: [u8; 32],
}
impl Fetcher {
    /// Stream one complete generated original, checking every HTTPS hop even behind a proxy.
    pub async fn download_media(
        &self,
        job: MediaDownload<'_>,
        file: &mut tokio::fs::File,
        mut progress: impl FnMut(u64, Option<u64>),
    ) -> Result<DownloadedMedia, FetchError> {
        let run = async {
            let mut url = parse_target(job.url)?;
            let mut bearer = job.first_hop_key;
            for _ in 0..=self.limits.max_redirects {
                let reach = match (url.scheme(), bearer.is_some()) {
                    ("https", true) => Reach::Configured,
                    ("https", false) => Reach::Public,
                    ("http", true) => Reach::Loopback,
                    _ => return Err(FetchError::InvalidUrl("result requires HTTPS".into())),
                };
                let tcp = self.connect(&url, reach, job.proxy).await?;
                let mut sender = if reach == Reach::Loopback {
                    media_sender(tcp).await?
                } else {
                    let tls = self.connector.target_tls(&url, tcp).await.map_err(|_| {
                        FetchError::Tls("result server certificate or handshake failed".into())
                    })?;
                    media_sender(tls).await?
                };
                let req = Request::builder()
                    .method("GET")
                    .uri(&url[url::Position::BeforePath..url::Position::AfterQuery])
                    .header(HOST, host_header(&url))
                    .header(ACCEPT_ENCODING, "identity")
                    .header(CONNECTION, "close");
                let req = if let Some(key) = bearer.take() {
                    req.header(http::header::AUTHORIZATION, format!("Bearer {key}"))
                } else {
                    req
                };
                let req = req
                    .body(Full::new(Bytes::new()))
                    .map_err(|_| FetchError::InvalidUrl("invalid media URL".into()))?;
                let response = sender
                    .send_request(req)
                    .await
                    .map_err(|_| FetchError::Http("result request failed".into()))?;
                if response.status().is_redirection() {
                    let next = response
                        .headers()
                        .get(LOCATION)
                        .and_then(|h| h.to_str().ok())
                        .and_then(|s| url.join(s).ok())
                        .ok_or_else(|| FetchError::InvalidUrl("invalid media redirect".into()))?;
                    url = parse_target(next.as_str())?;
                    continue;
                }
                return write_download(response, &job, file, &mut progress).await;
            }
            Err(FetchError::TooManyRedirects(self.limits.max_redirects))
        };
        let limit = Duration::from_secs(300);
        tokio::select! {()=job.cancel.cancelled()=>Err(FetchError::Cancelled),r=tokio::time::timeout(limit,run)=>r.unwrap_or(Err(FetchError::Timeout(limit)))}
    }
}

async fn media_sender<S>(
    stream: S,
) -> Result<hyper::client::conn::http1::SendRequest<Full<Bytes>>, FetchError>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let (sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .map_err(|_| FetchError::Http("result server handshake failed".into()))?;
    tokio::spawn(connection);
    Ok(sender)
}

async fn write_download(
    response: http::Response<hyper::body::Incoming>,
    job: &MediaDownload<'_>,
    file: &mut tokio::fs::File,
    progress: &mut impl FnMut(u64, Option<u64>),
) -> Result<DownloadedMedia, FetchError> {
    use sha2::{Digest, Sha256};
    use tokio::io::AsyncWriteExt;
    let (mime, total) = download_headers(&response, job)?;
    let mut size = 0u64;
    let mut hash = Sha256::new();
    let mut body = response.into_body();
    let mut last = std::time::Instant::now();
    progress(0, total);
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|_| FetchError::Http("incomplete result".into()))?;
        if let Ok(data) = frame.into_data() {
            size += data.len() as u64;
            if size > job.max_bytes || total.is_some_and(|n| size > n) {
                return Err(FetchError::Http("result exceeds limit".into()));
            }
            file.write_all(&data)
                .await
                .map_err(|_| FetchError::Http("cannot write result".into()))?;
            hash.update(&data);
            if last.elapsed() >= Duration::from_millis(400) {
                progress(size, total);
                last = std::time::Instant::now();
            }
        }
    }
    if size == 0 || total.is_some_and(|n| n != size) {
        return Err(FetchError::Http("incomplete result".into()));
    }
    Ok(DownloadedMedia {
        size,
        mime,
        digest: hash.finalize().into(),
    })
}

fn download_headers(
    response: &http::Response<hyper::body::Incoming>,
    job: &MediaDownload<'_>,
) -> Result<(String, Option<u64>), FetchError> {
    if response.status() != StatusCode::OK {
        return Err(FetchError::Http(format!(
            "result HTTP {}",
            response.status().as_u16()
        )));
    }
    let header = |name| {
        response
            .headers()
            .get(name)
            .and_then(|h: &http::HeaderValue| h.to_str().ok())
    };
    if header(CONTENT_ENCODING).is_some_and(|s| !s.eq_ignore_ascii_case("identity")) {
        return Err(FetchError::UnsupportedEncoding(
            "media content encoding".into(),
        ));
    }
    let mime = header(CONTENT_TYPE)
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !job.kind.accepts(&mime)
        || !matches!(
            mime.as_str(),
            "image/jpeg"
                | "image/png"
                | "image/webp"
                | "video/mp4"
                | "audio/mpeg"
                | "audio/wav"
                | "audio/x-wav"
        )
    {
        return Err(FetchError::UnsupportedContent(
            "unexpected result MIME".into(),
        ));
    }
    let total = header(http::header::CONTENT_LENGTH)
        .map(str::parse::<u64>)
        .transpose()
        .map_err(|_| FetchError::Http("invalid result length".into()))?;
    if total.is_some_and(|n| n == 0 || n > job.max_bytes) {
        return Err(FetchError::Http("result exceeds limit".into()));
    }
    Ok((mime, total))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every hop of an isolated result download goes through connect, including redirects.
    #[tokio::test]
    async fn fixture_destinations_are_rejected_before_dns_or_tcp() {
        struct NoDns;
        impl Resolve for NoDns {
            fn resolve<'a>(
                &'a self,
                _: &'a str,
                _: u16,
            ) -> Pin<Box<dyn Future<Output = std::io::Result<Vec<std::net::IpAddr>>> + Send + 'a>>
            {
                panic!("an isolated transfer attempted external resolution")
            }
        }
        let mut fetcher =
            Fetcher::fixture(include_bytes!("../../tests/fixtures/tls/ca.test.crt")).unwrap();
        fetcher.connector.resolver = Arc::new(NoDns);
        let url = Url::parse("https://external-fixture.invalid/example").unwrap();
        assert!(matches!(
            fetcher.connect(&url, Reach::Public, None).await,
            Err(FetchError::InvalidUrl(_))
        ));
    }

    #[tokio::test]
    async fn loopback_media_rejects_a_mixed_dns_answer_before_connecting() {
        struct Mixed;
        impl Resolve for Mixed {
            fn resolve<'a>(
                &'a self,
                _: &'a str,
                _: u16,
            ) -> Pin<Box<dyn Future<Output = std::io::Result<Vec<std::net::IpAddr>>> + Send + 'a>>
            {
                Box::pin(async {
                    Ok(vec![
                        "127.0.0.1".parse().unwrap(),
                        "192.0.2.1".parse().unwrap(),
                    ])
                })
            }
        }
        let mut fetcher =
            Fetcher::fixture(include_bytes!("../../tests/fixtures/tls/ca.test.crt")).unwrap();
        fetcher.connector.resolver = Arc::new(Mixed);
        let url = Url::parse("http://localhost:8000/v1/audio/speech").unwrap();
        assert!(matches!(
            fetcher.addresses(&url, Reach::Loopback).await,
            Err(FetchError::InvalidUrl(_))
        ));
    }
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
