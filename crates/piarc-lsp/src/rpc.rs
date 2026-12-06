//! The base protocol: `Content-Length` framed JSON-RPC 2.0 messages over a byte stream.

use serde_json::{Value, json};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt};

use crate::error::{Error, Result};

/// The largest message body read; a server sending more is treated as broken.
pub const MAX_MESSAGE_BYTES: usize = 64 * 1024 * 1024;

/// The longest header line accepted.
const MAX_HEADER_LINE: usize = 8 * 1024;

/// Encodes one message with its header.
#[must_use]
pub fn encode(message: &Value) -> Vec<u8> {
    let body = message.to_string();
    let mut out = format!("Content-Length: {}\r\n\r\n", body.len()).into_bytes();
    out.extend_from_slice(body.as_bytes());
    out
}

/// Reads one message; `None` at the end of the stream between messages.
///
/// # Errors
///
/// [`Error::Protocol`] for a missing or invalid `Content-Length`, an oversized body or a body
/// that is not JSON; [`Error::Io`] for read errors and an end of stream inside a message.
pub async fn read_message<R: AsyncBufRead + Unpin>(reader: &mut R) -> Result<Option<Value>> {
    let mut length: Option<usize> = None;
    let mut line = Vec::new();
    let mut first = true;
    loop {
        line.clear();
        let read = (&mut *reader)
            .take(MAX_HEADER_LINE as u64)
            .read_until(b'\n', &mut line)
            .await?;
        if read == 0 {
            if first {
                return Ok(None);
            }
            return Err(Error::Io(std::io::ErrorKind::UnexpectedEof.into()));
        }
        first = false;
        if line.last() != Some(&b'\n') {
            return Err(Error::Protocol("header line too long".into()));
        }
        let text = String::from_utf8_lossy(&line);
        let text = text.trim_end_matches(['\r', '\n']);
        if text.is_empty() {
            if length.is_none() {
                // Some servers print a stray blank line; keep reading headers.
                continue;
            }
            break;
        }
        if let Some((name, value)) = text.split_once(':')
            && name.trim().eq_ignore_ascii_case("content-length")
        {
            let parsed = value
                .trim()
                .parse::<usize>()
                .map_err(|_| Error::Protocol(format!("invalid Content-Length {value:?}")))?;
            length = Some(parsed);
        }
    }
    let length = length.ok_or_else(|| Error::Protocol("missing Content-Length".into()))?;
    if length > MAX_MESSAGE_BYTES {
        return Err(Error::Protocol(format!(
            "message of {length} bytes is too large"
        )));
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).await?;
    serde_json::from_slice(&body)
        .map(Some)
        .map_err(|e| Error::Protocol(format!("invalid JSON body: {e}")))
}

/// A message from the server, classified.
#[derive(Debug, Clone, PartialEq)]
pub enum Incoming {
    /// The answer to one of the client's requests.
    Response {
        /// The client's request id.
        id: i64,
        /// The result, or the error's code and message.
        outcome: Result<Value, (i64, String)>,
    },
    /// A request the client must answer.
    Request {
        /// The server's id, echoed in the answer (a number or a string).
        id: Value,
        /// The method.
        method: String,
        /// The parameters (`null` when absent).
        params: Value,
    },
    /// A notification.
    Notification {
        /// The method.
        method: String,
        /// The parameters (`null` when absent).
        params: Value,
    },
}

/// Classifies a message. A message with a `method` is the server's even when its id collides
/// with one of the client's pending requests.
///
/// # Errors
///
/// [`Error::Protocol`] for a message that is none of the three.
pub fn classify(mut message: Value) -> Result<Incoming> {
    let method = message
        .get("method")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let params = message
        .get_mut("params")
        .map(Value::take)
        .unwrap_or(Value::Null);
    match (method, message.get("id").cloned()) {
        (Some(method), Some(id)) if !id.is_null() => Ok(Incoming::Request { id, method, params }),
        (Some(method), _) => Ok(Incoming::Notification { method, params }),
        (None, Some(id)) => {
            let id = id
                .as_i64()
                .ok_or_else(|| Error::Protocol(format!("response with a foreign id {id}")))?;
            let outcome = match message.get_mut("error") {
                Some(error) if !error.is_null() => Err((
                    error.get("code").and_then(Value::as_i64).unwrap_or(0),
                    error
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                )),
                _ => Ok(message
                    .get_mut("result")
                    .map(Value::take)
                    .unwrap_or(Value::Null)),
            };
            Ok(Incoming::Response { id, outcome })
        }
        (None, None) => Err(Error::Protocol(
            "a message with neither method nor id".into(),
        )),
    }
}

/// A request.
#[must_use]
pub fn request(id: i64, method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
}

/// A notification.
#[must_use]
pub fn notification(method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "method": method, "params": params })
}

/// A successful answer to the server's request.
#[must_use]
pub fn reply(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

/// An error answer to the server's request.
#[must_use]
pub fn reply_error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn messages_round_trip_and_tolerate_extra_headers() {
        let mut bytes = encode(&json!({"jsonrpc":"2.0","id":1,"result":"é"}));
        bytes.extend_from_slice(
            b"Content-Type: application/vscode-jsonrpc; charset=utf-8\r\ncontent-length: 2\r\n\r\n{}",
        );
        let mut reader = tokio::io::BufReader::new(bytes.as_slice());
        let first = read_message(&mut reader).await.ok().flatten();
        assert_eq!(first, Some(json!({"jsonrpc":"2.0","id":1,"result":"é"})));
        let second = read_message(&mut reader).await.ok().flatten();
        assert_eq!(second, Some(json!({})));
        assert!(matches!(read_message(&mut reader).await, Ok(None)));
    }

    #[tokio::test]
    async fn broken_frames_are_errors() {
        for input in [
            &b"Content-Length: x\r\n\r\n{}"[..],
            &b"X-Other: 1\r\n\r\n{}"[..],
            &b"Content-Length: 5\r\n\r\n{}"[..],
            &b"Content-Length: 2\r\n\r\n{]"[..],
        ] {
            let mut reader = tokio::io::BufReader::new(input);
            assert!(read_message(&mut reader).await.is_err(), "{input:?}");
        }
    }

    #[test]
    fn classification_prefers_methods_over_ids() {
        let request = classify(
            json!({"jsonrpc":"2.0","id":3,"method":"workspace/configuration","params":{"items":[]}}),
        );
        assert!(
            matches!(request, Ok(Incoming::Request { ref method, .. }) if method == "workspace/configuration")
        );
        let response =
            classify(json!({"jsonrpc":"2.0","id":3,"error":{"code":-32601,"message":"nope"}}));
        assert_eq!(
            response.ok(),
            Some(Incoming::Response {
                id: 3,
                outcome: Err((-32601, "nope".into()))
            })
        );
        let note = classify(json!({"jsonrpc":"2.0","method":"$/progress"}));
        assert!(matches!(
            note,
            Ok(Incoming::Notification {
                params: Value::Null,
                ..
            })
        ));
    }
}
