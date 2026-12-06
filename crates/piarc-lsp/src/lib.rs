//! piarc-lsp: the Language Server Protocol client behind the `LSP` tool's code intelligence.
//!
//! # Responsibilities
//!
//! - The base protocol ([`rpc`]): `Content-Length` framing and JSON-RPC message
//!   classification.
//! - One running server ([`client::Client`]): start through an injected `ProcessSpawner`, the
//!   `initialize` handshake (UTF-8 positions preferred), requests with timeouts and
//!   cancellation, answers to the server's requests (configuration, registrations, progress,
//!   workspace folders; edits are captured, never applied), full-text document sync,
//!   diagnostics (pushed and pulled), progress and health, graceful shutdown and kill.
//! - The server catalog ([`catalog`]): built-in servers for Rust, TypeScript and JavaScript,
//!   Vue, Python, Go, C and C++, and Java, with the user's overrides and additions.
//! - Project roots ([`roots`]): one instance per project inside the session's file root,
//!   multi-module builds at their top.
//! - Positions ([`position`], [`locate`]): the protocol's code units against the model's
//!   1-based lines, character columns and symbol names.
//! - Workspace edits ([`edit`]): reading `WorkspaceEdit` into ordered changes and applying text
//!   edits to a document's text.
//! - Answers for the model ([`present`]): compact, capped, workspace-relative text.
//! - Starting programs without a shell ([`launch`]): `PATH` lookup, npm's Windows wrappers run
//!   as Node scripts, jdtls started with Java.
//! - External change detection without watchers ([`sweep`]).
//!
//! # Not responsible for
//!
//! - Which servers run, for which workspace and session, trust, status events and restarts
//!   (`piarc-core`'s `lsp` module).
//! - Reading and writing files, permissions, approval, checkpoints, diffs and audit
//!   (`piarc-core` with `piarc-fs`, `piarc-policy`, `piarc-checkpoint`, `piarc-diff`). Edits are
//!   planned here on text; Core shows and writes them.
//! - Process trees (`piarc-exec`, injected through `piarc-ports`).
//!
//! # Allowed workspace dependencies
//!
//! The foundation crate `piarc-ports` (the `ProcessSpawner` port). Collaboration with other
//! feature crates goes through `piarc-core`. The authoritative rules are in
//! `crates/deps-rules.json`, enforced by `scripts/ci/check-crate-deps.mjs` (architecture
//! section 7.1).

pub mod catalog;
pub mod client;
pub mod edit;
mod error;
pub mod launch;
pub mod locate;
pub mod position;
pub mod present;
pub mod roots;
pub mod rpc;
pub mod sweep;
pub mod uri;

pub use catalog::{Catalog, ServerSpec};
pub use client::{Client, ClientConfig};
pub use error::{
    CONTENT_MODIFIED, Error, METHOD_NOT_FOUND, Result, SERVER_CANCELLED, SERVER_NOT_INITIALIZED,
};
pub use position::{Encoding, LineIndex, Position, Range};
