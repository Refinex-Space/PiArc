//! The partition guard resolves and admits the destination before calling this transport.
//! Electron's system session evaluates PAC and bypass rules for the actual URL. An explicit
//! DIRECT entry is the only external direct route once the desktop resolver is installed.
use std::io;
use std::net::SocketAddr;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use piarc_ports::BoxFuture;
use piarc_sandbox::proxy::{Network, ProxyStream};
use piarc_web::ProxyTunnels;
use tokio::net::TcpStream;

/// Ordered upstream URLs or DIRECT, supplied only by the native main process.
pub type RouteResolver =
    Arc<dyn Fn(String) -> BoxFuture<'static, io::Result<Vec<String>>> + Send + Sync>;

pub(super) struct BrowserNetwork {
    direct: Arc<dyn Network>,
    resolver: OnceLock<RouteResolver>,
    tunnels: OnceLock<Result<ProxyTunnels, String>>,
}

impl BrowserNetwork {
    pub(super) fn new(direct: Arc<dyn Network>) -> Self {
        Self {
            direct,
            resolver: OnceLock::new(),
            tunnels: OnceLock::new(),
        }
    }

    pub(super) fn install(&self, resolver: RouteResolver) -> bool {
        self.resolver.set(resolver).is_ok()
    }
}

impl Network for BrowserNetwork {
    fn resolve<'a>(
        &'a self,
        host: &'a str,
        port: u16,
    ) -> BoxFuture<'a, io::Result<Vec<SocketAddr>>> {
        self.direct.resolve(host, port)
    }
    fn connect(&self, addr: SocketAddr) -> BoxFuture<'_, io::Result<TcpStream>> {
        self.direct.connect(addr)
    }
    fn open<'a>(
        &'a self,
        url: &'a str,
        addrs: &'a [SocketAddr],
        timeout: Duration,
    ) -> BoxFuture<'a, io::Result<Box<dyn ProxyStream>>> {
        Box::pin(async move {
            let Some(resolve) = self.resolver.get() else {
                return self.direct.open(url, addrs, timeout).await;
            };
            if addrs.iter().all(|a| a.ip().to_canonical().is_loopback()) {
                return self.direct.open(url, addrs, timeout).await;
            }
            let routes = tokio::time::timeout(timeout, resolve(url.to_owned()))
                .await
                .map_err(|_| {
                    io::Error::new(
                        io::ErrorKind::TimedOut,
                        "resolving the system proxy timed out",
                    )
                })??;
            let mut last = io::Error::other("no supported proxy route");
            let mut gateway_refused = false;
            for route in routes {
                if route == "UNSUPPORTED" {
                    continue;
                }
                if route == "DIRECT" {
                    if gateway_refused {
                        return Err(last);
                    }
                    match self.direct.open(url, addrs, timeout).await {
                        Ok(stream) => return Ok(stream),
                        Err(error) => last = error,
                    }
                    continue;
                }
                let connector = self
                    .tunnels
                    .get_or_init(ProxyTunnels::new)
                    .as_ref()
                    .map_err(|reason| io::Error::other(reason.clone()))?;
                for &addr in addrs {
                    match tokio::time::timeout(timeout, connector.connect(&route, addr)).await {
                        Ok(Ok(stream)) => return Ok(Box::new(stream) as Box<dyn ProxyStream>),
                        Ok(Err(error @ piarc_web::download::DownloadError::Proxy(502..=504))) => {
                            gateway_refused = true;
                            last = io::Error::other(error)
                        }
                        Ok(Err(
                            error @ (piarc_web::download::DownloadError::Proxy(_)
                            | piarc_web::download::DownloadError::Tls(_)
                            | piarc_web::download::DownloadError::Refused(_)),
                        )) => return Err(io::Error::other(error)),
                        Ok(Err(error)) => {
                            last = io::Error::other(error);
                            break;
                        }
                        Err(_) => {
                            last =
                                io::Error::new(io::ErrorKind::TimedOut, "upstream proxy timed out");
                            break;
                        }
                    }
                }
            }
            Err(last)
        })
    }
}
