//! Resource metadata and the vault are coordinated by one writer. The stored pointer is
//! switched only after the encrypted value exists. Old or interrupted generations are
//! reclaimable only when SQLite proves no resource references them.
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
pub(crate) struct Mysql {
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
fn validate_resource(fields: &ResourceFields, config: &Mysql) -> Result<()> {
    if !safe_text(&fields.name, 96)
        || !safe_text(&fields.alias, 64)
        || !fields
            .alias
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        || fields.description.chars().count() > 2048
        || !valid_host(&config.host)
        || config.port == 0
        || !safe_text(&config.database, 64)
        || !safe_text(&config.user, 128)
    {
        return Err(denied("invalidConfiguration"));
    }
    Ok(())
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
        fields: ResourceFields,
        config: Mysql,
    },
    Update {
        id: String,
        revision: i64,
        fields: ResourceFields,
        config: Mysql,
    },
    Delete {
        id: String,
        revision: i64,
    },
}
fn metadata(r: &Resource) -> Result<Value> {
    let config: Mysql =
        serde_json::from_str(&r.config).map_err(|_| denied("invalidConfiguration"))?;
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

fn normalize_tables(config: &mut Mysql) -> Result<()> {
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
        let rows = self.resource_rows(&target).await?;
        Ok(Value::Array(
            rows.iter().map(metadata).collect::<Result<_>>()?,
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

    pub(crate) async fn edit_resource(&self, target: Target, edit: EditResource) -> Result<Value> {
        let _writer = self.environment_writer.lock().await;
        let rows = self.resource_rows(&target).await?;
        let (id, revision, fields, mut config) = match edit {
            EditResource::Create { fields, config } => (new_session_id()?, None, fields, config),
            EditResource::Update {
                id,
                revision,
                fields,
                config,
            } => (id, Some(revision), fields, config),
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
        validate_resource(&fields, &config)?;
        normalize_tables(&mut config)?;
        // Settings cannot nominate pinned IPs. Retain only the ones previously confirmed for this connection.
        config.addresses.clear();
        config.ca = config.ca.as_deref().map(certificate).transpose()?;
        let mut same_target = false;
        if let Some(r) = rows.iter().find(|r| r.id == id) {
            let mut old: Mysql =
                serde_json::from_str(&r.config).map_err(|_| denied("invalidConfiguration"))?;
            let pinned = std::mem::take(&mut old.addresses);
            if old.host == config.host
                && old.port == config.port
                && old.database == config.database
                && old.ca == config.ca
                && old.user == config.user
                && old.development_plaintext == config.development_plaintext
            {
                same_target = true;
                config.addresses = pinned;
            }
        }
        let now = now_ms();
        let row = Resource {
            id,
            environment: target.environment.clone(),
            kind: "mysql".into(),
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
        self.resource(&target, &id, revision).await?;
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
        let cfg: Mysql =
            serde_json::from_str(&r.config).map_err(|_| denied("invalidConfiguration"))?;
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
        let cfg: Mysql =
            serde_json::from_str(&r.config).map_err(|_| denied("invalidConfiguration"))?;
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
        let new_config = if result.is_ok() && cfg.addresses != current {
            let mut pinned = cfg;
            pinned.addresses = current;
            Some(serde_json::to_string(&pinned).map_err(|_| denied("invalidConfiguration"))?)
        } else {
            None
        };
        let status = result
            .as_ref()
            .map_or_else(|code| *code, |_| "authenticated");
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
        cfg: &Mysql,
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
        let body=Zeroizing::new(serde_json::to_vec(&json!({"version":1,"operation":operation,"target":{"engine":"mysql",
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
