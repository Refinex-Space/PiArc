//! The connection under Core's own HTTPS requests (ADR-0097, ADR-0102): every hop's host
//! checked against the caller's list, `https:` only, no credentials in the URL; through the
//! user's proxy with `CONNECT` (the proxy address is the user's or the system's, so it is not
//! address-checked), otherwise directly to an address `ssrf::check` admitted (resolve, check,
//! connect to the checked IP: no second lookup); then TLS with the configured roots.
//! [`crate::download`] and [`crate::get`] run over it.

use std::io;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::TcpStream;
use url::{Host, Url};

use crate::download::DownloadError;
use crate::fetch::Resolve;
use crate::ssrf::{self, Allowlist};

/// How long connecting, a proxy handshake or a stalled read may take.
pub(crate) const STALL: Duration = Duration::from_secs(30);

/// Any byte stream a request can run over.
pub(crate) trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}

/// A boxed [`Io`] that is itself `AsyncRead + AsyncWrite`.
pub(crate) struct Stream(pub(crate) Box<dyn Io>);

impl AsyncRead for Stream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut *self.0).poll_read(cx, buf)
    }
}

impl AsyncWrite for Stream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut *self.0).poll_write(cx, buf)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut *self.0).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut *self.0).poll_shutdown(cx)
    }
}

/// A TLS configuration trusting the platform's store (`rustls-platform-verifier`), HTTP/1.1.
///
/// # Errors
///
/// The platform verifier cannot be set up.
/// A TLS configuration that trusts only the roots in `ca_pem` (PEM): development builds' and
/// tests' local servers, never a release build's network.
pub(crate) fn trusting_tls(ca_pem: &[u8]) -> Result<Arc<rustls::ClientConfig>, String> {
    use rustls::pki_types::CertificateDer;
    use rustls::pki_types::pem::PemObject as _;
    let mut roots = rustls::RootCertStore::empty();
    for cert in CertificateDer::pem_slice_iter(ca_pem) {
        let cert = cert.map_err(|e| e.to_string())?;
        roots.add(cert).map_err(|e| e.to_string())?;
    }
    if roots.is_empty() {
        return Err("no certificate".into());
    }
    let mut tls = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|e| e.to_string())?
    .with_root_certificates(roots)
    .with_no_client_auth();
    tls.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(tls))
}

pub(crate) fn platform_tls() -> Result<Arc<rustls::ClientConfig>, String> {
    use rustls_platform_verifier::BuilderVerifierExt as _;
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut tls = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .and_then(|b| b.with_platform_verifier())
        .map_err(|e| e.to_string())?
        .with_no_client_auth();
    tls.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(tls))
}

/// Opens connections for one client (its resolver, TLS roots, address allowlist and
/// `User-Agent`).
pub(crate) struct Connector {
    pub(crate) resolver: Arc<dyn Resolve>,
    pub(crate) tls: Arc<rustls::ClientConfig>,
    pub(crate) allow: Allowlist,
    pub(crate) user_agent: String,
}

impl Connector {
    /// A connection to `url`'s host: through the proxy, or directly to a checked address;
    /// then TLS.
    pub(crate) async fn open(
        &self,
        url: &Url,
        proxy: Option<&str>,
    ) -> Result<Stream, DownloadError> {
        let host = url.host_str().unwrap_or_default().to_owned();
        let port = url.port_or_known_default().unwrap_or(443);
        let tcp = match proxy {
            Some(proxy) => self.tunnel(proxy, &format!("{host}:{port}")).await?,
            None => {
                self.dial_checked(&self.checked_addresses(url).await?, None)
                    .await?
            }
        };
        self.target_tls(url, tcp).await
    }

    /// Verify the original destination name even when the TCP tunnel names a checked IP.
    pub(crate) async fn target_tls(&self, url: &Url, tcp: Stream) -> Result<Stream, DownloadError> {
        let host = url.host_str().unwrap_or_default();
        let name = match url.host() {
            Some(Host::Ipv4(ip)) => rustls::pki_types::ServerName::IpAddress(IpAddr::V4(ip).into()),
            Some(Host::Ipv6(ip)) => rustls::pki_types::ServerName::IpAddress(IpAddr::V6(ip).into()),
            _ => rustls::pki_types::ServerName::try_from(host.to_owned())
                .map_err(|_| DownloadError::Refused("host name"))?,
        };
        let tls = tokio::time::timeout(
            STALL,
            tokio_rustls::TlsConnector::from(self.tls.clone()).connect(name, tcp),
        )
        .await
        .map_err(|_| DownloadError::Network("TLS handshake timed out".into()))?
        .map_err(|e| DownloadError::Tls(e.to_string()))?;
        Ok(Stream(Box::new(tls)))
    }

    pub(crate) async fn checked_addresses(
        &self,
        url: &Url,
    ) -> Result<Vec<SocketAddr>, DownloadError> {
        let host = url.host_str().unwrap_or_default();
        let port = url.port_or_known_default().unwrap_or(443);
        let addresses = match url.host() {
            Some(Host::Ipv4(ip)) => vec![IpAddr::V4(ip)],
            Some(Host::Ipv6(ip)) => vec![IpAddr::V6(ip)],
            _ => tokio::time::timeout(STALL, self.resolver.resolve(host, port))
                .await
                .map_err(|_| DownloadError::Network("name resolution timed out".into()))?
                .map_err(|_| DownloadError::Network("name resolution failed".into()))?,
        };
        if addresses.is_empty() {
            return Err(DownloadError::Network("no destination address".into()));
        }
        let checked =
            ssrf::check(host, &addresses, &self.allow).map_err(|_| DownloadError::Blocked)?;
        Ok(checked
            .into_iter()
            .map(|ip| SocketAddr::new(ip, port))
            .collect())
    }

    pub(crate) async fn dial_checked(
        &self,
        addresses: &[SocketAddr],
        proxy: Option<&str>,
    ) -> Result<Stream, DownloadError> {
        let mut last = DownloadError::Network("no destination address".into());
        for &addr in addresses {
            if let Some(proxy) = proxy {
                match self.tunnel(proxy, &addr.to_string()).await {
                    Ok(stream) => return Ok(stream),
                    Err(error @ DownloadError::Proxy(502..=504)) => last = error,
                    Err(error) => return Err(error),
                }
            } else {
                match tokio::time::timeout(STALL, TcpStream::connect(addr)).await {
                    Ok(Ok(stream)) => return Ok(Stream(Box::new(stream))),
                    Ok(Err(error)) => last = DownloadError::Network(error.to_string()),
                    Err(_) => last = DownloadError::Network("connecting timed out".into()),
                }
            }
        }
        Err(last)
    }

    /// `CONNECT host:port` through the proxy (an address the user or system chose, so not
    /// address-checked); an `https:` proxy is reached over TLS first.
    pub(crate) async fn tunnel(
        &self,
        proxy: &str,
        authority: &str,
    ) -> Result<Stream, DownloadError> {
        open_tunnel(&self.tls, &self.user_agent, proxy, authority).await
    }
}

/// Upstream connections after Core admitted the destination address.
pub struct ProxyTunnels {
    tls: Arc<rustls::ClientConfig>,
}

impl ProxyTunnels {
    /// Use the platform trust store for HTTPS upstreams.
    pub fn new() -> Result<Self, String> {
        Ok(Self {
            tls: platform_tls()?,
        })
    }

    /// Opens a tunnel to a checked IP. Neither the destination hostname nor the user's
    /// cookies travel in the CONNECT headers.
    pub async fn connect(
        &self,
        proxy: &str,
        addr: SocketAddr,
    ) -> Result<impl AsyncRead + AsyncWrite + Send + Unpin + 'static, DownloadError> {
        self.connect_as(proxy, addr, "PiArc-Browser").await
    }

    /// Opens a tunnel on behalf of a trusted Core component; the user agent is a constant.
    pub async fn connect_as(
        &self,
        proxy: &str,
        addr: SocketAddr,
        user_agent: &'static str,
    ) -> Result<impl AsyncRead + AsyncWrite + Send + Unpin + 'static, DownloadError> {
        if proxy.starts_with("socks4://") || proxy.starts_with("socks5://") {
            return socks_tunnel(proxy, addr).await;
        }
        open_tunnel(&self.tls, user_agent, proxy, &addr.to_string()).await
    }
}

/// SOCKS routes returned by Chromium. Send the already verified IP (never a remote DNS
/// name). The system resolver supplies endpoints only, with no interactive authentication.
async fn socks_tunnel(proxy: &str, addr: SocketAddr) -> Result<Stream, DownloadError> {
    let proxy = Url::parse(proxy).map_err(|_| DownloadError::Refused("proxy"))?;
    let host = proxy
        .host_str()
        .ok_or(DownloadError::Refused("proxy"))?
        .trim_matches(['[', ']']);
    let port = proxy.port().unwrap_or(1080);
    let mut socket = TcpStream::connect((host, port))
        .await
        .map_err(|e| DownloadError::ProxyUnreachable(e.to_string()))?;
    let io = |error: io::Error| DownloadError::Network(format!("SOCKS handshake: {error}"));
    let ip = addr.ip().to_canonical();
    if proxy.scheme() == "socks4" {
        let IpAddr::V4(ip) = ip else {
            return Err(DownloadError::Refused("SOCKS4 requires IPv4"));
        };
        let mut request = vec![4, 1];
        request.extend(addr.port().to_be_bytes());
        request.extend(ip.octets());
        request.push(0);
        socket.write_all(&request).await.map_err(io)?;
        let mut reply = [0; 8];
        socket.read_exact(&mut reply).await.map_err(io)?;
        if reply[..2] != [0, 90] {
            return Err(DownloadError::Refused(
                "SOCKS4 proxy refused the connection",
            ));
        }
    } else {
        socket.write_all(&[5, 1, 0]).await.map_err(io)?;
        let mut method = [0; 2];
        socket.read_exact(&mut method).await.map_err(io)?;
        if method != [5, 0] {
            return Err(DownloadError::Refused(
                "SOCKS5 requires unsupported authentication",
            ));
        }
        let mut request = vec![5, 1, 0];
        match ip {
            IpAddr::V4(ip) => {
                request.push(1);
                request.extend(ip.octets());
            }
            IpAddr::V6(ip) => {
                request.push(4);
                request.extend(ip.octets());
            }
        }
        request.extend(addr.port().to_be_bytes());
        socket.write_all(&request).await.map_err(io)?;
        let mut reply = [0; 4];
        socket.read_exact(&mut reply).await.map_err(io)?;
        if reply[..3] != [5, 0, 0] {
            return Err(DownloadError::Refused(
                "SOCKS5 proxy refused the connection",
            ));
        }
        let length = match reply[3] {
            1 => 4,
            4 => 16,
            3 => usize::from(socket.read_u8().await.map_err(io)?),
            _ => return Err(DownloadError::Network("invalid SOCKS5 address".into())),
        };
        socket
            .read_exact(&mut vec![0; length + 2])
            .await
            .map_err(io)?;
    }
    Ok(Stream(Box::new(socket)))
}

async fn open_tunnel(
    tls: &Arc<rustls::ClientConfig>,
    user_agent: &str,
    proxy: &str,
    authority: &str,
) -> Result<Stream, DownloadError> {
    let proxy = Url::parse(proxy).map_err(|_| DownloadError::Refused("proxy"))?;
    let proxy_host = proxy
        .host_str()
        .ok_or(DownloadError::Refused("proxy"))?
        .trim_matches(['[', ']'])
        .to_owned();
    let proxy_port = proxy
        .port_or_known_default()
        .ok_or(DownloadError::Refused("proxy"))?;
    let tcp = tokio::time::timeout(STALL, TcpStream::connect((proxy_host.as_str(), proxy_port)))
        .await
        .map_err(|_| DownloadError::ProxyUnreachable("timed out".into()))?
        .map_err(|e| DownloadError::ProxyUnreachable(e.to_string()))?;
    let mut stream = if proxy.scheme() == "https" {
        let name = rustls::pki_types::ServerName::try_from(proxy_host.clone())
            .map_err(|_| DownloadError::Refused("proxy"))?;
        let tls = tokio_rustls::TlsConnector::from(tls.clone())
            .connect(name, tcp)
            .await
            .map_err(|e| DownloadError::Tls(e.to_string()))?;
        Stream(Box::new(tls))
    } else if proxy.scheme() == "http" {
        Stream(Box::new(tcp))
    } else {
        return Err(DownloadError::Refused("proxy scheme"));
    };
    let request = format!(
        "CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\nUser-Agent: {}\r\n\r\n",
        user_agent
    );
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(|e| DownloadError::Network(e.to_string()))?;
    let mut head = Vec::new();
    let mut byte = [0_u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() > 8192 {
            return Err(DownloadError::Proxy(0));
        }
        let read = tokio::time::timeout(STALL, stream.read(&mut byte))
            .await
            .map_err(|_| DownloadError::Network("proxy timed out".into()))?
            .map_err(|e| DownloadError::Network(e.to_string()))?;
        if read == 0 {
            return Err(DownloadError::Proxy(0));
        }
        head.push(byte[0]);
    }
    let status = String::from_utf8_lossy(&head)
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    if status == 200 {
        Ok(stream)
    } else {
        Err(DownloadError::Proxy(status))
    }
}

/// `text` as a download target: `https:` to an allowed host, no credentials.
pub(crate) fn target(
    text: &str,
    allows_host: &(dyn Fn(&str) -> bool + Send + Sync),
) -> Result<Url, DownloadError> {
    let url = Url::parse(text).map_err(|_| DownloadError::Refused("URL"))?;
    if url.scheme() != "https" {
        return Err(DownloadError::Refused("not https"));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(DownloadError::Refused("credentials"));
    }
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    if host.is_empty() || !allows_host(&host) {
        return Err(DownloadError::Refused("host"));
    }
    Ok(url)
}

pub(crate) fn host_header(url: &Url) -> String {
    let host = url.host_str().unwrap_or_default();
    match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    }
}
