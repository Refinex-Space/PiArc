//! Resource metadata and the vault are coordinated by one writer. The stored pointer is
//! switched only after the encrypted value exists. Old or interrupted generations are
//! reclaimable only when SQLite proves no resource references them.
mod access;
pub(crate) use access::ResourceAccess;

use std::net::IpAddr;
use std::path::PathBuf;
use std::time::Duration;

use base64::Engine;
use piarc_store::environment_resources::{
    Resource, ResourceFields, ResourceScope, SecretGeneration,
};
use piarc_store::environments::{EnvironmentCatalog, EnvironmentOwner};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use zeroize::Zeroizing;

use super::environments::denied;
use super::{Ctx, new_session_id};
use crate::error::{Error, Result};
use crate::storage::now_ms;

#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Target {
    pub(crate) workspace: PathBuf,
    pub(crate) fingerprint: String,
    pub(crate) owner: EnvironmentOwner,
    pub(crate) environment: String,
    pub(crate) environment_revision: i64,
}
impl Target {
    pub(crate) fn scope(&self) -> Result<ResourceScope<'_>> {
        Ok(ResourceScope {
            path: self
                .workspace
                .to_str()
                .ok_or_else(|| denied("unknownWorkspace"))?,
            identity: &self.fingerprint,
            owner: &self.owner,
            environment: &self.environment,
            revision: self.environment_revision,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ResourceConfig {
    // Older Core versions reject unknown fields. They must never dial a new resource as MySQL.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stored_engine: Option<String>,
    pub(super) host: String,
    pub(super) port: u16,
    pub(super) database: String,
    pub(super) user: String,
    pub(super) development_plaintext: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) ca: Option<String>,
    #[serde(default)]
    pub(super) addresses: Vec<IpAddr>,
    #[serde(default)]
    pub(super) tables: Vec<String>,
    #[serde(default)]
    pub(super) allow_writes: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) objects: Vec<String>,
}

/// Only a canonical X.509 trust anchor can enter metadata; a private key or mixed PEM input is rejected.
fn certificate(text: &str) -> Result<String> {
    if text.len() > 65536 {
        return Err(denied("invalidCertificate"));
    }
    let encoded = text
        .trim()
        .strip_prefix("-----BEGIN CERTIFICATE-----")
        .and_then(|s| s.strip_suffix("-----END CERTIFICATE-----"))
        .ok_or_else(|| denied("invalidCertificate"))?
        .split_whitespace()
        .collect::<String>();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&encoded)
        .map_err(|_| denied("invalidCertificate"))?;
    rustls::RootCertStore::empty()
        .add(rustls::pki_types::CertificateDer::from(bytes))
        .map_err(|_| denied("invalidCertificate"))?;
    Ok(format!(
        "-----BEGIN CERTIFICATE-----\n{encoded}\n-----END CERTIFICATE-----"
    ))
}

fn uuid(v: &str) -> bool {
    v.len() == 36
        && v.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

fn key(g: &SecretGeneration) -> Result<String> {
    if [&g.workspace, &g.environment, &g.resource, &g.id]
        .iter()
        .all(|v| uuid(v))
    {
        Ok(format!(
            "environment/{}/{}/{}/{}",
            g.workspace, g.environment, g.resource, g.id
        ))
    } else {
        Err(denied("invalidCredentialReference"))
    }
}

fn safe_text(s: &str, max: usize) -> bool {
    !s.is_empty()
        && s.trim() == s
        && s.chars().count() <= max
        && !s
            .chars()
            .any(|c| c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
}
fn connection_receipt(kind: &str, reply: Value) -> std::result::Result<Value, &'static str> {
    match kind {
        "http" if reply["reachable"] == true => Ok(json!({"reachable":true})),
        "mysql" | "oracle" | "redis" | "elasticsearch" | "nacos"
            if reply["authenticated"] == true =>
        {
            Ok(authentication_receipt(&reply))
        }
        _ => Err("OperationFailed"),
    }
}

pub(super) fn authentication_receipt(reply: &Value) -> Value {
    let mut result = json!({"authenticated":true});
    if let Some(version) = reply["version"].as_str().filter(|v| {
        !v.is_empty()
            && v.len() <= 96
            && v.bytes()
                .all(|c| c.is_ascii_alphanumeric() || b".-_+ ".contains(&c))
    }) {
        result["version"] = json!(version);
    }
    result
}

fn default_kind() -> String {
    "mysql".into()
}

fn safe_path(path: &str) -> bool {
    path.starts_with('/')
        && path.len() <= 256
        && (path == "/"
            || path[1..].split('/').all(|s| {
                !s.is_empty()
                    && s != "."
                    && s != ".."
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
            }))
}

pub(super) fn valid_object(kind: &str, value: &str) -> bool {
    if value.len() > 260 {
        return false;
    }
    let name = |s: &str| {
        !s.is_empty()
            && s.len() <= 128
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-.".contains(&b))
    };
    match kind {
        "redis" => {
            !value.is_empty()
                && value.len() <= 256
                && value
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_:.".contains(&b))
        }
        "elasticsearch" => {
            name(value)
                && value.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
                && !value.bytes().any(|b| b.is_ascii_uppercase())
        }
        "nacos" => value
            .split_once('/')
            .is_some_and(|(group, id)| name(group) && name(id)),
        "http" => value.split_once(' ').is_some_and(|(verb, path)| {
            matches!(verb, "GET" | "PUT" | "POST" | "DELETE") && safe_path(path)
        }),
        _ => false,
    }
}

fn validate_resource(kind: &str, fields: &ResourceFields, config: &ResourceConfig) -> Result<()> {
    if !safe_text(&fields.name, 96)
        || !safe_text(&fields.alias, 64)
        || !fields
            .alias
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        || fields.description.chars().count() > 2048
    {
        return Err(denied("invalidConfiguration"));
    }
    if kind == "custom" {
        return if config.host.is_empty()
            && config.database.is_empty()
            && config.user.is_empty()
            && config.port == 0
            && config.tables.is_empty()
            && config.objects.is_empty()
            && config.ca.is_none()
            && !config.allow_writes
            && !config.development_plaintext
        {
            Ok(())
        } else {
            Err(denied("invalidConfiguration"))
        };
    }
    let valid_database = match kind {
        "mysql" | "oracle" => safe_text(&config.database, 64),
        "redis" => config.database.parse::<u16>().is_ok(),
        "elasticsearch" => config.database.is_empty(),
        "http" => safe_path(&config.database),
        "nacos" => config.database.is_empty() || safe_text(&config.database, 128),
        _ => false,
    };
    if !valid_database
        || !valid_host(&config.host)
        || config.port == 0
        || !(safe_text(&config.user, 128)
            || (config.user.is_empty() && matches!(kind, "http" | "elasticsearch")))
        || config.objects.len() > 128
        || !config.objects.iter().all(|s| valid_object(kind, s))
        || (!matches!(kind, "oracle" | "mysql") && !config.tables.is_empty())
    {
        return Err(denied("invalidConfiguration"));
    }
    Ok(())
}

impl ResourceConfig {
    pub(super) fn stored(resource: &Resource) -> Result<Self> {
        let config: Self =
            serde_json::from_str(&resource.config).map_err(|_| denied("invalidConfiguration"))?;
        if config.stored_engine.as_deref().unwrap_or("mysql") != resource.kind {
            return Err(denied("invalidConfiguration"));
        }
        Ok(config)
    }
    fn retain_target(&mut self, kind: &str, previous: Option<&Resource>) -> Result<bool> {
        // Settings cannot nominate pinned IPs. Retain only the ones previously confirmed for this connection.
        self.addresses.clear();
        self.ca = self.ca.as_deref().map(certificate).transpose()?;
        let mut same_target = false;
        if let Some(r) = previous {
            if r.kind != kind {
                return Err(denied("resourceKindChanged"));
            }
            let mut old: ResourceConfig = ResourceConfig::stored(r)?;
            let pinned = std::mem::take(&mut old.addresses);
            if old.host == self.host
                && old.port == self.port
                && old.database == self.database
                && old.ca == self.ca
                && old.user == self.user
                && old.development_plaintext == self.development_plaintext
            {
                same_target = true;
                self.addresses = pinned;
            }
        }
        Ok(same_target)
    }
}
fn valid_host(s: &str) -> bool {
    s.parse::<IpAddr>().is_ok()
        || (s.len() <= 253
            && s.split('.').all(|p| {
                !p.is_empty()
                    && p.len() <= 63
                    && !p.starts_with('-')
                    && !p.ends_with('-')
                    && p.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            }))
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum EditResource {
    Create {
        #[serde(default = "default_kind")]
        kind: String,
        fields: ResourceFields,
        config: ResourceConfig,
    },
    Update {
        #[serde(default = "default_kind")]
        kind: String,
        id: String,
        revision: i64,
        fields: ResourceFields,
        config: ResourceConfig,
    },
    History {
        id: String,
        revision: i64,
    },
    LocalResult {
        id: String,
        revision: i64,
        operation: String,
    },
    ProductionWindow {
        id: String,
        revision: i64,
        open: bool,
    },
    Delete {
        id: String,
        revision: i64,
    },
}
struct ResourceEditData {
    kind: String,
    id: String,
    revision: Option<i64>,
    fields: ResourceFields,
    config: ResourceConfig,
}

fn metadata(r: &Resource) -> Result<Value> {
    let config: ResourceConfig = ResourceConfig::stored(r)?;
    Ok(
        json!({"id":r.id,"revision":r.revision,"kind":r.kind,"fields":r.fields,"config":config,"hasSecret":r.secret_id.is_some(),"lastCheck":r.last_check,"checkedAt":r.checked_at}),
    )
}
fn classify_address(a: IpAddr) -> bool {
    match a {
        IpAddr::V4(ip) => {
            !ip.is_unspecified()
                && !ip.is_multicast()
                && !ip.is_link_local()
                && !ip.is_broadcast()
                && ip.octets()[0] != 0
                && ip.octets()[0] < 224
        }
        IpAddr::V6(ip) => ip.to_ipv4_mapped().map_or_else(
            || !ip.is_unspecified() && !ip.is_multicast() && !ip.is_unicast_link_local(),
            |v| classify_address(IpAddr::V4(v)),
        ),
    }
}

fn normalize_tables(config: &mut ResourceConfig) -> Result<()> {
    config.tables.sort_unstable();
    config.tables.dedup();
    if config.tables.len() > 128
        || !config.tables.iter().all(|t| {
            !t.is_empty()
                && t.len() <= 64
                && t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        })
    {
        return Err(denied("invalidTableScope"));
    }
    Ok(())
}

impl Ctx {
    pub(super) async fn resource_rows(&self, target: &Target) -> Result<Vec<Resource>> {
        let (_, stamp) = self.environment_target(target.workspace.clone()).await?;
        if stamp != target.fingerprint {
            return Err(denied("workspaceIdentityChanged"));
        }
        let target = target.clone();
        self.storage
            .run(move |s| {
                s.resources(&target.scope()?)?
                    .ok_or_else(|| denied("configChanged"))
            })
            .await?
    }

    pub(crate) async fn resource_list(&self, target: Target) -> Result<Value> {
        let access = self.environment_writer.lock().await;
        let rows = self.resource_rows(&target).await?;
        Ok(Value::Array(
            rows.iter()
                .map(|r| {
                    let mut row = metadata(r)?;
                    row["localResult"] = json!(access.latest(&target, r).map(|e| &e.operation));
                    let window = access.active(&target, &r.id, r.revision);
                    row["productionWindowOpen"] = json!(window.is_some());
                    let latest = access.latest(&target, r);
                    let next = window.into_iter().chain(latest.map(|e| e.expires)).min();
                    row["expiresInMs"] = json!(next.map(|t| {
                        t.saturating_duration_since(std::time::Instant::now())
                            .as_millis()
                    }));
                    Ok(row)
                })
                .collect::<Result<_>>()?,
        ))
    }

    pub(super) async fn resource(
        &self,
        target: &Target,
        id: &str,
        revision: i64,
    ) -> Result<Resource> {
        self.resource_rows(target)
            .await?
            .into_iter()
            .find(|r| r.id == id && r.revision == revision)
            .ok_or_else(|| denied("configChanged"))
    }

    async fn read_local_result(
        &self,
        access: &ResourceAccess,
        target: &Target,
        id: &str,
        revision: i64,
        operation: &str,
    ) -> Result<Value> {
        let row = self.resource(target, id, revision).await?;
        if !self.trust.state(&target.workspace).await.is_trusted() {
            return Err(denied("UntrustedWorkspace"));
        }
        let result = access
            .latest(target, &row)
            .filter(|e| e.operation == operation)
            .ok_or_else(|| denied("ResultExpired"))?;
        Ok(json!({"content":result.content.as_str(),"operation":result.operation}))
    }

    async fn production_window(
        &self,
        windows: &mut ResourceAccess,
        target: Target,
        id: String,
        revision: i64,
        open: bool,
    ) -> Result<Value> {
        let row = self.resource(&target, &id, revision).await?;
        windows
            .windows
            .retain(|_, (_, _, until)| *until > std::time::Instant::now());
        if open {
            let t = target.clone();
            let env = self
                .storage
                .run(move |s| visible_environment(s, &t))
                .await??;
            let cfg: ResourceConfig =
                serde_json::from_str(&row.config).map_err(|_| denied("invalidConfiguration"))?;
            if env.fields.kind != "production"
                || !env.fields.enabled
                || !cfg.allow_writes
                || !matches!(
                    row.last_check.as_deref(),
                    Some("authenticated" | "reachable")
                )
                || !row.fields.enabled
                || !row.fields.agent_access
                || !self.trust.state(&target.workspace).await.is_trusted()
            {
                return Err(denied("ScopeDenied"));
            }
            windows.windows.insert(
                id,
                (
                    target,
                    revision,
                    std::time::Instant::now() + Duration::from_secs(300),
                ),
            );
        } else {
            windows.windows.remove(&id);
        }
        Ok(Value::Null)
    }

    pub(crate) async fn edit_resource(&self, target: Target, edit: EditResource) -> Result<Value> {
        let mut windows = self.environment_writer.lock().await;
        let rows = self.resource_rows(&target).await?;
        let (kind, id, revision, fields, config) = match edit {
            EditResource::Create {
                kind,
                fields,
                config,
            } => (kind, new_session_id()?, None, fields, config),
            EditResource::Update {
                kind,
                id,
                revision,
                fields,
                config,
            } => (kind, id, Some(revision), fields, config),
            EditResource::History { id, revision } => {
                self.resource(&target, &id, revision).await?;
                return Ok(json!(
                    self.storage
                        .run(move |s| s.environment_history(
                            &target.owner.id,
                            &target.environment,
                            &id
                        ))
                        .await??
                ));
            }
            EditResource::LocalResult {
                id,
                revision,
                operation,
            } => {
                return self
                    .read_local_result(&windows, &target, &id, revision, &operation)
                    .await;
            }
            EditResource::ProductionWindow { id, revision, open } => {
                return self
                    .production_window(&mut windows, target, id, revision, open)
                    .await;
            }
            EditResource::Delete { id, revision } => {
                let changed = self
                    .storage
                    .run(move |s| {
                        Ok::<_, Error>(s.remove_resource(&target.scope()?, &id, revision)?)
                    })
                    .await??;
                if !changed {
                    return Err(denied("configChanged"));
                }
                self.reclaim_environment_secrets().await?;
                return Ok(Value::Null);
            }
        };
        let previous = rows.into_iter().find(|r| r.id == id);
        self.save_resource_config(
            target,
            ResourceEditData {
                kind,
                id,
                revision,
                fields,
                config,
            },
            previous,
        )
        .await
    }

    async fn save_resource_config(
        &self,
        target: Target,
        edit: ResourceEditData,
        previous: Option<Resource>,
    ) -> Result<Value> {
        let ResourceEditData {
            kind,
            id,
            revision,
            fields,
            mut config,
        } = edit;
        config.stored_engine = (kind != "mysql").then(|| kind.clone());
        validate_resource(&kind, &fields, &config)?;
        normalize_tables(&mut config)?;
        let same_target = config.retain_target(&kind, previous.as_ref())?;
        let now = now_ms();
        let row = Resource {
            id,
            environment: target.environment.clone(),
            kind,
            fields,
            config: serde_json::to_string(&config).map_err(|_| denied("invalidConfiguration"))?,
            revision: 0,
            created_at: now,
            updated_at: now,
            secret_id: None,
            last_check: None,
            checked_at: None,
        };
        let changed = self
            .storage
            .run(move |s| {
                let scope = target.scope()?;
                if config.development_plaintext && !development(s, &target)? {
                    return Err(denied("insecureTransport"));
                }
                Ok(s.save_resource(&scope, &row, revision, same_target)?)
            })
            .await??;
        if !changed {
            return Err(denied("duplicateOrStaleResource"));
        }
        self.reclaim_environment_secrets().await?;
        Ok(Value::Null)
    }

    pub(super) async fn reclaim_environment_secrets(&self) -> Result<()> {
        loop {
            let garbage = self
                .storage
                .run(|s| s.unused_environment_secrets())
                .await??;
            if garbage.is_empty() {
                return Ok(());
            }
            for generation in garbage {
                self.secrets
                    .store_value(&key(&generation)?, None)
                    .await
                    .map_err(|e| Error::feature(&e))?;
                self.storage
                    .run(move |s| s.finish_environment_secret_cleanup(&generation.id))
                    .await??;
            }
        }
    }

    pub(crate) async fn replace_resource_secret(
        &self,
        target: Target,
        id: String,
        revision: i64,
        password: Option<Zeroizing<String>>,
    ) -> Result<Value> {
        let _writer = self.environment_writer.lock().await;
        if self.resource(&target, &id, revision).await?.kind == "custom" {
            return Err(denied("UnsupportedOperation"));
        }
        self.reclaim_environment_secrets().await?;
        let generation = if let Some(password) = password {
            if password.is_empty() || password.len() > 16384 {
                return Err(denied("invalidCredential"));
            }
            let g = SecretGeneration {
                workspace: target.owner.id.clone(),
                environment: target.environment.clone(),
                resource: id.clone(),
                id: new_session_id()?,
            };
            let name = key(&g)?;
            let stage = g.clone();
            self.storage
                .run(move |s| s.stage_environment_secret(&stage))
                .await??;
            let value = serde_json::Map::from_iter([(
                "password".into(),
                Value::String(password.to_string()),
            )]);
            self.secrets
                .store_value(&name, Some(value))
                .await
                .map_err(|e| Error::feature(&e))?;
            Some(g.id)
        } else {
            None
        };
        let changed = self
            .storage
            .run(move |s| {
                Ok::<_, Error>(s.attach_environment_secret(
                    &target.scope()?,
                    &id,
                    revision,
                    generation.as_deref(),
                    now_ms(),
                )?)
            })
            .await??;
        self.reclaim_environment_secrets().await?;
        if !changed {
            return Err(denied("configChanged"));
        }
        Ok(Value::Null)
    }

    /// Resolve the resource configured in Core. The returned addresses are approval facts.
    pub(crate) async fn resolve_resource(
        &self,
        target: &Target,
        id: &str,
        revision: i64,
    ) -> Result<Vec<IpAddr>> {
        let r = self.resource(target, id, revision).await?;
        if r.kind == "custom" {
            return Err(denied("UnsupportedOperation"));
        }
        let cfg: ResourceConfig = ResourceConfig::stored(&r)?;
        let answers = tokio::time::timeout(
            Duration::from_secs(5),
            tokio::net::lookup_host((cfg.host.as_str(), cfg.port)),
        )
        .await
        .map_err(|_| denied("ConnectionTimeout"))?
        .map_err(|_| denied("NetworkUnreachable"))?;
        let mut ips: Vec<_> = answers.take(33).map(|a| a.ip()).collect();
        if ips.is_empty() || ips.len() > 32 || !ips.iter().copied().all(classify_address) {
            return Err(denied("ScopeDenied"));
        }
        ips.sort_unstable();
        ips.dedup();
        let own = crate::ports::own_ports(Vec::new())
            .await
            .ok_or_else(|| denied("ScopeDenied"))?;
        if own.contains(&cfg.port) {
            return Err(denied("ScopeDenied"));
        }
        Ok(ips)
    }

    pub(crate) async fn check_resource(
        &self,
        target: Target,
        id: String,
        revision: i64,
        approved: Vec<IpAddr>,
    ) -> Result<Value> {
        let _writer = self.environment_writer.lock().await;
        let current = self.resolve_resource(&target, &id, revision).await?;
        if approved != current {
            return Err(denied("configChanged"));
        }
        let r = self.resource(&target, &id, revision).await?;
        let ep = self
            .storage
            .run({
                let target = target.clone();
                move |s| visible_environment(s, &target)
            })
            .await??;
        let cfg: ResourceConfig = ResourceConfig::stored(&r)?;
        if !r.fields.enabled
            || !ep.fields.enabled
            || (cfg.development_plaintext
                && !matches!(ep.fields.kind.as_str(), "development" | "local" | "test"))
        {
            return Err(denied("ScopeDenied"));
        }
        if self.trust.state(&target.workspace).await != piarc_config::TrustState::Trusted {
            return Err(denied("UntrustedWorkspace"));
        }
        let began = std::time::Instant::now();
        let result = self
            .drive_resource(
                &target,
                &r,
                &cfg,
                current[0],
                &json!({"kind":"check"}),
                false,
            )
            .await?;
        let result = result.and_then(|reply| connection_receipt(&r.kind, reply));
        let new_config = if result.is_ok() && cfg.addresses != current {
            let mut pinned = cfg;
            pinned.addresses = current;
            Some(serde_json::to_string(&pinned).map_err(|_| denied("invalidConfiguration"))?)
        } else {
            None
        };
        let status = result.as_ref().map_or_else(
            |code| *code,
            |_| {
                if r.kind == "http" {
                    "reachable"
                } else {
                    "authenticated"
                }
            },
        );
        let saved = self
            .storage
            .run(move |s| {
                Ok::<_, Error>(s.record_resource_check(
                    &target.scope()?,
                    &id,
                    revision,
                    status,
                    new_config.as_deref(),
                    now_ms(),
                )?)
            })
            .await??;
        if !saved {
            return Err(denied("configChanged"));
        }
        Ok(json!({"status":status,"durationMs":began.elapsed().as_millis(),"data":result.ok()}))
    }

    pub(super) async fn drive_resource(
        &self,
        target: &Target,
        r: &Resource,
        cfg: &ResourceConfig,
        ip: IpAddr,
        operation: &Value,
        write: bool,
    ) -> Result<std::result::Result<Value, &'static str>> {
        let generation = r
            .secret_id
            .clone()
            .ok_or_else(|| denied("CredentialMissing"))?;
        let secret = self
            .secrets
            .value_of(&key(&SecretGeneration {
                id: generation,
                workspace: target.owner.id.clone(),
                environment: target.environment.clone(),
                resource: r.id.clone(),
            })?)
            .await
            .map_err(|e| Error::feature(&e))?
            .ok_or_else(|| denied("CredentialMissing"))?;
        let body=Zeroizing::new(serde_json::to_vec(&json!({"version":1,"operation":operation,"target":{"engine":r.kind,
            "host":cfg.host,"ca":cfg.ca.as_deref().unwrap_or(""),"ip":ip,"port":cfg.port,"database":cfg.database,"user":cfg.user,"transport":if cfg.development_plaintext {"developmentPlaintext"}else{"verified"}},"password":secret.get("password").and_then(Value::as_str).ok_or_else(||denied("CredentialMissing"))?})).map_err(|_|denied("invalidConfiguration"))?);
        let launch = self
            .config
            .launch
            .as_ref()
            .ok_or_else(|| denied("UnsupportedOperation"))?;
        Ok(
            crate::environment_driver::execute(launch, body, write, self.cancel.child_token())
                .await,
        )
    }
}

pub(super) fn visible_environment(
    store: &mut piarc_store::Store,
    target: &Target,
) -> Result<piarc_store::environments::Environment> {
    let scope = target.scope()?;
    match store.environment_catalog(scope.path, scope.identity)? {
        EnvironmentCatalog::Ready {
            owner: Some(owner),
            environments,
        } if owner == target.owner => environments
            .into_iter()
            .find(|e| e.id == target.environment && e.revision == target.environment_revision)
            .ok_or_else(|| denied("configChanged")),
        _ => Err(denied("configChanged")),
    }
}
fn development(store: &mut piarc_store::Store, target: &Target) -> Result<bool> {
    Ok(matches!(
        visible_environment(store, target)?.fields.kind.as_str(),
        "local" | "development" | "test"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target() -> Target {
        Target {
            workspace: "fixture".into(),
            fingerprint: "a".repeat(64),
            owner: EnvironmentOwner {
                id: "owner".into(),
                revision: 2,
            },
            environment: "env".into(),
            environment_revision: 3,
        }
    }
    fn resource() -> Resource {
        Resource {
            id: "resource".into(),
            kind: "mysql".into(),
            environment: "env".into(),
            fields: ResourceFields {
                name: "db".into(),
                alias: "db".into(),
                description: String::new(),
                agent_access: true,
                enabled: true,
            },
            config: "{}".into(),
            revision: 7,
            secret_id: Some("generation".into()),
            last_check: None,
            checked_at: None,
            created_at: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn disclosure_selects_only_approved_fields_rows_session_and_binding() {
        let (t, mut r) = (target(), resource());
        let mut access = ResourceAccess::default();
        access.capture(&t,&r,"read",&json!({"columns":["business","private"],"rows":[["one","secret"],["two","secret"]]}),"session",4).unwrap();
        let op = json!({"operationId":"read","fields":["business"],"limit":1});
        assert_eq!(
            access.analysis_rows(&t, &r, "session", 4, &op).unwrap(),
            vec![json!({"business":"one"})]
        );
        assert!(access.analysis_rows(&t, &r, "other", 4, &op).is_err());
        assert!(access.analysis_rows(&t, &r, "session", 5, &op).is_err());
        use piarc_protocol::environment::EvidenceSource;
        let pick = EvidenceSource {
            resource_id: r.id.clone(),
            operation_id: "read".into(),
            row: Some(1),
            field: Some("business".into()),
        };
        assert_eq!(
            access.copy_value(&t, &r, "session", 4, &pick).unwrap(),
            "two"
        );
        r.revision += 1;
        assert!(access.copy_value(&t, &r, "session", 4, &pick).is_err());
        assert!(access.latest(&t, &r).is_none());
    }

    #[test]
    fn production_window_is_bound_to_revision_environment_and_expiry() {
        let mut t = target();
        let mut access = ResourceAccess::default();
        let future = std::time::Instant::now() + Duration::from_secs(60);
        access.windows.insert("r".into(), (t.clone(), 4, future));
        assert_eq!(access.active(&t, "r", 4), Some(future));
        assert!(access.active(&t, "r", 5).is_none());
        t.owner.revision += 1;
        assert!(access.active(&t, "r", 4).is_none());
        access
            .windows
            .insert("r".into(), (t.clone(), 4, std::time::Instant::now()));
        assert!(access.active(&t, "r", 4).is_none());
    }

    #[test]
    fn old_mysql_records_remain_readable_and_new_kinds_require_a_matching_storage_tag() {
        let mut r = resource();
        let mut cfg = json!({"host":"localhost","port":3306,"database":"demo","user":"demo","developmentPlaintext":false});
        r.config = cfg.to_string();
        assert!(ResourceConfig::stored(&r).is_ok());
        r.kind = "oracle".into();
        assert!(ResourceConfig::stored(&r).is_err());
        cfg["storedEngine"] = json!("oracle");
        r.config = cfg.to_string();
        assert!(ResourceConfig::stored(&r).is_ok());
        r.kind = "mysql".into();
        assert!(ResourceConfig::stored(&r).is_err());
    }

    #[test]
    fn scopes_require_exact_objects_and_methods() {
        assert!(valid_object("http", "PUT /api/item"));
        assert!(!valid_object("http", "PUT /api/../admin"));
        assert!(!valid_object("http", "POST https://other.invalid/"));
        assert!(!valid_object("redis", "dev:*"));
        assert!(!valid_object("elasticsearch", "orders-*"));
        assert!(!valid_object("nacos", "group/id/extra"));
        assert!(!valid_object("custom", "endpoint"));
    }
}
