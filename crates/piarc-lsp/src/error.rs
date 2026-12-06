//! The crate's errors: each has a machine-readable kind and whether retrying may help.

use std::time::Duration;

/// What went wrong talking to a language server.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// The server program could not be started.
    #[error("could not start {program}: {source}")]
    Spawn {
        /// The program, as configured.
        program: String,
        /// The operating system's error.
        source: std::io::Error,
    },
    /// The server exited (or its pipes closed) before answering.
    #[error("the language server exited{}{}", code_text(*.code), stderr_text(.stderr))]
    Exited {
        /// Its exit code, when known.
        code: Option<i32>,
        /// The last lines it wrote to stderr.
        stderr: String,
    },
    /// No answer in time.
    #[error("{method} did not answer within {} s", .after.as_secs())]
    Timeout {
        /// The request.
        method: String,
        /// How long the client waited.
        after: Duration,
    },
    /// The server answered with an error.
    #[error("{method}: {message} ({code})")]
    Response {
        /// The request.
        method: String,
        /// The JSON-RPC error code.
        code: i64,
        /// The server's message.
        message: String,
    },
    /// A message did not follow the protocol (framing, JSON, shape).
    #[error("protocol error: {0}")]
    Protocol(String),
    /// A position, range or edit does not fit the document.
    #[error("{0}")]
    Invalid(String),
    /// Writing to the server failed.
    #[error("could not write to the language server: {0}")]
    Io(#[from] std::io::Error),
}

/// The JSON-RPC error code for a request the server cancelled because the document changed.
pub const CONTENT_MODIFIED: i64 = -32801;
/// The JSON-RPC error code for a request the server cancelled.
pub const SERVER_CANCELLED: i64 = -32802;
/// The JSON-RPC error code for an unknown method.
pub const METHOD_NOT_FOUND: i64 = -32601;
/// The JSON-RPC error code for a request the server received before `initialize` finished.
pub const SERVER_NOT_INITIALIZED: i64 = -32002;

impl Error {
    /// The machine-readable kind.
    #[must_use]
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Spawn { .. } => "spawnFailed",
            Self::Exited { .. } => "serverExited",
            Self::Timeout { .. } => "timeout",
            Self::Response { code, .. } if *code == METHOD_NOT_FOUND => "unsupported",
            Self::Response { .. } => "serverError",
            Self::Protocol(_) => "protocolError",
            Self::Invalid(_) => "invalidParams",
            Self::Io(_) => "ioError",
        }
    }

    /// Whether the same request may succeed when sent again.
    #[must_use]
    pub fn retryable(&self) -> bool {
        match self {
            Self::Timeout { .. } | Self::Exited { .. } | Self::Io(_) => true,
            Self::Response { code, .. } => matches!(
                *code,
                CONTENT_MODIFIED | SERVER_CANCELLED | SERVER_NOT_INITIALIZED
            ),
            Self::Spawn { .. } | Self::Protocol(_) | Self::Invalid(_) => false,
        }
    }

    /// Whether the server does not implement the request.
    #[must_use]
    pub fn is_unsupported(&self) -> bool {
        matches!(self, Self::Response { code, .. } if *code == METHOD_NOT_FOUND)
    }
}

fn code_text(code: Option<i32>) -> String {
    code.map(|c| format!(" with code {c}")).unwrap_or_default()
}

fn stderr_text(stderr: &str) -> String {
    let stderr = stderr.trim();
    if stderr.is_empty() {
        String::new()
    } else {
        format!(": {stderr}")
    }
}

/// The crate's result type.
pub type Result<T, E = Error> = std::result::Result<T, E>;
