//! The `LSP` tool's requests (ADR-0148): `lsp/status`, `lsp/run`, `lsp/diagnostics`.
//!
//! - Servers start only for trusted projects, with the session's file root as the boundary of
//!   their project roots (a worktree session gets its own instances).
//! - A query names a file inside the session's file root that the session may read (`Read`
//!   deny rules apply, as for Grep and Glob); locations in files the session may not read are
//!   left out, and lines are shown only for files inside the file root.
//! - Before each query Core reconciles the server with the disk: changes found by a scan when
//!   a command ran since the last query, then the open documents whose text changed.
//! - Edits are planned on the current file contents, decided per file (`policy/lsp.rs`) and
//!   written by Core (`edits.rs`).

mod edits;
mod query;

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use piarc_fs::Access;
use piarc_host::Peer;
use piarc_lsp::catalog::{Catalog, TYPESCRIPT, VUE};
use piarc_lsp::client::Client;
use piarc_lsp::{ServerSpec, roots, uri};
use piarc_protocol::ErrorObject;
use piarc_protocol::lsp::{
    LspDiagnosticsParams, LspDiagnosticsResult, LspInput, LspRunParams, LspRunResult,
    LspServerState, LspStatusParams, LspStatusResult, LspWorkspaceStatus,
};
use serde_json::Value;

use super::{SessionIo, ToolIo, to_value};
use crate::lsp::launch;
use crate::lsp::{Instance, Start, WorkspaceInfo};

/// Files larger than this are not opened in a server.
const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;

/// What a running language server reported for a file just written.
pub(super) struct FileErrors {
    /// The errors (and the count of warnings) for the model; `None` without errors.
    pub text: Option<String>,
    pub errors: usize,
    pub warnings: usize,
}

/// A failure explained to the model (the tool result, not a protocol error).
pub(super) struct Refusal(pub String);

impl From<String> for Refusal {
    fn from(message: String) -> Self {
        Self(message)
    }
}

impl From<&str> for Refusal {
    fn from(message: &str) -> Self {
        Self(message.to_owned())
    }
}

/// What one call works with.
pub(super) struct Session {
    pub io: Arc<SessionIo>,
    pub root: PathBuf,
    pub info: WorkspaceInfo,
    pub env: Vec<(OsString, OsString)>,
    /// The session's `Read` deny rules (they cover LSP like Grep and Glob).
    pub deny: Option<super::policy::ReadDeny>,
}

impl ToolIo {
    /// The user's `lsp` setting (the managed value wins).
    fn lsp_setting(&self) -> Option<Value> {
        let managed = self.config.managed.snapshot();
        if let Some(value) = managed.managed.value.get("lsp") {
            return Some(value.clone());
        }
        crate::client_settings::read(&self.config.data_dir)
            .ok()
            .and_then(|v| v.get("lsp").cloned())
    }

    /// The environment of every server.
    async fn lsp_env(&self) -> Vec<(OsString, OsString)> {
        let inherited = self.command_environment().await;
        let expansion = self.expansion_environment().await;
        let proxy = self.proxy.env(&self.config.data_dir);
        launch::base_env(inherited, &expansion, proxy)
    }

    /// The servers of a workspace's languages and whether each can start, remembered for the
    /// status.
    async fn lsp_info(
        &self,
        root: &Path,
        trusted: bool,
        env: &[(OsString, OsString)],
    ) -> WorkspaceInfo {
        let catalog = Catalog::from_settings(self.lsp_setting().as_ref());
        let running: Vec<String> = self
            .lsp
            .of_workspace(root)
            .iter()
            .map(|i| i.spec.id.clone())
            .collect();
        let (data, node) = (
            self.lsp.data_dir().to_path_buf(),
            self.config.verification_node.clone(),
        );
        let (scan_root, scan_env, scan_catalog) =
            (root.to_path_buf(), env.to_vec(), catalog.clone());
        let (servers, notes) = tokio::task::spawn_blocking(move || {
            let ctx = launch::Context {
                env: &scan_env,
                workspace: &scan_root,
                root: &scan_root,
                data_dir: &data,
                bundled_node: node.as_deref(),
            };
            let servers: Vec<_> = scan_catalog
                .servers
                .iter()
                .filter(|spec| running.contains(&spec.id) || roots::workspace_has(spec, &scan_root))
                .map(|spec| (spec.clone(), launch::prepare(spec, &ctx).map(|p| p.shown)))
                .collect();
            // The Vue server alone serves single files; say why its companion cannot run.
            let mut notes = HashMap::new();
            if servers.iter().any(|(s, r)| s.id == VUE && r.is_ok())
                && let Some(companion) = vue_companion_spec(&scan_catalog)
                && let Err(why) = launch::prepare(&companion, &ctx)
            {
                notes.insert(VUE.to_owned(), why.message().to_owned());
            }
            (servers, notes)
        })
        .await
        .unwrap_or_default();
        let info = WorkspaceInfo {
            catalog,
            trusted,
            servers,
            notes,
        };
        self.lsp.remember(root, info.clone());
        info
    }

    /// What one call of a session works with.
    async fn lsp_session(&self, session_id: &str) -> Result<Session, ErrorObject> {
        let io = self.session(session_id)?;
        let root = uri::plain(io.scope.root());
        let trusted = self.project_trusted(&io).await;
        let env = self.lsp_env().await;
        let info = self.lsp_info(&root, trusted, &env).await;
        let deny = self.read_deny(&io).await?;
        Ok(Session {
            io,
            root,
            info,
            env,
            deny,
        })
    }

    /// The status of a workspace for the desktop (Core API `lspStatus`), refreshed.
    pub(crate) async fn lsp_refresh(&self, workspace: &Path) -> LspWorkspaceStatus {
        let root = uri::plain(workspace);
        let trusted = match &self.policy {
            Some(services) => services
                .trust
                .permission_settings(workspace)
                .await
                .is_ok_and(|settings| settings.trust().is_trusted()),
            None => false,
        };
        let env = self.lsp_env().await;
        self.lsp_info(&root, trusted, &env).await;
        self.lsp.status(&root)
    }

    /// `lsp/status`.
    pub(super) async fn lsp_status(&self, p: LspStatusParams) -> Result<Value, ErrorObject> {
        let session = self.lsp_session(&p.session_id).await?;
        let status = self.lsp.status(&session.root);
        let available = status.enabled
            && status.trusted
            && status.servers.iter().any(|s| {
                !matches!(
                    s.state,
                    LspServerState::Missing | LspServerState::Disabled | LspServerState::Untrusted
                )
            });
        to_value(&LspStatusResult {
            available,
            servers: status.servers,
        })
    }

    /// Restarts a server for a workspace (the desktop's request).
    pub(crate) async fn lsp_restart(&self, workspace: &Path, id: &str) {
        self.lsp.reset(&uri::plain(workspace), id).await;
    }

    /// `lsp/run`.
    pub(super) async fn lsp_run(&self, p: LspRunParams, peer: &Peer) -> Result<Value, ErrorObject> {
        self.claim_native_tool("LSP", &p.session_id, &p.tool_call_id, &p.input, peer)?;
        let input: LspInput = match serde_json::from_value(Value::Object(p.input.clone())) {
            Ok(input) => input,
            Err(error) => return to_value(&refused(format!("Invalid LSP input: {error}"))),
        };
        let session = self.lsp_session(&p.session_id).await?;
        let outcome = if input.operation.writes() {
            self.lsp_edit(&session, &input, &p, peer).await
        } else {
            self.lsp_query(&session, &input).await
        };
        match outcome {
            Ok(result) => to_value(&result),
            Err(Refusal(text)) => to_value(&refused(text)),
        }
    }

    /// Resolves the call's file: inside the file root, readable, an existing file.
    fn lsp_file(&self, session: &Session, raw: Option<&str>) -> Result<PathBuf, Refusal> {
        let raw = raw
            .filter(|r| !r.trim().is_empty())
            .ok_or("`path` is required for this operation")?;
        let path = session
            .io
            .scope
            .locate(raw)
            .map_err(|e| Refusal(e.to_string()))?;
        match session
            .io
            .scope
            .check(&piarc_fs::display(&path), Access::Read)
        {
            Ok(_) => {}
            Err(piarc_fs::Error::NeedsApproval { .. }) => {
                return Err(format!(
                    "{raw} is outside the workspace; LSP works on the workspace's files"
                )
                .into());
            }
            Err(e) => return Err(Refusal(e.to_string())),
        }
        if !path.is_file() {
            return Err(format!("{raw} is not a file").into());
        }
        if session.deny.as_ref().is_some_and(|d| d.denies(&path)) {
            return Err(format!("Permission rules deny reading {raw}.").into());
        }
        Ok(uri::plain(&path))
    }

    /// The server for a file, started, with the file open at its current content.
    async fn lsp_open(
        &self,
        session: &Session,
        file: &Path,
    ) -> Result<(Arc<Instance>, Client, String), Refusal> {
        let name = file
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        if !session.info.catalog.enabled {
            return Err("Code intelligence is turned off (setting lsp.enabled).".into());
        }
        if !session.info.trusted {
            return Err("The project is not trusted. Language servers load the project's build scripts, so they start only after the user trusts the project.".into());
        }
        let candidates = session.info.catalog.for_file(&name);
        if candidates.is_empty() {
            return Err(no_server_text(&session.info.catalog, &name).into());
        }
        if let Some(found) = self.vue_route(session, file, &name).await {
            return found;
        }
        let mut reasons = Vec::new();
        for spec in candidates {
            match self.lsp_client(session, spec, file).await {
                Ok((instance, client)) => {
                    let text = self.lsp_sync(session, &instance, &client, file).await?;
                    return Ok((instance, client, text));
                }
                Err(reason) => reasons.push(format!("{}: {reason}", spec.name)),
            }
        }
        Err(format!(
            "No language server could handle {name}.\n{}",
            reasons.join("\n")
        )
        .into())
    }

    /// The running client of `spec` for the project containing `file`.
    async fn lsp_client(
        &self,
        session: &Session,
        spec: &ServerSpec,
        file: &Path,
    ) -> Result<(Arc<Instance>, Client), String> {
        let root = roots::project_root(spec, file, &session.root);
        let instance = self.lsp.instance(spec, &root, &session.root);
        let (env, data, node, workspace) = (
            session.env.clone(),
            self.lsp.data_dir().to_path_buf(),
            self.config.verification_node.clone(),
            session.root.clone(),
        );
        let spec_for_start = spec.clone();
        let root_for_start = root.clone();
        let client = self
            .lsp
            .client(&instance, move || {
                let ctx = launch::Context {
                    env: &env,
                    workspace: &workspace,
                    root: &root_for_start,
                    data_dir: &data,
                    bundled_node: node.as_deref(),
                };
                let prepared = launch::prepare(&spec_for_start, &ctx)?;
                Ok(Start {
                    settings: launch::instance_settings(&spec_for_start, &root_for_start),
                    prepared,
                })
            })
            .await?;
        if spec.id == VUE {
            bridge_vue(&client, &instance);
        }
        Ok((instance, client))
    }

    /// A Vue project's files go to the TypeScript companion with Vue's plugin: `.vue` files
    /// always, TypeScript and JavaScript when the project depends on Vue, so references and
    /// renames cross between them. The Vue server runs beside it for a `.vue` file and asks it
    /// for project information. `None` when this does not apply or the companion cannot run
    /// (the caller then uses the file's own servers).
    async fn vue_route(
        &self,
        session: &Session,
        file: &Path,
        name: &str,
    ) -> Option<Result<(Arc<Instance>, Client, String), Refusal>> {
        let catalog = &session.info.catalog;
        let vue = catalog.get(VUE).filter(|s| s.enabled)?;
        let companion = vue_companion_spec(catalog)?;
        let vue_file = vue.language_for(name).is_some();
        if !vue_file && companion.language_for(name).is_none() {
            return None;
        }
        let root = roots::project_root(vue, file, &session.root);
        if !vue_file && !roots::uses_vue(&root) {
            return None;
        }
        let (companion_instance, companion_client) =
            match self.lsp_client(session, &companion, file).await {
                Ok(found) => found,
                Err(reason) => {
                    tracing::debug!(%reason, "the Vue TypeScript companion is not available");
                    return None;
                }
            };
        // The companion has the file before the Vue server asks it about the file.
        let text = match self
            .lsp_sync(session, &companion_instance, &companion_client, file)
            .await
        {
            Ok(text) => text,
            Err(refusal) => return Some(Err(refusal)),
        };
        if vue_file {
            match self.lsp_client(session, vue, file).await {
                Ok((vue_instance, vue_client)) => {
                    vue_instance.set_companion(&companion_instance);
                    if let Err(refusal) = self
                        .lsp_sync(session, &vue_instance, &vue_client, file)
                        .await
                    {
                        return Some(Err(refusal));
                    }
                }
                Err(reason) => tracing::debug!(%reason, "the Vue server is not available"),
            }
        }
        Some(Ok((companion_instance, companion_client, text)))
    }

    /// Brings the server up to date with the disk, then opens `file` at its current text.
    async fn lsp_sync(
        &self,
        session: &Session,
        instance: &Arc<Instance>,
        client: &Client,
        file: &Path,
    ) -> Result<String, Refusal> {
        let changes = instance.changes().await;
        if !changes.is_empty() {
            for (path, kind) in &changes {
                if *kind == 3 {
                    client.close(path);
                }
            }
            client.files_changed(&changes);
        }
        for doc in client.open_documents() {
            if uri::key(&doc.path) == uri::key(file) {
                continue;
            }
            match read_text(&session.io, &doc.path) {
                Some(text) => {
                    // A different text on disk was saved by someone else: servers that keep
                    // their own model of the files (jdtls) need the save, not only the text.
                    if client.sync(&doc.path, &doc.language_id, &text).changed {
                        client.files_changed(&[(doc.path.clone(), 2)]);
                        client.saved(&doc.path, &text);
                    }
                }
                None => client.close(&doc.path),
            }
        }
        let text = read_text(&session.io, file).ok_or("the file could not be read as text")?;
        let name = file
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let language = instance
            .spec
            .language_for(&name)
            .unwrap_or("plaintext")
            .to_owned();
        let opened = client.document_version(file).is_none();
        if client.sync(file, &language, &text).changed && !opened {
            client.files_changed(&[(file.to_path_buf(), 2)]);
            client.saved(file, &text);
        }
        Ok(text)
    }

    /// `lsp/diagnostics`: after a write of a file the session changed.
    pub(super) async fn lsp_diagnostics(
        &self,
        p: LspDiagnosticsParams,
    ) -> Result<Value, ErrorObject> {
        let io = self.session(&p.session_id)?;
        let none = || {
            to_value(&LspDiagnosticsResult {
                text: None,
                errors: None,
                warnings: None,
            })
        };
        let Ok(located) = io.scope.locate(&p.path) else {
            return none();
        };
        if !super::lock(&io.files).contains(&io.scope.key(&located)) {
            return none();
        }
        let budget = Duration::from_millis(p.timeout_ms.unwrap_or(3_000).min(3_000));
        match self.lsp_errors(&io, &located, budget).await {
            None => none(),
            Some(found) => to_value(&LspDiagnosticsResult {
                text: found.text,
                errors: Some(found.errors as u64),
                warnings: Some(found.warnings as u64),
            }),
        }
    }

    /// The errors a language server already running and idle for `file` reports, waiting at
    /// most `budget`; `None` when no server answers. Never starts a server.
    pub(super) async fn lsp_errors(
        &self,
        io: &SessionIo,
        file: &Path,
        budget: Duration,
    ) -> Option<FileErrors> {
        let path = uri::plain(file);
        // Only servers already running for the file answer: an edit never waits for a start.
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        // The Vue companion first: it reports the TypeScript errors of Vue projects' files.
        let mut serving: Vec<_> = self
            .lsp
            .covering(&path)
            .into_iter()
            .filter(|i| i.spec.language_for(&name).is_some())
            .collect();
        serving.sort_by_key(|i| i.spec.id != piarc_lsp::catalog::TYPESCRIPT_VUE);
        let instance = serving.into_iter().next()?;
        let client = instance.client()?;
        if client.busy().is_some() {
            return None;
        }
        let text = read_text(io, &path)?;
        let items = query::fresh_diagnostics(&instance, &client, &path, &text, budget).await?;
        let (errors, warnings, _) = piarc_lsp::present::counts(&items);
        if errors == 0 {
            return Some(FileErrors {
                text: None,
                errors,
                warnings,
            });
        }
        let label = io.scope.label(&path);
        let out = errors_after_edit(&instance, &client, &path, &label, &text, items);
        Some(FileErrors {
            text: Some(out),
            errors,
            warnings,
        })
    }

    /// A file changed through Core (a tool's write, an `LSP` edit, a rewind): the servers that
    /// have it open get its new text, the others hear of the change.
    pub(super) fn lsp_file_written(&self, s: &SessionIo, requested: &str) {
        let Ok(path) = s.scope.locate(requested) else {
            return;
        };
        let path = uri::plain(&path);
        let instances = self.lsp.covering(&path);
        if instances.is_empty() {
            return;
        }
        let text = read_text(s, &path);
        for instance in instances {
            instance.note_written(&path);
            let Some(client) = instance.client() else {
                continue;
            };
            match (&text, client.document_version(&path)) {
                (Some(text), Some(_)) => {
                    let name = path
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    let language = instance
                        .spec
                        .language_for(&name)
                        .unwrap_or("plaintext")
                        .to_owned();
                    client.sync(&path, &language, text);
                    client.saved(&path, text);
                }
                (None, Some(_)) => {
                    client.close(&path);
                    client.files_changed(&[(path.clone(), 3)]);
                }
                (Some(_), None) => client.files_changed(&[(path.clone(), 2)]),
                (None, None) => client.files_changed(&[(path.clone(), 3)]),
            }
        }
    }

    /// A command finished in the session: files may have changed outside Core.
    pub(super) fn lsp_command_ran(&self, s: &SessionIo) {
        self.lsp.mark_dirty_under(&uri::plain(s.scope.root()));
    }

    /// Stops the servers of a closed workspace.
    pub(crate) async fn lsp_close_workspace(&self, workspace: &Path) {
        self.lsp.close_workspace(&uri::plain(workspace)).await;
    }

    /// Stops every server (Core shuts down).
    pub(crate) async fn lsp_shutdown(&self) {
        self.lsp.shutdown().await;
    }

    /// Starts language servers with `spawner` and `limits` instead (tests only).
    #[cfg(test)]
    pub(crate) fn with_lsp(
        mut self,
        spawner: Arc<dyn piarc_ports::ProcessSpawner>,
        limits: crate::lsp::LspLimits,
    ) -> Self {
        self.lsp = Arc::new(crate::lsp::LspService::new(
            spawner,
            self.config.data_dir.clone(),
            None,
            limits,
        ));
        self
    }
}

/// The text of a file inside the session's file root (BOM removed), when it is readable.
pub(super) fn read_text(s: &SessionIo, path: &Path) -> Option<String> {
    let shown = piarc_fs::display(path);
    match piarc_fs::read_current(&s.scope, &shown, MAX_FILE_BYTES).ok()? {
        piarc_fs::Current::Bytes(bytes) => {
            let encoding = piarc_fs::encoding::detect(
                &bytes[..bytes
                    .len()
                    .min(usize::try_from(piarc_fs::DETECT_BYTES).unwrap_or(usize::MAX))],
            );
            let text = piarc_fs::encoding::decode(encoding, &bytes);
            Some(
                text.strip_prefix('\u{feff}')
                    .map(str::to_owned)
                    .unwrap_or(text),
            )
        }
        _ => None,
    }
}

fn refused(text: String) -> LspRunResult {
    LspRunResult {
        text,
        is_error: true,
        changes: Vec::new(),
    }
}

fn no_server_text(catalog: &Catalog, name: &str) -> String {
    let disabled: Vec<&str> = catalog
        .servers
        .iter()
        .filter(|s| !s.enabled && s.language_for(name).is_some())
        .map(|s| s.name.as_str())
        .collect();
    if disabled.is_empty() {
        format!("No language server handles {name}. Use Grep and Read for this file.")
    } else {
        format!(
            "The language server for {name} ({}) is turned off in the settings. Use Grep and Read instead.",
            disabled.join(", ")
        )
    }
}

/// The Vue server's companion spec, when the catalog has both servers.
fn vue_companion_spec(catalog: &Catalog) -> Option<ServerSpec> {
    Some(piarc_lsp::catalog::vue_companion(
        catalog.get(TYPESCRIPT)?,
        catalog.get(VUE)?,
    ))
}

/// The Vue server asks its TypeScript companion for project information and component data
/// through `tsserver/request` notifications (`[id, command, args]`) and waits for each
/// `tsserver/response` (`[id, body]`). Core forwards every request to the companion as
/// `workspace/executeCommand typescript.tsserverRequest` (each on its own task, so a slow one
/// does not hold the others) and answers with the response's body. Without a running
/// companion the answer is `null`: the Vue server then uses its own inferred project (the
/// file's own template and script, no cross-file TypeScript).
fn bridge_vue(client: &Client, instance: &Arc<Instance>) {
    let Some(mut events) = client.take_extension_events() else {
        return;
    };
    let vue = client.clone();
    let instance = Arc::downgrade(instance);
    tokio::spawn(async move {
        while let Some((method, params)) = events.recv().await {
            if method != "tsserver/request" {
                continue;
            }
            // vscode-jsonrpc sends one array argument as `[[id, command, args]]` and reads the
            // answer the same way (`[[id, body]]`); a flat `[id, command, args]` gets a flat one.
            let (flat, nested) = match params.get(0) {
                Some(Value::Array(inner)) => (inner.clone(), true),
                _ => (params.as_array().cloned().unwrap_or_default(), false),
            };
            let Some(id) = flat.first().cloned() else {
                continue;
            };
            let command = flat.get(1).cloned().unwrap_or(Value::Null);
            let args = flat.get(2).cloned().unwrap_or(Value::Null);
            let companion = instance.upgrade().and_then(|i| i.companion_client());
            let vue = vue.clone();
            tokio::spawn(async move {
                let body = match companion {
                    Some(companion) => forward_tsserver(&companion, command, args).await,
                    None => Value::Null,
                };
                let answer = Value::Array(vec![id, body]);
                let params = if nested {
                    Value::Array(vec![answer])
                } else {
                    answer
                };
                vue.notify("tsserver/response", params);
            });
        }
    });
}

/// What a file's errors look like for the model after a write (at most 20 of them).
fn errors_after_edit(
    instance: &Instance,
    client: &Client,
    path: &Path,
    label: &str,
    text: &str,
    items: Vec<Value>,
) -> String {
    let (errors, warnings, _) = piarc_lsp::present::counts(&items);
    let errors_only: Vec<Value> = items
        .into_iter()
        .filter(|d| piarc_lsp::present::severity(d) == "error")
        .take(20)
        .collect();
    let text: Arc<str> = Arc::from(text);
    let read = |p: &Path| (uri::key(p) == uri::key(path)).then(|| Arc::clone(&text));
    let label_fn = |_: &Path| label.to_owned();
    let ctx = piarc_lsp::present::Context {
        label: &label_fn,
        text: &read,
        encoding: client.encoding(),
    };
    let mut out = format!(
        "{} reports {errors} error{} in {label}{}:\n",
        instance.spec.name,
        if errors == 1 { "" } else { "s" },
        if warnings > 0 {
            format!(
                " (and {warnings} warning{})",
                if warnings == 1 { "" } else { "s" }
            )
        } else {
            String::new()
        }
    );
    out.push_str(&piarc_lsp::present::diagnostics(&errors_only, path, &ctx));
    out.trim_end().to_owned()
}

/// One `tsserver/request` sent to the companion; the response's `body` (`null` on failure).
async fn forward_tsserver(companion: &Client, command: Value, args: Value) -> Value {
    let request = serde_json::json!({
        "command": "typescript.tsserverRequest",
        "arguments": [command, args, { "isAsync": true, "lowPriority": true }]
    });
    match companion
        .request("workspace/executeCommand", request, Duration::from_secs(30))
        .await
    {
        Ok(Value::Object(mut response)) => response.remove("body").unwrap_or(Value::Null),
        Ok(other) => other,
        Err(error) => {
            tracing::debug!(%error, "a forwarded tsserver request failed");
            Value::Null
        }
    }
}
