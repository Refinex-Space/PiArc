//! In-memory production grants and local, expiring results. Neither survives a restart.
use super::{Resource, Result, Target, denied};
use base64::Engine;
use serde_json::Value;
use std::time::Duration;
use zeroize::Zeroizing;

/// A short-lived production window is bound to exactly the reviewed target and revision.
#[derive(Default)]
pub(crate) struct ResourceAccess {
    pub(super) windows: std::collections::HashMap<String, (Target, i64, std::time::Instant)>,
    results: std::collections::VecDeque<LocalResult>,
}

pub(super) struct LocalResult {
    session: String,
    binding: i64,
    pub(super) operation: String,
    target: Target,
    resource: String,
    revision: i64,
    pub(super) expires: std::time::Instant,
    pub(super) content: Zeroizing<String>,
}
impl ResourceAccess {
    pub(in crate::sessions) fn capture(
        &mut self,
        target: &Target,
        resource: &Resource,
        id: &str,
        content: &Value,
        session: &str,
        binding: i64,
    ) -> Result<()> {
        let text =
            Zeroizing::new(serde_json::to_string(content).map_err(|_| denied("invalidResult"))?);
        if text.len() > 1024 * 1024 {
            return Err(denied("ResultLimitExceeded"));
        }
        self.results.retain(|entry| {
            entry.resource != resource.id && entry.expires > std::time::Instant::now()
        });
        if self.results.len() >= 8 {
            self.results.pop_front();
        }
        self.results.push_back(LocalResult {
            session: session.to_owned(),
            binding,
            target: target.clone(),
            resource: resource.id.clone(),
            revision: resource.revision,
            operation: id.to_owned(),
            expires: std::time::Instant::now() + Duration::from_secs(600),
            content: text,
        });
        Ok(())
    }
    pub(super) fn latest(&self, target: &Target, r: &Resource) -> Option<&LocalResult> {
        self.results.iter().find(|e| {
            e.target == *target
                && e.resource == r.id
                && e.revision == r.revision
                && r.fields.enabled
                && r.fields.agent_access
                && e.expires > std::time::Instant::now()
        })
    }
    pub(in crate::sessions) fn has_evidence(
        &self,
        target: &Target,
        r: &Resource,
        session: &str,
        binding: i64,
        operation: &str,
    ) -> bool {
        self.latest(target, r).is_some_and(|e| {
            e.session == session && e.binding == binding && e.operation == operation
        })
    }
    pub(in crate::sessions) fn analysis_rows(
        &self,
        target: &Target,
        r: &Resource,
        session: &str,
        binding: i64,
        op: &Value,
    ) -> Result<Vec<Value>> {
        let e = self
            .latest(target, r)
            .filter(|e| {
                Some(e.operation.as_str()) == op["operationId"].as_str()
                    && e.session == session
                    && e.binding == binding
            })
            .ok_or_else(|| denied("ResultExpired"))?;
        let evidence: Value =
            serde_json::from_str(&e.content).map_err(|_| denied("invalidResult"))?;
        let fields = op["fields"]
            .as_array()
            .filter(|f| !f.is_empty() && f.len() <= 32)
            .ok_or_else(|| denied("ScopeDenied"))?;
        let limit = op["limit"]
            .as_u64()
            .filter(|n| (1..=100).contains(n))
            .ok_or_else(|| denied("ScopeDenied"))?;
        if !matches!(r.kind.as_str(), "mysql" | "oracle") {
            return object_fields(&r.kind, evidence, fields, limit as usize);
        }
        let columns = evidence["columns"]
            .as_array()
            .ok_or_else(|| denied("invalidResult"))?;
        let indexes = fields
            .iter()
            .map(|f| {
                columns
                    .iter()
                    .position(|col| col == f)
                    .ok_or_else(|| denied("ScopeDenied"))
            })
            .collect::<Result<Vec<_>>>()?;
        evidence["rows"]
            .as_array()
            .ok_or_else(|| denied("invalidResult"))?
            .iter()
            .take(limit as usize)
            .map(|r| {
                let mut row = serde_json::Map::new();
                for (field, i) in fields.iter().zip(&indexes) {
                    row.insert(
                        field
                            .as_str()
                            .ok_or_else(|| denied("invalidRequest"))?
                            .to_owned(),
                        r.get(*i).ok_or_else(|| denied("invalidResult"))?.clone(),
                    );
                }
                Ok(Value::Object(row))
            })
            .collect()
    }
    pub(in crate::sessions) fn copy_value(
        &self,
        target: &Target,
        r: &Resource,
        session: &str,
        binding: i64,
        source: &piarc_protocol::environment::EvidenceSource,
    ) -> Result<Value> {
        let e = self
            .latest(target, r)
            .filter(|e| {
                e.operation == source.operation_id && e.session == session && e.binding == binding
            })
            .ok_or_else(|| denied("ResultExpired"))?;
        let value: Value = serde_json::from_str(&e.content).map_err(|_| denied("invalidResult"))?;
        match (r.kind.as_str(), source.row, &source.field) {
            ("mysql" | "oracle", Some(row), Some(field)) => {
                let col = value["columns"]
                    .as_array()
                    .and_then(|v| v.iter().position(|c| c == field))
                    .ok_or_else(|| denied("ScopeDenied"))?;
                let cell = value["rows"]
                    .get(row as usize)
                    .and_then(|v| v.get(col))
                    .ok_or_else(|| denied("ScopeDenied"))?;
                if cell.is_array() || cell.is_object() {
                    return Err(denied("ScopeDenied"));
                }
                Ok(cell.clone())
            }
            ("redis", None, None) if value["encoding"] == "base64" => {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(
                        value["value"]
                            .as_str()
                            .ok_or_else(|| denied("invalidResult"))?,
                    )
                    .map_err(|_| denied("invalidResult"))?;
                Ok(Value::String(
                    String::from_utf8(bytes).map_err(|_| denied("UnsupportedOperation"))?,
                ))
            }
            ("http" | "elasticsearch" | "nacos", None, None) if value.is_string() => Ok(value),
            _ => Err(denied("ScopeDenied")),
        }
    }
    pub(in crate::sessions) fn active(
        &self,
        target: &Target,
        id: &str,
        revision: i64,
    ) -> Option<std::time::Instant> {
        self.windows
            .get(id)
            .filter(|(t, r, until)| {
                t == target && *r == revision && *until > std::time::Instant::now()
            })
            .map(|v| v.2)
    }
}

fn object_fields(
    kind: &str,
    evidence: Value,
    fields: &[Value],
    limit: usize,
) -> Result<Vec<Value>> {
    let value = if kind == "redis" {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(
                evidence["value"]
                    .as_str()
                    .ok_or_else(|| denied("invalidResult"))?,
            )
            .map_err(|_| denied("invalidResult"))?;
        Value::String(String::from_utf8(bytes).map_err(|_| denied("UnsupportedOperation"))?)
    } else if let Some(text) = evidence.as_str() {
        let parsed =
            serde_json::from_str::<Value>(text).unwrap_or_else(|_| Value::String(text.to_owned()));
        if kind == "elasticsearch" {
            parsed.get("_source").cloned().unwrap_or(parsed)
        } else {
            parsed
        }
    } else {
        evidence
    };
    let records = value
        .as_array()
        .map_or_else(|| std::slice::from_ref(&value), Vec::as_slice);
    records
        .iter()
        .take(limit)
        .map(|record| {
            let mut row = serde_json::Map::new();
            for f in fields {
                let name = f.as_str().ok_or_else(|| denied("ScopeDenied"))?;
                let cell = if record.is_object() {
                    record.get(name)
                } else if name == "value" {
                    Some(record)
                } else {
                    None
                };
                let cell = cell
                    .filter(|v| !v.is_object() && !v.is_array())
                    .ok_or_else(|| denied("ScopeDenied"))?;
                row.insert(name.to_owned(), cell.clone());
            }
            Ok(Value::Object(row))
        })
        .collect()
}
