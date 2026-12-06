//! The `LSP` tool's read operations: navigation, references, hover, symbols, call hierarchy,
//! diagnostics, code action listing and status.

use std::collections::HashMap;
use std::fmt::Write as _;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use piarc_lsp::catalog::{TYPESCRIPT_VUE, VUE};
use piarc_lsp::client::Client;
use piarc_lsp::present::{self, Location};
use piarc_lsp::{LineIndex, Position, Range, locate, uri};
use piarc_protocol::lsp::{LspInput, LspOperation, LspRunResult, LspServerState};
use serde_json::{Value, json};

use super::{Refusal, Session, read_text};
use crate::lsp::Instance;
use crate::tool_io::ToolIo;
use crate::tool_io::policy::ReadDeny;

/// Settle time after a server's last progress before it counts as ready.
const SETTLE: Duration = Duration::from_millis(500);

/// A position the call points at.
pub(super) struct Pointed {
    pub instance: Arc<Instance>,
    pub client: Client,
    pub text: String,
    pub file: std::path::PathBuf,
    pub position: Position,
    pub line: u32,
    pub column: u32,
}

impl ToolIo {
    /// Runs a read operation.
    pub(super) async fn lsp_query(
        &self,
        session: &Session,
        input: &LspInput,
    ) -> Result<LspRunResult, Refusal> {
        let render = Render::new(session, session.deny.as_ref());
        let text = match input.operation {
            LspOperation::Status => return Ok(ok(status_text(&self.lsp.status(&session.root)))),
            LspOperation::DocumentSymbols => self.document_symbols(session, input, &render).await?,
            LspOperation::WorkspaceSymbols => {
                self.workspace_symbols(session, input, &render).await?
            }
            LspOperation::Diagnostics => self.file_diagnostics(session, input, &render).await?,
            LspOperation::CodeActions => {
                let at = self.pointed(session, input, false).await?;
                let actions = code_actions(&at, self.lsp.limits().request).await?;
                list_actions(&actions, &at)
            }
            LspOperation::Hover => self.hover(session, input).await?,
            LspOperation::IncomingCalls | LspOperation::OutgoingCalls => {
                self.calls(session, input, &render).await?
            }
            _ => self.navigate(session, input, &render).await?,
        };
        Ok(ok(text))
    }

    /// The file, server and position a call points at.
    pub(super) async fn pointed(
        &self,
        session: &Session,
        input: &LspInput,
        cross_file: bool,
    ) -> Result<Pointed, Refusal> {
        let file = self.lsp_file(session, input.path.as_deref())?;
        let (instance, client, text) = self.lsp_open(session, &file).await?;
        let line = input.line.map(|l| u32::try_from(l).unwrap_or(u32::MAX));
        let column = input
            .character
            .map(|c| u32::try_from(c).unwrap_or(u32::MAX));
        let target =
            locate::target(&text, line, input.symbol.as_deref(), column).map_err(Refusal)?;
        let position = LineIndex::new(&text).position(target.offset, client.encoding());
        let wait = if cross_file {
            self.lsp.limits().ready
        } else {
            Duration::from_secs(10)
        };
        client.wait_idle(SETTLE, wait).await;
        Ok(Pointed {
            instance,
            client,
            text,
            file,
            position,
            line: target.line,
            column: target.column,
        })
    }

    async fn navigate(
        &self,
        session: &Session,
        input: &LspInput,
        render: &Render<'_>,
    ) -> Result<String, Refusal> {
        let (method, noun) = match input.operation {
            LspOperation::Definition => ("textDocument/definition", "definition"),
            LspOperation::TypeDefinition => ("textDocument/typeDefinition", "type definition"),
            LspOperation::Implementation => ("textDocument/implementation", "implementation"),
            _ => ("textDocument/references", "reference"),
        };
        let at = self.pointed(session, input, true).await?;
        require(&at, method)?;
        let mut params = at_params(&at);
        if method == "textDocument/references" {
            params["context"] = json!({ "includeDeclaration": true });
        }
        let timeout = self.lsp.limits().request;
        let mut value = request(&at.client, method, params.clone(), timeout).await?;
        // A server that answered before it finished loading answers again once it has.
        if present::locations(&value).is_empty() && at.client.busy().is_some() {
            at.client.wait_idle(SETTLE, self.lsp.limits().ready).await;
            value = request(&at.client, method, params, timeout).await?;
        }
        let (shown, hidden) = render.allowed(present::locations(&value));
        let subject = subject(input, &at);
        let mut out = if shown.is_empty() {
            format!("No {noun} found for {subject}.")
        } else {
            let plural = if shown.len() == 1 { "" } else { "s" };
            let files = present::file_count(&shown);
            let in_files = if files > 1 {
                format!(" in {files} files")
            } else {
                String::new()
            };
            format!(
                "{} {noun}{plural}{in_files} for {subject}:\n{}",
                shown.len(),
                render.present(&at.client, |ctx| present::location_list(&shown, ctx))
            )
        };
        notes(&mut out, &at, hidden);
        Ok(out.trim_end().to_owned())
    }

    async fn hover(&self, session: &Session, input: &LspInput) -> Result<String, Refusal> {
        let at = self.pointed(session, input, false).await?;
        require(&at, "textDocument/hover")?;
        let value = request(
            &at.client,
            "textDocument/hover",
            at_params(&at),
            self.lsp.limits().request,
        )
        .await?;
        let text = present::hover(&value);
        let mut out = if text.is_empty() {
            format!("No type or documentation at {}.", subject(input, &at))
        } else {
            text
        };
        notes(&mut out, &at, 0);
        Ok(out)
    }

    async fn calls(
        &self,
        session: &Session,
        input: &LspInput,
        render: &Render<'_>,
    ) -> Result<String, Refusal> {
        let at = self.pointed(session, input, true).await?;
        require(&at, "textDocument/prepareCallHierarchy")?;
        let timeout = self.lsp.limits().request;
        let items = request(
            &at.client,
            "textDocument/prepareCallHierarchy",
            at_params(&at),
            timeout,
        )
        .await?;
        let Some(item) = items.as_array().and_then(|a| a.first()).cloned() else {
            return Ok(format!(
                "{} is not a function the server can follow.",
                subject(input, &at)
            ));
        };
        let (method, member, noun) = if input.operation == LspOperation::IncomingCalls {
            ("callHierarchy/incomingCalls", "from", "callers")
        } else {
            ("callHierarchy/outgoingCalls", "to", "callees")
        };
        let value = request(&at.client, method, json!({ "item": item }), timeout).await?;
        let (text, count) = render.present(&at.client, |ctx| present::calls(&value, member, ctx));
        let mut out = if count == 0 {
            format!("No {noun} found for {}.", subject(input, &at))
        } else {
            format!("{count} {noun} of {}:\n{text}", subject(input, &at))
        };
        notes(&mut out, &at, 0);
        Ok(out.trim_end().to_owned())
    }

    async fn document_symbols(
        &self,
        session: &Session,
        input: &LspInput,
        render: &Render<'_>,
    ) -> Result<String, Refusal> {
        let file = self.lsp_file(session, input.path.as_deref())?;
        let (_instance, client, _text) = self.lsp_open(session, &file).await?;
        if !client.supports("textDocument/documentSymbol") {
            return Err("The language server does not list document symbols.".into());
        }
        client.wait_idle(SETTLE, Duration::from_secs(10)).await;
        let params = json!({ "textDocument": { "uri": uri::from_path(&file) } });
        let value = request(
            &client,
            "textDocument/documentSymbol",
            params,
            self.lsp.limits().request,
        )
        .await?;
        let outline = render.present(&client, |ctx| present::outline(&value, &file, ctx));
        Ok(if outline.is_empty() {
            format!("{} has no symbols.", render.label(&file))
        } else {
            format!(
                "Symbols of {}:\n{}",
                render.label(&file),
                outline.trim_end()
            )
        })
    }

    async fn workspace_symbols(
        &self,
        session: &Session,
        input: &LspInput,
        render: &Render<'_>,
    ) -> Result<String, Refusal> {
        let query = input
            .query
            .as_deref()
            .map(str::trim)
            .filter(|q| !q.is_empty())
            .ok_or("`query` is required for workspaceSymbols")?;
        let client = match input.path.as_deref() {
            Some(path) => {
                let file = self.lsp_file(session, Some(path))?;
                self.lsp_open(session, &file).await?.1
            }
            None => self
                .lsp
                .of_workspace(&session.root)
                .iter()
                .find_map(|i| i.client())
                .ok_or("Give `path`: any file of the project whose symbols to search (it chooses the language server).")?,
        };
        if !client.supports("workspace/symbol") {
            return Err("The language server does not search workspace symbols.".into());
        }
        client.wait_idle(SETTLE, self.lsp.limits().ready).await;
        let value = request(
            &client,
            "workspace/symbol",
            json!({ "query": query }),
            self.lsp.limits().request,
        )
        .await?;
        let filtered = filter_symbols(value, render);
        let (text, count) =
            render.present(&client, |ctx| present::workspace_symbols(&filtered, ctx));
        Ok(if count == 0 {
            format!("No symbols match `{query}`.")
        } else {
            format!("{count} symbols match `{query}`:\n{}", text.trim_end())
        })
    }

    async fn file_diagnostics(
        &self,
        session: &Session,
        input: &LspInput,
        render: &Render<'_>,
    ) -> Result<String, Refusal> {
        let file = self.lsp_file(session, input.path.as_deref())?;
        let (instance, client, text) = self.lsp_open(session, &file).await?;
        client.wait_idle(SETTLE, self.lsp.limits().ready).await;
        let mut items =
            fresh_diagnostics(&instance, &client, &file, &text, Duration::from_secs(10))
                .await
                .ok_or_else(|| {
                    format!(
                        "{} did not report diagnostics for {} in time; try again shortly.",
                        instance.spec.name,
                        render.label(&file)
                    )
                })?;
        // A `.vue` file answered by the TypeScript companion: the Vue server adds the
        // template's own problems.
        if instance.spec.id == TYPESCRIPT_VUE
            && let Some(vue) = self.lsp.covering(&file).into_iter().find(|i| {
                i.spec.id == VUE && i.spec.language_for(&file.to_string_lossy()).is_some()
            })
            && let Some(vue_client) = vue.client()
            && let Some(more) =
                fresh_diagnostics(&vue, &vue_client, &file, &text, Duration::from_secs(5)).await
        {
            items.extend(more);
        }
        let (errors, warnings, others) = present::counts(&items);
        let mut out = if items.is_empty() {
            format!(
                "{} reports no problems in {}.",
                instance.spec.name,
                render.label(&file)
            )
        } else {
            format!(
                "{}: {errors} errors, {warnings} warnings, {others} other\n{}",
                render.label(&file),
                render.present(&client, |ctx| present::diagnostics(&items, &file, ctx))
            )
        };
        if let Some(work) = client.busy() {
            let _ = write!(
                out,
                "\n(The server is still {work}; the list may be incomplete.)"
            );
        }
        Ok(out.trim_end().to_owned())
    }
}

fn ok(text: String) -> LspRunResult {
    LspRunResult {
        text,
        is_error: false,
        changes: Vec::new(),
    }
}

fn require(at: &Pointed, method: &str) -> Result<(), Refusal> {
    if at.client.supports(method) {
        Ok(())
    } else {
        Err(format!("{} does not support {method}.", at.instance.spec.name).into())
    }
}

pub(super) fn at_params(at: &Pointed) -> Value {
    json!({ "textDocument": { "uri": uri::from_path(&at.file) }, "position": at.position.to_json() })
}

fn subject(input: &LspInput, at: &Pointed) -> String {
    let file = at
        .file
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    match input.symbol.as_deref() {
        Some(symbol) => format!("`{symbol}` ({file}:{}:{})", at.line, at.column),
        None => format!("{file}:{}:{}", at.line, at.column),
    }
}

fn notes(out: &mut String, at: &Pointed, hidden: usize) {
    if hidden > 0 {
        let _ = write!(
            out,
            "\n({hidden} locations in files the permission rules hide are left out.)"
        );
    }
    if let Some(work) = at.client.busy() {
        let _ = write!(
            out,
            "\n(The server is still {work}; results may be incomplete.)"
        );
    }
}

/// Sends a request, retrying once when the server cancelled it because content changed.
pub(super) async fn request(
    client: &Client,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value, Refusal> {
    match client.request(method, params.clone(), timeout).await {
        Err(error) if error.retryable() && !matches!(error, piarc_lsp::Error::Exited { .. }) => {
            tokio::time::sleep(Duration::from_millis(300)).await;
            client
                .request(method, params, timeout)
                .await
                .map_err(|e| failure(client, &e))
        }
        other => other.map_err(|e| failure(client, &e)),
    }
}

fn failure(client: &Client, error: &piarc_lsp::Error) -> Refusal {
    match error {
        piarc_lsp::Error::Timeout { .. } => Refusal(format!(
            "The language server did not answer in time{}. Try again in a moment.",
            client
                .busy()
                .map(|w| format!(" (it is {w})"))
                .unwrap_or_default()
        )),
        other => Refusal(format!("The language server failed: {other}")),
    }
}

/// Diagnostics of `path` for its current text: pulled when the server supports it, otherwise
/// the first publish after the text last changed (at once when it carries the document's
/// version, otherwise once settled). `None` when the server did not report within `budget`.
pub(super) async fn fresh_diagnostics(
    instance: &Instance,
    client: &Client,
    path: &Path,
    text: &str,
    budget: Duration,
) -> Option<Vec<Value>> {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let language = instance
        .spec
        .language_for(&name)
        .unwrap_or("plaintext")
        .to_owned();
    client.sync(path, &language, text);
    if client.supports("textDocument/diagnostic") {
        return client.pull_diagnostics(path, budget).await.ok().flatten();
    }
    let doc = client.document(path)?;
    if let Some(published) = client.published(path)
        && published.seq > doc.changed_seq
    {
        return Some(published.items);
    }
    client
        .wait_published(
            path,
            doc.changed_seq,
            Some(doc.version),
            Duration::from_millis(400),
            budget,
        )
        .await
        .map(|p| p.items)
}

/// What rendering may show: labels relative to the file root, lines of readable files.
pub(super) struct Render<'a> {
    session: &'a Session,
    deny: Option<&'a ReadDeny>,
    cache: std::sync::Mutex<HashMap<String, Option<Arc<str>>>>,
}

impl<'a> Render<'a> {
    pub fn new(session: &'a Session, deny: Option<&'a ReadDeny>) -> Self {
        Self {
            session,
            deny,
            cache: std::sync::Mutex::default(),
        }
    }

    pub fn label(&self, path: &Path) -> String {
        self.session.io.scope.label(path)
    }

    fn denied(&self, path: &Path) -> bool {
        self.deny.is_some_and(|d| d.denies(path))
    }

    fn inside(&self, path: &Path) -> bool {
        let root = uri::key(&self.session.root);
        uri::key(path).starts_with(&format!("{}/", root.trim_end_matches('/')))
    }

    /// The locations the session may see, and how many were left out.
    pub fn allowed(&self, locs: Vec<Location>) -> (Vec<Location>, usize) {
        let total = locs.len();
        let shown: Vec<Location> = locs.into_iter().filter(|l| !self.denied(&l.path)).collect();
        let hidden = total - shown.len();
        (shown, hidden)
    }

    fn text(&self, path: &Path) -> Option<Arc<str>> {
        if self.denied(path) || !self.inside(path) {
            return None;
        }
        self.cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .entry(uri::key(path))
            .or_insert_with(|| read_text(&self.session.io, path).map(Arc::from))
            .clone()
    }

    /// Runs `f` with a [`present::Context`] for `client`'s positions.
    pub fn present<T>(&self, client: &Client, f: impl FnOnce(&present::Context<'_>) -> T) -> T {
        let label = |p: &Path| self.label(p);
        let text = |p: &Path| self.text(p);
        f(&present::Context {
            label: &label,
            text: &text,
            encoding: client.encoding(),
        })
    }
}

fn filter_symbols(value: Value, render: &Render<'_>) -> Value {
    match value {
        Value::Array(items) => Value::Array(
            items
                .into_iter()
                .filter(|item| {
                    present::locations(item.get("location").unwrap_or(&Value::Null))
                        .first()
                        .is_none_or(|l| !render.denied(&l.path))
                })
                .collect(),
        ),
        other => other,
    }
}

/// The code actions at the pointed line, with the diagnostics on it as context.
pub(super) async fn code_actions(at: &Pointed, timeout: Duration) -> Result<Vec<Value>, Refusal> {
    require(at, "textDocument/codeAction")?;
    let index = LineIndex::new(&at.text);
    let line0 = at.line.saturating_sub(1) as usize;
    let (start, end) = index.span(line0).unwrap_or((0, 0));
    let enc = at.client.encoding();
    let range = Range {
        start: index.position(start, enc),
        end: index.position(end, enc),
    };
    let diagnostics: Vec<Value> = at
        .client
        .published(&at.file)
        .map(|p| p.items)
        .unwrap_or_default()
        .into_iter()
        .filter(|d| {
            Range::from_json(d.get("range").unwrap_or(&Value::Null))
                .is_some_and(|r| r.start.line <= range.end.line && r.end.line >= range.start.line)
        })
        .collect();
    let base = json!({
        "textDocument": { "uri": uri::from_path(&at.file) },
        "range": range.to_json(),
        "context": { "diagnostics": diagnostics, "triggerKind": 1 }
    });
    let mut actions =
        match request(&at.client, "textDocument/codeAction", base.clone(), timeout).await? {
            Value::Array(items) => items,
            _ => Vec::new(),
        };
    // Some servers offer source actions (organize imports, fix all) only when asked for them.
    let mut source = base;
    source["context"]["only"] = json!(["source"]);
    if let Ok(Value::Array(extra)) = at
        .client
        .request("textDocument/codeAction", source, timeout)
        .await
    {
        for action in extra {
            let title = action.get("title").cloned();
            if !actions.iter().any(|a| a.get("title") == title.as_ref()) {
                actions.push(action);
            }
        }
    }
    Ok(actions)
}

fn list_actions(actions: &[Value], at: &Pointed) -> String {
    if actions.is_empty() {
        return format!("No code actions at line {}.", at.line);
    }
    let mut out = format!(
        "{} code actions at line {} (apply one with applyCodeAction and its title or number):\n",
        actions.len(),
        at.line
    );
    for (i, action) in actions.iter().enumerate() {
        let title = action.get("title").and_then(Value::as_str).unwrap_or("?");
        let kind = action
            .get("kind")
            .and_then(Value::as_str)
            .map(|k| format!("[{k}] "))
            .unwrap_or_default();
        let preferred = if action.get("isPreferred").and_then(Value::as_bool) == Some(true) {
            " (preferred)"
        } else {
            ""
        };
        let disabled = action
            .pointer("/disabled/reason")
            .and_then(Value::as_str)
            .map(|r| format!(" (unavailable: {r})"))
            .unwrap_or_default();
        let _ = writeln!(out, "{}. {kind}{title}{preferred}{disabled}", i + 1);
    }
    out.trim_end().to_owned()
}

fn status_text(status: &piarc_protocol::lsp::LspWorkspaceStatus) -> String {
    if status.servers.is_empty() {
        return "No language server applies to this workspace.".into();
    }
    let mut out = String::from("Language servers for this workspace:\n");
    for s in &status.servers {
        let state = match s.state {
            LspServerState::Idle => "installed, starts on first use",
            LspServerState::Starting => "starting",
            LspServerState::Indexing => "indexing",
            LspServerState::Ready => "ready",
            LspServerState::Failed => "failed",
            LspServerState::Missing => "not installed",
            LspServerState::Disabled => "turned off",
            LspServerState::Untrusted => "waiting for the project to be trusted",
        };
        let _ = write!(out, "- {} ({}): {state}", s.name, s.languages.join(", "));
        if let Some(detail) = &s.detail {
            let _ = write!(out, " — {detail}");
        }
        if !s.roots.is_empty() {
            let _ = write!(out, " [projects: {}]", s.roots.join(", "));
        }
        out.push('\n');
    }
    out.trim_end().to_owned()
}
