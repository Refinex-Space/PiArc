//! One WebFetch request: resolve, check every address ([`crate::ssrf`]), connect to a checked
//! address (never resolving again, so DNS rebinding cannot swap it), HTTP/1.1 with TLS for
//! `https:`, same-site redirects followed with the same checks, a cross-site redirect returned.
//!
//! [`Fetcher::call`] sends one request of another kind (`http` hooks, search services) through
//! the same connection code: to an address the user configured it skips the address check
//! ([`Reach::Configured`]), and it never follows a redirect.
pub mod media;

use std::future::Future;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use http::header::{
    ACCEPT_ENCODING, CONNECTION, CONTENT_ENCODING, CONTENT_TYPE, HOST, LOCATION, USER_AGENT,
};
use http::{Request, StatusCode};
use http_body_util::{BodyExt, Full};
use hyper::body::Bytes;
use hyper_util::rt::TokioIo;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio_util::sync::CancellationToken;
use url::{Host, Url};

use crate::connect::{Connector, Stream, host_header, platform_tls};
use crate::convert::{Content, convert};
use crate::download::DownloadError;
use crate::ssrf::{self, Allowlist};
use crate::{FetchError, FetchLimits};

/// Resolves a host name to addresses. The system resolver in production; tests map names to
/// chosen addresses to exercise rebinding and internal-name cases.
pub trait Resolve: Send + Sync {
    fn resolve<'a>(
        &'a self,
        host: &'a str,
        port: u16,
    ) -> Pin<Box<dyn Future<Output = io::Result<Vec<IpAddr>>> + Send + 'a>>;
}

/// `getaddrinfo` through tokio's blocking pool.
pub struct SystemResolver;

impl Resolve for SystemResolver {
    fn resolve<'a>(
        &'a self,
        host: &'a str,
        port: u16,
    ) -> Pin<Box<dyn Future<Output = io::Result<Vec<IpAddr>>> + Send + 'a>> {
        Box::pin(async move {
            let mut addresses: Vec<IpAddr> = tokio::net::lookup_host((host, port))
                .await?
                .map(|a| a.ip())
                .collect();
            addresses.dedup();
            Ok(addresses)
        })
    }
}

/// A successful fetch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fetched {
    /// The URL whose response this is (after same-site redirects).
    pub url: String,
    pub status: u16,
    pub content_type: Option<String>,
    /// Body bytes read (at most `max_body_bytes`).
    pub bytes: u64,
    /// The body was longer than `max_body_bytes` and was cut.
    pub body_truncated: bool,
    pub content: Content,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Content(Fetched),
    /// A redirect to another site: not followed. The model may fetch `to` itself, which is a
    /// new tool call with its own permission decision.
    Redirect {
        from: String,
        to: String,
        status: u16,
    },
}

/// Which addresses a request may reach.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reach {
    /// Public addresses only (or the allowlist): an address the model chose.
    Public,
    /// Any address: one the user configured (an `http` hook, a search service's endpoint).
    Configured,
    /// An explicitly configured local service, including every resolved address.
    Loopback,
}

/// A request method of [`Fetcher::call`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    Get,
    Post,
    Delete,
}

/// One request of [`Fetcher::call`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Call {
    pub method: Method,
    pub url: String,
    /// Headers besides `Host`, `User-Agent`, `Accept-Encoding` and `Connection`.
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    /// Body bytes kept from the response.
    pub max_body_bytes: usize,
}

/// The response to a [`Call`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reply {
    pub status: u16,
    pub content_type: Option<String>,
    pub body: Vec<u8>,
    /// The body was longer than the call's limit and was cut.
    pub truncated: bool,
}

/// What [`Fetcher::send`] writes.
struct Outgoing<'a> {
    method: http::Method,
    headers: &'a [(String, String)],
    body: &'a [u8],
    max_body_bytes: usize,
}

/// The headers of a WebFetch page request.
const PAGE_HEADERS: &[(&str, &str)] = &[(
    "Accept",
    "text/markdown, text/html;q=0.9, text/plain;q=0.8, */*;q=0.5",
)];

/// Fetches with fixed limits, allowlist, resolver and TLS configuration.
pub struct Fetcher {
    loopback_only: bool,
    limits: FetchLimits,
    connector: Connector,
}

struct Response {
    status: StatusCode,
    location: Option<String>,
    content_range: Option<String>,
    content_type: Option<String>,
    body: Vec<u8>,
    truncated: bool,
}

/// `text` as a fetch target: `http:` or `https:` with a host and no credentials.
pub fn parse_target(text: &str) -> Result<Url, FetchError> {
    let url =
        Url::parse(text.trim()).map_err(|e| FetchError::InvalidUrl(format!("{text}: {e}")))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(FetchError::InvalidUrl(format!(
            "{text}: only http and https URLs can be fetched"
        )));
    }
    if url.host_str().is_none_or(str::is_empty) {
        return Err(FetchError::InvalidUrl(format!(
            "{text}: the URL has no host"
        )));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(FetchError::InvalidUrl(format!(
            "{text}: URLs with credentials cannot be fetched"
        )));
    }
    Ok(url)
}

/// The host a permission rule for `text` is matched against (`WebFetch(domain:…)`): the
/// parsed URL's host, lowercase, IPv6 in brackets; `None` when `text` is not a fetch target.
/// The same parser decides where [`Fetcher::fetch`] connects, so the two cannot disagree.
pub fn rule_host(text: &str) -> Option<String> {
    parse_target(text)
        .ok()?
        .host_str()
        .map(str::to_ascii_lowercase)
}

/// Same site: same host and port, and no downgrade from `https:` to `http:`.
fn same_site(from: &Url, to: &Url) -> bool {
    let upgrade = from.scheme() == "http" && to.scheme() == "https";
    from.host_str() == to.host_str()
        && (from.scheme() == to.scheme()
            && from.port_or_known_default() == to.port_or_known_default()
            || upgrade && from.port().is_none() && to.port().is_none())
}

impl Fetcher {
    /// A fetcher verifying certificates with the platform's trust store.
    pub fn new(limits: FetchLimits, allow: Allowlist) -> Result<Self, FetchError> {
        Ok(Self::with_parts(
            limits,
            allow,
            Arc::new(SystemResolver),
            platform_tls().map_err(FetchError::Tls)?,
        ))
    }

    /// A loopback test server with an isolated certificate authority.
    pub fn fixture(ca: &[u8]) -> Result<Self, FetchError> {
        let allow = Allowlist::new(&["localhost".into(), "127.0.0.1".into(), "::1".into()])
            .map_err(FetchError::InvalidUrl)?;
        let mut fetcher = Self::with_parts(
            FetchLimits::default(),
            allow,
            Arc::new(SystemResolver),
            crate::connect::trusting_tls(ca).map_err(FetchError::Tls)?,
        );
        fetcher.loopback_only = true;
        Ok(fetcher)
    }

    pub fn with_parts(
        limits: FetchLimits,
        allow: Allowlist,
        resolver: Arc<dyn Resolve>,
        tls: Arc<rustls::ClientConfig>,
    ) -> Self {
        Self {
            loopback_only: false,
            limits,
            connector: Connector {
                allow,
                resolver,
                tls,
                user_agent: format!("PiArc-WebFetch/{}", env!("CARGO_PKG_VERSION")),
            },
        }
    }

    pub fn limits(&self) -> &FetchLimits {
        &self.limits
    }

    /// Fetches `url` within the total timeout; `cancel` stops it at any point.
    pub async fn fetch(
        &self,
        url: &str,
        cancel: &CancellationToken,
    ) -> Result<Outcome, FetchError> {
        self.fetch_with_proxy(url, None, cancel).await
    }

    /// Fetches a page through the selected HTTP(S) proxy. Every hop connects to an address
    /// approved locally, even through a tunnel. Origin TLS still verifies the URL's host.
    pub async fn fetch_with_proxy(
        &self,
        url: &str,
        proxy: Option<&str>,
        cancel: &CancellationToken,
    ) -> Result<Outcome, FetchError> {
        let timeout = self.limits.timeout;
        tokio::select! {
            () = cancel.cancelled() => Err(FetchError::Cancelled),
            result = tokio::time::timeout(timeout, self.run(url, proxy)) => {
                result.unwrap_or(Err(FetchError::Timeout(timeout)))
            }
        }
    }

    /// Sends `call` within the fetch timeout to an address `reach` admits; `cancel` stops it.
    /// The response comes back whatever its status; a redirect is not followed.
    pub async fn call(
        &self,
        call: &Call,
        reach: Reach,
        cancel: &CancellationToken,
    ) -> Result<Reply, FetchError> {
        self.call_with_proxy(call, reach, None, cancel).await
    }

    /// One non-redirecting API call, optionally through the application's configured proxy.
    pub async fn call_with_proxy(
        &self,
        call: &Call,
        reach: Reach,
        proxy: Option<&str>,
        cancel: &CancellationToken,
    ) -> Result<Reply, FetchError> {
        self.call_with_proxy_deadline(call, reach, proxy, cancel, self.limits.timeout)
            .await
    }

    /// Single-hop call with a caller-owned deadline, for synchronous generation APIs.
    pub async fn call_with_proxy_deadline(
        &self,
        call: &Call,
        reach: Reach,
        proxy: Option<&str>,
        cancel: &CancellationToken,
        timeout: std::time::Duration,
    ) -> Result<Reply, FetchError> {
        let run = async {
            let url = parse_target(&call.url)?;
            let headers: Vec<(String, String)> = call.headers.clone();
            let outgoing = Outgoing {
                method: match call.method {
                    Method::Get => http::Method::GET,
                    Method::Post => http::Method::POST,
                    Method::Delete => http::Method::DELETE,
                },
                headers: &headers,
                body: &call.body,
                max_body_bytes: call.max_body_bytes,
            };
            let response = self.request(&url, reach, proxy, &outgoing).await?;
            Ok(Reply {
                status: response.status.as_u16(),
                content_type: response.content_type,
                body: response.body,
                truncated: response.truncated,
            })
        };
        tokio::select! {
            () = cancel.cancelled() => Err(FetchError::Cancelled),
            result = tokio::time::timeout(timeout, run) => {
                result.unwrap_or(Err(FetchError::Timeout(timeout)))
            }
        }
    }

    async fn run(&self, text: &str, proxy: Option<&str>) -> Result<Outcome, FetchError> {
        let mut current = parse_target(text)?;
        let headers: Vec<(String, String)> = PAGE_HEADERS
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        let page = Outgoing {
            method: http::Method::GET,
            headers: &headers,
            body: &[],
            max_body_bytes: self.limits.max_body_bytes,
        };
        for _ in 0..=self.limits.max_redirects {
            let response = self.request(&current, Reach::Public, proxy, &page).await?;
            if response.status.is_redirection()
                && let Some(location) = &response.location
            {
                let next = current
                    .join(location)
                    .map_err(|e| {
                        FetchError::Http(format!("invalid redirect location {location:?}: {e}"))
                    })
                    .and_then(|u| parse_target(u.as_str()))?;
                if same_site(&current, &next) {
                    current = next;
                    continue;
                }
                return Ok(Outcome::Redirect {
                    from: current.into(),
                    to: next.into(),
                    status: response.status.as_u16(),
                });
            }
            let content = convert(
                response.content_type.as_deref(),
                &response.body,
                self.limits.max_content_chars,
            )?;
            return Ok(Outcome::Content(Fetched {
                url: current.into(),
                status: response.status.as_u16(),
                content_type: response.content_type,
                bytes: response.body.len() as u64,
                body_truncated: response.truncated,
                content,
            }));
        }
        Err(FetchError::TooManyRedirects(self.limits.max_redirects))
    }

    /// The addresses of `url`'s host, checked when `reach` is public.
    async fn addresses(&self, url: &Url, reach: Reach) -> Result<(Vec<IpAddr>, u16), FetchError> {
        let host = url.host_str().unwrap_or_default().to_owned();
        let port = url.port_or_known_default().unwrap_or(443);
        let resolved = match url.host() {
            Some(Host::Ipv4(ip)) => vec![IpAddr::V4(ip)],
            Some(Host::Ipv6(ip)) => vec![IpAddr::V6(ip)],
            Some(Host::Domain(name)) => {
                self.connector
                    .resolver
                    .resolve(name, port)
                    .await
                    .map_err(|e| FetchError::Resolve {
                        host: host.clone(),
                        reason: e.to_string(),
                    })?
            }
            None => {
                return Err(FetchError::InvalidUrl(format!(
                    "{url}: the URL has no host"
                )));
            }
        };
        if resolved.is_empty() {
            return Err(FetchError::Resolve {
                host,
                reason: "no addresses".into(),
            });
        }
        if reach == Reach::Loopback {
            if !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
                || !resolved.iter().all(|ip| ip.to_canonical().is_loopback())
            {
                return Err(FetchError::InvalidUrl(
                    "local media endpoint requires loopback addresses".into(),
                ));
            }
            return Ok((resolved, port));
        }
        if reach == Reach::Configured {
            return Ok((resolved, port));
        }
        let checked = ssrf::check(&host, &resolved, &self.connector.allow)
            .map_err(|(ip, why)| FetchError::Blocked { host, ip, why })?;
        Ok((checked, port))
    }

    async fn connect(
        &self,
        url: &Url,
        reach: Reach,
        proxy: Option<&str>,
    ) -> Result<Stream, FetchError> {
        if self.loopback_only
            && !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
        {
            return Err(FetchError::InvalidUrl(
                "isolated media accepts only loopback destinations".into(),
            ));
        }
        let (addresses, port) = self.addresses(url, reach).await?;
        if self.loopback_only && !addresses.iter().all(|ip| ip.to_canonical().is_loopback()) {
            return Err(FetchError::InvalidUrl(
                "isolated fixture resolved outside loopback".into(),
            ));
        }
        let proxy = proxy.filter(|_| !addresses.iter().all(|ip| ip.to_canonical().is_loopback()));
        let mut last = None;
        for ip in addresses {
            let address = SocketAddr::new(ip, port);
            if let Some(proxy) = proxy {
                match self.connector.tunnel(proxy, &address.to_string()).await {
                    Ok(stream) => return Ok(stream),
                    // Try the next admitted IP only for a gateway failure reaching the target.
                    Err(error @ DownloadError::Proxy(502..=504)) => {
                        last = Some(FetchError::Proxy(error.to_string()));
                    }
                    Err(error) => return Err(FetchError::Proxy(error.to_string())),
                }
            } else {
                match TcpStream::connect(address).await {
                    Ok(stream) => return Ok(Stream(Box::new(stream))),
                    Err(error) => {
                        last = Some(FetchError::Connect {
                            host: host_header(url),
                            reason: error.to_string(),
                        })
                    }
                }
            }
        }
        Err(last.unwrap_or_else(|| FetchError::Resolve {
            host: host_header(url),
            reason: "no addresses".into(),
        }))
    }

    async fn request(
        &self,
        url: &Url,
        reach: Reach,
        proxy: Option<&str>,
        out: &Outgoing<'_>,
    ) -> Result<Response, FetchError> {
        let tcp = self.connect(url, reach, proxy).await?;
        if url.scheme() == "https" {
            let name = match url.host() {
                Some(Host::Ipv4(ip)) => {
                    rustls::pki_types::ServerName::IpAddress(IpAddr::V4(ip).into())
                }
                Some(Host::Ipv6(ip)) => {
                    rustls::pki_types::ServerName::IpAddress(IpAddr::V6(ip).into())
                }
                _ => rustls::pki_types::ServerName::try_from(
                    url.host_str().unwrap_or_default().to_owned(),
                )
                .map_err(|e| FetchError::InvalidUrl(e.to_string()))?,
            };
            let tls = tokio_rustls::TlsConnector::from(self.connector.tls.clone())
                .connect(name, tcp)
                .await
                .map_err(|e| FetchError::Tls(format!("{}: {e}", host_header(url))))?;
            self.exchange(url, tls, out).await
        } else {
            self.exchange(url, tcp, out).await
        }
    }

    async fn exchange<S>(
        &self,
        url: &Url,
        stream: S,
        out: &Outgoing<'_>,
    ) -> Result<Response, FetchError>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let http = |e: hyper::Error| FetchError::Http(format!("{}: {e}", host_header(url)));
        let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .map_err(http)?;
        let driver = tokio::spawn(conn);
        let path = match url.query() {
            Some(q) => format!("{}?{q}", url.path()),
            None => url.path().to_owned(),
        };
        let mut builder = Request::builder()
            .method(out.method.clone())
            .uri(path)
            .header(HOST, host_header(url))
            .header(USER_AGENT, &self.connector.user_agent)
            .header(ACCEPT_ENCODING, "identity")
            .header(CONNECTION, "close");
        for (name, value) in out.headers {
            builder = builder.header(name.as_str(), value.as_str());
        }
        let request = builder
            .body(Full::new(Bytes::copy_from_slice(out.body)))
            .map_err(|e| FetchError::InvalidUrl(e.to_string()))?;
        let result = async {
            let response = sender.send_request(request).await.map_err(http)?;
            let header = |name| {
                response
                    .headers()
                    .get(name)
                    .and_then(|v: &http::HeaderValue| v.to_str().ok())
                    .map(str::to_owned)
            };
            if let Some(encoding) =
                header(CONTENT_ENCODING).filter(|e| !e.eq_ignore_ascii_case("identity"))
            {
                return Err(FetchError::UnsupportedEncoding(encoding));
            }
            let status = response.status();
            let location = header(LOCATION);
            let content_range = header(http::header::CONTENT_RANGE);
            let content_type = header(CONTENT_TYPE);
            let mut body = response.into_body();
            let mut bytes = Vec::new();
            let mut truncated = false;
            if !status.is_redirection() {
                while let Some(frame) = body.frame().await {
                    let frame = frame.map_err(http)?;
                    let Ok(data) = frame.into_data() else {
                        continue;
                    };
                    let room = out.max_body_bytes - bytes.len();
                    if data.len() > room {
                        bytes.extend_from_slice(&data[..room]);
                        truncated = true;
                        break;
                    }
                    bytes.extend_from_slice(&data);
                }
            }
            Ok(Response {
                status,
                location,
                content_range,
                content_type,
                body: bytes,
                truncated,
            })
        }
        .await;
        driver.abort();
        result
    }
}

impl Default for FetchLimits {
    fn default() -> Self {
        Self {
            max_body_bytes: 10 * 1024 * 1024,
            max_content_chars: 100_000,
            timeout: Duration::from_secs(60),
            max_redirects: 10,
        }
    }
}
