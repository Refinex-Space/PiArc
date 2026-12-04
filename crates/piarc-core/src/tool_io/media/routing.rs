//! User-owned media grants bind an adapter to a particular credential revision and destination.
use super::*;
use crate::providers::Settings;
use serde::Serialize;
use std::collections::BTreeMap;

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MediaModels {
    pub image: String,
    pub edit_image: bool,
    pub video: String,
    pub speech: String,
    pub first_frame: bool,
}
impl MediaModels {
    pub(super) fn model(&self, tool: &str, reference: bool) -> Option<&str> {
        let name = match tool {
            "GenerateImage" => &self.image,
            "GenerateSpeech" => &self.speech,
            "EditImage" if self.edit_image => &self.image,
            "GenerateVideo" if !reference || self.first_frame => &self.video,
            _ => return None,
        };
        (!name.is_empty()).then_some(name)
    }
    fn validate(&self) -> bool {
        [&self.image, &self.video, &self.speech].iter().all(|s| {
            s.len() <= 160
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-._/:".contains(&c))
        }) && (!self.image.is_empty() || !self.video.is_empty() || !self.speech.is_empty())
            && (!self.edit_image || !self.image.is_empty())
            && (!self.first_frame || !self.video.is_empty())
    }
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Grant {
    pub id: String,
    pub provider: String,
    base: String,
    protocol: String,
    stamp: String,
    pub endpoint: String,
    pub models: MediaModels,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Routing {
    #[serde(default)]
    disable_openai_default: bool,
    selection: String,
    grants: BTreeMap<String, Grant>,
}
impl Default for Routing {
    fn default() -> Self {
        Self {
            selection: "auto".into(),
            disable_openai_default: false,
            grants: BTreeMap::new(),
        }
    }
}

fn invalid() -> ErrorObject {
    runway::invalid("Invalid media connection or model configuration.")
}
fn endpoint(value: &str) -> Result<String> {
    let u = piarc_web::parse_target(value).map_err(|_| invalid())?;
    let loopback = matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    let host = u.host_str().unwrap_or_default().trim_end_matches('.');
    if (u.scheme() != "https" && !(u.scheme() == "http" && loopback))
        || host == "chatgpt.com"
        || host.ends_with(".chatgpt.com")
        || matches!(host, "chat.openai.com" | "auth.openai.com")
        || u.query().is_some()
        || u.fragment().is_some()
        || !u.username().is_empty()
        || u.password().is_some()
    {
        return Err(invalid());
    }
    Ok(u.as_str().trim_end_matches('/').to_owned())
}

impl ToolIo {
    fn media_routes(&self) -> Result<Routing> {
        let settings = crate::client_settings::read(&self.config.data_dir).map_err(db)?;
        let managed = self.config.managed.snapshot();
        let ptr = "/mediaGeneration/routing";
        managed
            .managed
            .value
            .pointer(ptr)
            .or_else(|| settings.pointer(ptr))
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map_err(|_| invalid())
            .map(Option::unwrap_or_default)
    }

    /// Check the original chat binding as well as the grant. An OAuth value can never qualify.
    async fn media_key(
        &self,
        id: &str,
        settings: &Settings,
    ) -> Result<Option<(String, String, String, String, bool)>> {
        if settings.pending() || settings.disabled.iter().any(|p| p == id) {
            return Ok(None);
        }
        let Some((_, base, protocol, official)) = settings.media_connections().find(|p| p.0 == id)
        else {
            return Ok(None);
        };
        let Some(vault) = &self.secrets else {
            return Ok(None);
        };
        let Some(v) = vault.value_of(&format!("provider/{id}")).await? else {
            return Ok(None);
        };
        let val = Value::Object(v);
        if val["type"] != "api_key"
            || (official
                && (val.pointer("/env/PIARC_BOUND_BASE_URL").is_some()
                    || val.pointer("/env/PIARC_BOUND_API").is_some()))
            || (!official
                && (val
                    .pointer("/env/PIARC_BOUND_BASE_URL")
                    .and_then(Value::as_str)
                    != Some(base)
                    || val.pointer("/env/PIARC_BOUND_API").and_then(Value::as_str)
                        != Some(protocol)))
        {
            return Ok(None);
        }
        let (Some(key), Some(stamp)) = (
            val["key"].as_str().filter(|k| !k.is_empty()),
            val.pointer("/env/PIARC_MEDIA_BINDING_ID")
                .or_else(|| val.pointer("/env/PIARC_CHANGE_ID"))
                .and_then(Value::as_str),
        ) else {
            return Ok(None);
        };
        Ok(Some((
            key.to_owned(),
            stamp.into(),
            base.into(),
            protocol.into(),
            official,
        )))
    }

    pub(super) async fn bound_media(
        &self,
        g: &Grant,
        settings: &Settings,
    ) -> Result<Option<Account>> {
        let Some((key, stamp, base, protocol, official)) =
            self.media_key(&g.provider, settings).await?
        else {
            return Ok(None);
        };
        if !g.models.validate()
            || stamp != g.stamp
            || base != g.base
            || protocol != g.protocol
            || endpoint(&g.endpoint)? != g.endpoint
            || (official
                && (g.endpoint != "https://api.openai.com/v1" || !g.models.video.is_empty()))
        {
            return Ok(None);
        }
        Ok(Some(Account {
            id: g.id.clone(),
            key,
            gateway: Some(g.clone()),
        }))
    }
    fn chat_services(&self) -> Result<Settings> {
        Settings::read(&self.config.data_dir, false).map_err(db)
    }

    /// The published API key contract can be offered immediately. The native call confirmation
    /// grants this particular prompt and price source before any request can leave Core.
    async fn effective_media_routes(&self, settings: &Settings) -> Result<Routing> {
        let mut routes = self.media_routes()?;
        if !routes.disable_openai_default
            && !routes.grants.contains_key("openai")
            && let Some((_, stamp, base, protocol, true)) =
                self.media_key("openai", settings).await?
        {
            let g = Grant {
                id: format!("openai-api-{stamp}"),
                provider: "openai".into(),
                base: base.clone(),
                endpoint: base,
                protocol,
                stamp,
                models: MediaModels {
                    image: "gpt-image-2".into(),
                    edit_image: true,
                    speech: "gpt-4o-mini-tts".into(),
                    ..Default::default()
                },
            };
            routes.grants.insert("openai".into(), g);
        }
        Ok(routes)
    }

    pub(crate) async fn set_media_routing(
        &self,
        selection: String,
        provider: Option<String>,
        target: Option<String>,
        models: Option<MediaModels>,
    ) -> Result<Value> {
        let _guard = self.media_config_lock.lock().await;
        let settings = self.chat_services()?;
        let mut routes = self.media_routes()?;
        if let Some(id) = provider {
            if let Some(models) = models {
                let Some((_, stamp, base, protocol, official)) =
                    self.media_key(&id, &settings).await?
                else {
                    return Err(fail(
                        ErrorKind::PermissionDenied,
                        "mediaAuthorizationChanged",
                    ));
                };
                let target =
                    endpoint(target.as_deref().filter(|s| !s.is_empty()).unwrap_or(&base))?;
                if !models.validate()
                    || (official && (target != base || !models.video.is_empty()))
                    || (!models.video.is_empty()
                        && piarc_web::parse_target(&target)
                            .is_ok_and(|u| u.host_str() == Some("api.openai.com")))
                {
                    return Err(invalid());
                }
                let unchanged = routes.grants.get(&id).filter(|old| {
                    old.base == base
                        && old.protocol == protocol
                        && old.stamp == stamp
                        && old.endpoint == target
                });
                let grant_id = if let Some(old) = unchanged {
                    old.id.clone()
                } else if official
                    && !routes.disable_openai_default
                    && !routes.grants.contains_key(&id)
                {
                    format!("openai-api-{stamp}")
                } else {
                    crate::sessions::new_session_id().map_err(db)?
                };
                let grant = Grant {
                    id: grant_id,
                    provider: id.clone(),
                    base,
                    protocol,
                    stamp,
                    endpoint: target,
                    models,
                };
                routes.grants.insert(id, grant);
            } else {
                routes.grants.remove(&id);
                if id == "openai" {
                    routes.disable_openai_default = true;
                }
            }
        }
        if !matches!(
            selection.as_str(),
            "auto" | "current" | "subscription" | "runway" | "mcp"
        ) && !selection.strip_prefix("connection:").is_some_and(|id| {
            routes.grants.contains_key(id)
                || (id == "openai"
                    && !routes.disable_openai_default
                    && settings.media_connections().any(|c| c.0 == id && c.3))
        }) {
            return Err(invalid());
        }
        routes.selection = selection;
        crate::client_settings::write_user_value(
            &self.config.data_dir,
            &self.config.managed,
            "/mediaGeneration/routing",
            Some(json!(routes)),
        )
        .map_err(db)?;
        self.media_settings().await
    }

    pub(super) async fn media_catalog(&self) -> Result<Value> {
        let settings = self.chat_services()?;
        let routes = self.effective_media_routes(&settings).await?;
        let mut connections = Vec::new();
        for (id, base, protocol, official) in settings.media_connections() {
            let grant = routes.grants.get(id);
            let status = if settings.disabled.iter().any(|p| p == id) {
                "unauthorized"
            } else if self.media_key(id, &settings).await?.is_none() {
                "requiresConfiguration"
            } else if let Some(g) = grant {
                if self.bound_media(g, &settings).await?.is_some() {
                    "supported"
                } else {
                    "unauthorized"
                }
            } else {
                "requiresConfiguration"
            };
            let outcomes = if let Some(g) = grant
                && status == "supported"
            {
                let id = g.id.clone();
                let since = crate::storage::now_ms() - DAY;
                self.services()?
                    .storage
                    .run(move |s| s.media_outcomes(&id, since))
                    .await
                    .map_err(db)?
                    .map_err(sql)?
                    .into_iter()
                    .filter_map(|((tool, model), status)| {
                        (g.models.model(&tool, false) == Some(model.as_str()))
                            .then_some((tool, status))
                    })
                    .collect()
            } else {
                BTreeMap::new()
            };
            connections.push(json!({"provider":id,"connectionId":id,"baseUrl":base,"api":protocol,
                "auth":if official {"openaiApiKey"}else{"gatewayApiKey"},"status":status,"lastOutcomes":outcomes,"billing":"api",
                "models":grant.map(|g|&g.models),"endpoint":grant.map(|g|&g.endpoint)}));
        }
        if let Some(vault) = &self.secrets {
            for (id, auth, status) in [
                ("openai", "tokenSharing", "unsupported"),
                ("openai-codex", "legacyCodex", "unknown"),
            ] {
                if vault
                    .value_of(&format!("oauth/{id}"))
                    .await?
                    .is_some_and(|v| v.get("type") == Some(&json!("oauth")))
                {
                    connections.push(json!({"provider":id,"connectionId":format!("oauth:{id}"),"auth":auth,
                        "status":if settings.disabled.iter().any(|p| p==id) {"unauthorized"}else{status},"billing":"subscription"}));
                }
            }
        }
        Ok(json!({"selection":routes.selection,"connections":connections}))
    }

    pub(in crate::tool_io) async fn media_restriction(&self) -> Result<Option<String>> {
        let routes = self.media_routes()?;
        if routes.selection == "mcp" {
            return Ok(Some("mcpOnly".into()));
        }
        if !matches!(
            routes.selection.as_str(),
            "subscription" | "current" | "auto"
        ) {
            return Ok(None);
        }
        let Some(vault) = &self.secrets else {
            return Ok(None);
        };
        for (id, reason) in [
            ("openai", "tokenSharingUnsupported"),
            ("openai-codex", "legacyEntitlementUnknown"),
        ] {
            if vault
                .value_of(&format!("oauth/{id}"))
                .await?
                .is_some_and(|v| v.get("type") == Some(&json!("oauth")))
            {
                return Ok(Some(reason.into()));
            }
        }
        Ok((routes.selection == "subscription").then(|| "noSubscriptionRoute".into()))
    }

    pub(super) async fn job_account(&self, j: &MediaJob) -> Result<Option<Account>> {
        let account = if let Some(id) = j.state["connection"].as_str() {
            let settings = self.chat_services()?;
            let routes = self.effective_media_routes(&settings).await?;
            let Some(g) = routes.grants.get(id) else {
                return Ok(None);
            };
            let model = j.state["tool"]
                .as_str()
                .and_then(|t| g.models.model(t, j.state["source"].is_string()));
            if model.is_none() || model != j.state["model"].as_str() {
                return Ok(None);
            }
            self.bound_media(g, &settings).await?
        } else if self.media_budget()? > 0 {
            self.media_account().await?
        } else {
            None
        };
        Ok(account.filter(|a| j.state["account"] == a.id))
    }

    pub(super) async fn generation_route(
        &self,
        p: &Run,
    ) -> Result<(Account, runway::Request, u32)> {
        let budget = self.media_budget()?;
        let remaining = f64::from(budget) - self.committed_media_credits().await?;
        for account in self.media_candidates(&p.session_id).await? {
            let tool = p.tool.name();
            let request = if let Some(g) = &account.gateway {
                if g.models
                    .model(tool, p.input.contains_key("source"))
                    .is_none()
                {
                    continue;
                }
                runway::Request::parse_for(tool, &p.input, true)?
            } else {
                let r = runway::Request::parse(tool, &p.input)?;
                if remaining < f64::from(r.reserve()) {
                    continue;
                }
                r
            };
            return Ok((account, request, budget));
        }
        Err(fail(
            ErrorKind::PermissionDenied,
            "No authorized media connection supports this request and budget.",
        ))
    }

    pub(super) async fn media_candidates(&self, session: &str) -> Result<Vec<Account>> {
        let settings = self.chat_services()?;
        let routes = self.effective_media_routes(&settings).await?;
        let mut candidates = Vec::new();
        let pref = routes.selection.as_str();
        if !routes.grants.is_empty()
            && (matches!(pref, "current" | "auto") || pref.starts_with("connection:"))
        {
            let current = super::super::lock(&self.session(session)?.chat_provider).clone();
            let mut grants: Vec<_> = routes
                .grants
                .values()
                .filter(|g| match pref {
                    "auto" => true,
                    "current" => Some(&g.provider) == current.as_ref(),
                    _ => pref.strip_prefix("connection:") == Some(g.provider.as_str()),
                })
                .collect();
            grants.sort_by_key(|g| Some(&g.provider) != current.as_ref());
            for g in grants {
                if let Some(acct) = self.bound_media(g, &settings).await? {
                    candidates.push(acct);
                }
            }
        }
        if matches!(pref, "auto" | "runway")
            && self.media_budget()? > 0
            && let Some(acct) = self.media_account().await?
        {
            candidates.push(acct);
        }
        Ok(candidates)
    }
}
