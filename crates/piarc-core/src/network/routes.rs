//! A process's model endpoint probe is not an arbitrary URL's system route. Commands and
//! locked downloads use the native target resolver, after their own destination checks.

use std::collections::HashMap;
use std::io;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::Duration;

use piarc_ports::BoxFuture;
use piarc_sandbox::proxy::{Network, ProxyStream, UpstreamFailure};
use piarc_web::ProxyTunnels;
use piarc_web::download::{DownloadError, DownloadRoute, Downloader, LockedArtifact};
use tokio::net::TcpStream;
use tokio_util::sync::CancellationToken;

use super::{Proxy, ProxySetting, check_url};
use crate::browser::RouteResolver;
use crate::managed::ManagedSettings;

/// Transient command listeners are protected in every browser partition before accepting
/// their first connection. Two generations can briefly retain the same OS port at shutdown.
#[derive(Debug, Default)]
pub(crate) struct CommandPorts(Mutex<HashMap<u16, usize>>);
impl CommandPorts {
    pub(crate) fn add(&self, port: u16) {
        *self
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .entry(port)
            .or_default() += 1;
    }
    pub(crate) fn remove(&self, port: u16) {
        let mut ports = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(count) = ports.get_mut(&port) {
            *count -= 1;
            if *count == 0 {
                ports.remove(&port);
            }
        }
    }
    pub(crate) fn contains(&self, port: u16) -> bool {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .contains_key(&port)
    }
}

/// The trusted desktop callback returns the ordered system routes for the actual target.
#[derive(Clone)]
pub struct TargetRoutes {
    pub(crate) data: PathBuf,
    pub(crate) managed: ManagedSettings,
    pub(crate) proxy: Arc<Proxy>,
    pub(crate) locked_choice: Option<Choice>,
}

#[derive(Clone)]
pub(crate) enum Choice {
    Direct,
    Unavailable(&'static str),
    Manual(String),
    System(RouteResolver),
}

impl TargetRoutes {
    /// Installs the native callback once. No AHP or renderer method can replace it.
    pub fn install_system_resolver(&self, resolver: RouteResolver) -> bool {
        self.proxy.targets.set(resolver).is_ok()
    }

    pub(crate) async fn choice(&self) -> Choice {
        let data = self.data.clone();
        let managed = self.managed.snapshot();
        let setting = tokio::task::spawn_blocking(move || {
            let mut user =
                crate::client_settings::read(&data).map_err(|_| "unreadable proxy settings")?;
            if let Some(admin) = managed.managed.value.get("proxy") {
                piarc_config::merge::merge_into(&mut user["proxy"], admin);
            }
            super::check_setting("/proxy", user.get("proxy"))
                .map_err(|_| "invalid proxy settings")?;
            Ok(ProxySetting::of(&user))
        })
        .await;
        match setting {
            Err(_) => Choice::Unavailable("unreadable proxy settings"),
            Ok(Err(reason)) => Choice::Unavailable(reason),
            Ok(Ok(ProxySetting::Manual(url))) if url.is_empty() => {
                Choice::Unavailable("invalid manual proxy")
            }
            Ok(Ok(ProxySetting::Manual(url))) => Choice::Manual(url),
            Ok(Ok(ProxySetting::Auto)) => match self.proxy.targets.get() {
                Some(resolver) => Choice::System(resolver.clone()),
                // Headless Core has no OS route service. The provider probe is not an arbitrary target's PAC answer.
                None if self.proxy.system().is_some() => {
                    Choice::Unavailable("system route unavailable for this target")
                }
                None => Choice::Direct,
            },
        }
    }

    /// Downloads one trusted lock entry to the caller's private staging file (H10). The
    /// transfer keeps its user/managed selection, resolving system routes for each hop.
    ///
    /// # Errors
    /// Returns the destination, route, TLS, I/O, integrity or cancellation failure.
    pub async fn download_toolchain(
        &self,
        downloader: &Downloader,
        artifact: &LockedArtifact<'_>,
        dest: &Path,
        cancel: &CancellationToken,
        progress: &(dyn Fn(u64) + Send + Sync),
    ) -> Result<(), DownloadError> {
        let choice = match &self.locked_choice {
            Some(approved) => approved.clone(),
            None => self.choice().await,
        };
        downloader
            .download_locked(artifact, dest, &choice, cancel, progress)
            .await
    }

    pub(crate) async fn browser_routes(&self, url: String) -> io::Result<Vec<String>> {
        self.choice().await.all(url).await
    }
}

impl DownloadRoute for Choice {
    fn proxy_for<'a>(
        &'a self,
        url: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, DownloadError>> {
        Box::pin(self.first(url))
    }
}

impl Choice {
    async fn all(&self, url: String) -> io::Result<Vec<String>> {
        match self {
            Self::Direct => Ok(vec!["DIRECT".into()]),
            Self::Unavailable(reason) => Err(io::Error::other(*reason)),
            Self::Manual(proxy) => Ok(vec![proxy.clone()]),
            Self::System(resolve) => resolve(url)
                .await
                .map_err(|_| io::Error::other("system proxy resolution failed")),
        }
    }

    /// Commands/downloads support the first HTTP(S) route or explicit DIRECT. Never walk a
    /// PAC fallback list after a refusal, an unsupported route or a certificate failure.
    pub(crate) async fn first(&self, url: &str) -> Result<Option<String>, DownloadError> {
        match self {
            Self::Direct => Ok(None),
            Self::Unavailable(reason) => Err(DownloadError::Refused(reason)),
            Self::Manual(proxy) => Ok(Some(proxy.clone())),
            Self::System(_) => {
                let routes = self
                    .all(url.to_owned())
                    .await
                    .map_err(|_| DownloadError::Refused("system proxy resolution failed"))?;
                match routes.first().map(String::as_str) {
                    Some("DIRECT") => Ok(None),
                    Some(route) => check_url(route)
                        .map(Some)
                        .map_err(|_| DownloadError::Refused("unsupported system proxy route")),
                    None => Err(DownloadError::Refused("no system proxy route")),
                }
            }
        }
    }
}

/// The sandbox's long-lived listener reads the choice per request; an ordinary command
/// keeps the choice under which its private adapter was created.
pub(crate) enum RouteSource {
    Live(TargetRoutes),
    Command(Choice),
}

pub(crate) struct CommandNetwork {
    direct: Arc<dyn Network>,
    source: RouteSource,
    tunnels: OnceLock<Result<ProxyTunnels, String>>,
}

impl CommandNetwork {
    pub(crate) fn new(direct: Arc<dyn Network>, source: RouteSource) -> Self {
        Self {
            direct,
            source,
            tunnels: OnceLock::new(),
        }
    }

    async fn routed(
        &self,
        url: &str,
        addrs: &[SocketAddr],
        timeout: Duration,
    ) -> io::Result<Box<dyn ProxyStream>> {
        let choice = match &self.source {
            RouteSource::Live(routes) => routes.choice().await,
            RouteSource::Command(choice) => choice.clone(),
        };
        let Some(proxy) = choice.first(url).await.map_err(upstream_error)? else {
            return self.direct.open(url, addrs, timeout).await;
        };
        let tunnels = self
            .tunnels
            .get_or_init(ProxyTunnels::new)
            .as_ref()
            .map_err(|_| io::Error::other("cannot initialize proxy certificate verification"))?;
        let mut last = io::Error::other("no checked destination");
        for &addr in addrs {
            match tunnels.connect_as(&proxy, addr, "PiArc-Command").await {
                Ok(stream) => return Ok(Box::new(stream)),
                Err(error @ DownloadError::Proxy(502..=504)) => last = upstream_error(error),
                Err(error) => return Err(upstream_error(error)),
            }
        }
        Err(last)
    }
}

impl Network for CommandNetwork {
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
            tokio::time::timeout(timeout, self.routed(url, addrs, timeout))
                .await
                .map_err(|_| {
                    io::Error::new(
                        io::ErrorKind::TimedOut,
                        "command proxy connection timed out",
                    )
                })?
        })
    }
}

fn upstream_error(error: DownloadError) -> io::Error {
    io::Error::other(match error {
        DownloadError::Proxy(407) => UpstreamFailure::Authentication,
        DownloadError::Proxy(status) => UpstreamFailure::Status(status),
        DownloadError::Tls(_) => UpstreamFailure::Tls,
        DownloadError::Refused(reason) => UpstreamFailure::Route(reason),
        _ => UpstreamFailure::Unreachable,
    })
}
