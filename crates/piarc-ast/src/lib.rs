//! piarc-ast: structural code search and rewriting for the `AstGrep` and `AstEdit` tools
//! (ADR-0149).
//!
//! # Responsibilities
//!
//! - The supported languages ([`Lang`]): their tree-sitter grammars, file extensions and names,
//!   and which files a `lang` option selects ([`Selection`]). Vue single-file components are
//!   searched in their `<script>` blocks.
//! - Patterns ([`Query`]): code of the file's language with metavariables (`$NAME` one node,
//!   `$$$NAME` several, `$_` and `$$$` without capturing), matched by ast-grep on the syntax
//!   tree, so text in comments and strings never matches code. Patterns are checked before
//!   use: they must parse, be one node (or name one with a `selector`) and not be a bare
//!   metavariable; a rewrite template may use only the pattern's captures.
//! - Searching one file's text ([`search()`]): matches with positions and captures, and the
//!   file's first syntax error.
//! - Rewriting one file's text ([`rewrite()`]): outer matches replaced, nested ones counted,
//!   files with syntax errors refused, the result parsed again before it is returned.
//!
//! # Not responsible for
//!
//! - Finding, reading and writing files, encodings, permissions, approval, checkpoints and
//!   results for the model (Core: `piarc-fs` and `tool_io::ast`); everything here works on
//!   decoded text without a byte order mark.
//!
//! # Allowed workspace dependencies
//!
//! None: this is pure text processing over third-party parsers. `piarc-core` composes it with
//! the file operations. The authoritative rules are in `crates/deps-rules.json`, enforced by
//! `scripts/ci/check-crate-deps.mjs` (architecture section 7.1).

mod lang;
mod query;
mod rewrite;
mod search;
mod syntax;
mod text;
mod vue;

pub use lang::{FileKind, Lang, Selection};
pub use query::Query;
pub use rewrite::{Replacement, RewriteError, Rewritten, rewrite};
pub use search::{Capture, FileSearch, Match, search};
