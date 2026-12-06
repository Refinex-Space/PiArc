//! Structural search and rewriting (ADR-0149): `ast/search` answers an `AstGrep` call,
//! `ast/edit` an `AstEdit` call.
//!
//! - The files come from the session's scope like Grep's (inside the file root, ignore files
//!   honored, `Read` deny rules leave files out); they are parsed with `piarc-ast` in parallel
//!   and listed in path order, so pages are stable.
//! - A search with a `rewrite` is a preview: nothing is written, and its id names exactly that
//!   change (every file's content before and after), so `AstEdit` can refuse to write anything
//!   else.
//! - An edit is all or nothing: a scope that cannot be searched completely, a file whose
//!   matches sit in broken code, or a rewrite that does not parse refuses the whole edit. The
//!   planned files are decided like `Edit`s of them, shown together on one card when the user
//!   has to decide, written by Core against the hashes they were planned from (a file changed
//!   meanwhile stops the edit), and recorded in the turn's checkpoint (`edit.rs`).

mod edit;
mod render;
mod scan;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use piarc_ast::{Query, Selection};
use piarc_host::Peer;
use piarc_protocol::ErrorObject;
use piarc_protocol::ast::{AstGrepInput, AstRunParams, AstRunResult};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use super::{SessionIo, ToolIo, lock, to_value};

/// A failure explained to the model (the tool result, not a protocol error).
fn refused(text: impl Into<String>) -> AstRunResult {
    AstRunResult {
        text: text.into(),
        is_error: true,
        changes: Vec::new(),
    }
}

/// The parts of a call both tools share.
struct Target<'a> {
    pattern: &'a str,
    selector: Option<&'a str>,
    lang: Option<&'a str>,
    path: Option<&'a str>,
    glob: Option<&'a str>,
}

impl ToolIo {
    /// `ast/search`.
    pub(super) async fn ast_search(
        &self,
        p: AstRunParams,
        peer: &Peer,
    ) -> Result<Value, ErrorObject> {
        self.claim_native_tool("AstGrep", &p.session_id, &p.tool_call_id, &p.input, peer)?;
        let input: AstGrepInput = match serde_json::from_value(Value::Object(p.input.clone())) {
            Ok(input) => input,
            Err(error) => return to_value(&refused(format!("Invalid AstGrep input: {error}"))),
        };
        let target = Target {
            pattern: &input.pattern,
            selector: input.selector.as_deref(),
            lang: input.lang.as_deref(),
            path: input.path.as_deref(),
            glob: input.glob.as_deref(),
        };
        let rewrite = input.rewrite.as_deref().map(Arc::from);
        let scan = match self.ast_scan(&p, &target, rewrite, peer).await? {
            Ok(scan) => scan,
            Err(text) => return to_value(&refused(text)),
        };
        let page = render::Page::new(input.offset, input.limit);
        let (text, empty) = if input.rewrite.is_some() {
            let id = change_id(&scan);
            let (count, ..) = render::rewrite_counts(&scan);
            (render::preview(&scan, page, id.as_deref()), count == 0)
        } else {
            (render::search(&scan, page), scan.match_count() == 0)
        };
        to_value(&AstRunResult {
            text,
            // A pattern no searched language could compile is a mistake to fix, not an answer.
            is_error: empty && !scan.not_compiled.is_empty(),
            changes: Vec::new(),
        })
    }

    /// Scans the call's scope (searching, or rewriting with `rewrite`) on the blocking pool;
    /// the turn's interruption or a lost connection stops it at the next file.
    async fn ast_scan(
        &self,
        p: &AstRunParams,
        target: &Target<'_>,
        rewrite: Option<Arc<str>>,
        peer: &Peer,
    ) -> Result<Result<scan::Scan, String>, ErrorObject> {
        let io = self.session(&p.session_id)?;
        let deny = self.read_deny(&io).await?;
        let query = match Query::new(target.pattern, target.selector) {
            Ok(query) => Arc::new(query),
            Err(text) => return Ok(Err(text)),
        };
        let selection = match Selection::parse(target.lang) {
            Ok(selection) => selection,
            Err(text) => return Ok(Err(text)),
        };
        let requested = match scope_path(&io, target.path) {
            Ok(path) => path,
            Err(text) => return Ok(Err(text)),
        };
        let cancel = Arc::new(AtomicBool::new(false));
        let spec = scan::Spec {
            query,
            selection,
            rewrite,
            limits: scan::LIMITS,
            cancel: Arc::clone(&cancel),
        };
        let key = format!("ast:{}", p.tool_call_id);
        let token = CancellationToken::new();
        lock(&io.running).insert(key.clone(), token.clone());
        let glob = target.glob.map(str::to_owned);
        let session = Arc::clone(&io);
        let mut handle = tokio::task::spawn_blocking(move || {
            scan::run(&session, &requested, glob.as_deref(), deny.as_ref(), &spec)
        });
        let joined = tokio::select! {
            joined = &mut handle => joined,
            () = token.cancelled() => {
                cancel.store(true, Ordering::Relaxed);
                handle.await
            }
            () = peer.closed() => {
                cancel.store(true, Ordering::Relaxed);
                handle.await
            }
        };
        lock(&io.running).remove(&key);
        Ok(joined.unwrap_or_else(|e| Err(format!("The search failed: {e}"))))
    }
}

/// The searched path: inside the workspace (structural tools work on the workspace's code),
/// relative to the working directory; the working directory when none is given.
fn scope_path(io: &SessionIo, raw: Option<&str>) -> Result<String, String> {
    let raw = raw.map(str::trim).filter(|r| !r.is_empty()).unwrap_or(".");
    let located = io.scope.locate(raw).map_err(|e| e.to_string())?;
    let shown = piarc_fs::display(&located);
    match io.scope.check(&shown, piarc_fs::Access::Read) {
        Ok(_) => Ok(shown),
        Err(piarc_fs::Error::NeedsApproval { .. }) => Err(format!(
            "{raw} is outside the workspace; AstGrep and AstEdit work on the workspace's files."
        )),
        Err(e) => Err(e.to_string()),
    }
}

/// The id of a rewrite: a hash of every changed file's path and its content before and after,
/// in path order. `None` when nothing would change.
fn change_id(scan: &scan::Scan) -> Option<String> {
    let mut material = Vec::new();
    for file in &scan.files {
        let (Some(original), Some(Ok(rewritten))) = (&file.original, &file.rewrite) else {
            continue;
        };
        material.extend_from_slice(file.label.as_bytes());
        material.push(0);
        material.extend_from_slice(&piarc_checkpoint::hash_of(&original.bytes));
        material.extend_from_slice(&piarc_checkpoint::hash_of(rewritten.text.as_bytes()));
    }
    if material.is_empty() {
        return None;
    }
    let digest = piarc_checkpoint::hash_of(&material);
    Some(digest.iter().take(6).map(|b| format!("{b:02x}")).collect())
}
