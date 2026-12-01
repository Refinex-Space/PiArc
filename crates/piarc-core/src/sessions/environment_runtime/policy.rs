//! Admission and model-visible output are declared together, before any submission.
use crate::error::Result;
use crate::sessions::environment_resources::{ResourceConfig, authentication_receipt};
use crate::sessions::environments::denied;
use serde_json::{Value, json};

enum Scope {
    Resource,
    Table,
    Object,
}
enum Release {
    Check,
    Schema,
    Rows,
    Count,
    WriteReceipt,
    Objects,
    ValueSummary,
    ObjectReceipt,
    KeyInfo,
    Search,
    Verdict,
}
pub(super) struct OperationPolicy {
    pub(super) write: bool,
    scope: Scope,
    release: Release,
}

pub(super) fn lookup(engine: &str, kind: &str) -> Result<OperationPolicy> {
    use Release::{
        Check, Count, KeyInfo, ObjectReceipt, Objects, Rows, Schema, Search, ValueSummary, Verdict,
        WriteReceipt,
    };
    use Scope::{Object, Resource, Table};
    let (write, scope, release) = match (engine, kind) {
        ("mysql" | "oracle" | "redis" | "elasticsearch" | "http" | "nacos", "check") => {
            (false, Resource, Check)
        }
        ("mysql" | "oracle" | "redis" | "elasticsearch" | "http" | "nacos", "analyze") => {
            (false, Resource, Verdict)
        }
        ("mysql" | "oracle", "tables") => (false, Resource, Schema),
        ("mysql" | "oracle", "columns" | "indexes") => (false, Table, Schema),
        ("mysql" | "oracle", "routines") => return Err(denied("ScopeDenied")),
        ("mysql" | "oracle", "select") => (false, Table, Rows),
        ("mysql" | "oracle", "count") => (false, Table, Count),
        ("mysql" | "oracle", "insert" | "update" | "delete") => (true, Table, WriteReceipt),
        ("redis" | "elasticsearch" | "http" | "nacos", "objects") => (false, Resource, Objects),
        ("redis" | "elasticsearch" | "http" | "nacos", "readObject") => {
            (false, Object, ValueSummary)
        }
        ("redis" | "elasticsearch" | "http" | "nacos", "putObject" | "removeObject") => {
            (true, Object, ObjectReceipt)
        }
        ("redis", "keyInfo") => (false, Object, KeyInfo),
        ("elasticsearch", "searchIndex") => (false, Object, Search),
        _ => return Err(denied("UnsupportedOperation")),
    };
    Ok(OperationPolicy {
        write,
        scope,
        release,
    })
}
impl OperationPolicy {
    pub(super) fn check_scope(&self, engine: &str, op: &Value, cfg: &ResourceConfig) -> Result<()> {
        let allowed = match self.scope {
            Scope::Resource => op["table"].is_null() && op["object"].is_null(),
            Scope::Table => op["table"]
                .as_str()
                .is_some_and(|name| cfg.tables.iter().any(|t| t == name)),
            Scope::Object => op["object"]
                .as_str()
                .is_some_and(|name| cfg.objects.iter().any(|s| s == name)),
        };
        if !allowed {
            return Err(denied("ScopeDenied"));
        }
        if matches!(self.scope, Scope::Object) {
            if engine == "http"
                && !matches!(
                    (
                        op["kind"].as_str(),
                        op["object"]
                            .as_str()
                            .and_then(|s| s.split_once(' '))
                            .map(|(method, _)| method)
                    ),
                    (Some("readObject"), Some("GET"))
                        | (Some("putObject"), Some("PUT" | "POST"))
                        | (Some("removeObject"), Some("DELETE"))
                )
            {
                return Err(denied("ScopeDenied"));
            }
            let needs_id = engine == "elasticsearch" && !matches!(self.release, Release::Search);
            match (needs_id, op["document"].as_str()) {
                (false, None) => {}
                (true, Some(id))
                    if !id.is_empty()
                        && id.len() <= 128
                        && id
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b)) => {}
                _ => return Err(denied("invalidRequest")),
            }
        }
        Ok(())
    }
}
pub(super) fn project_result(engine: &str, op: &Value, data: &Value) -> Result<Value> {
    let kind = op["kind"]
        .as_str()
        .ok_or_else(|| denied("invalidRequest"))?;
    match lookup(engine, kind)?.release {
        Release::Rows
            if data["rows"]
                .as_array()
                .is_some_and(|rows| rows.len() <= 100) =>
        {
            Ok(
                json!({"rowCount":data["rows"].as_array().map_or(0,Vec::len),"columns":op["fields"],"visibility":"summary"}),
            )
        }
        Release::Count => {
            let total = &data["rows"][0][0];
            if !total.is_u64()
                && !total
                    .as_str()
                    .is_some_and(|s| s.len() <= 20 && s.bytes().all(|b| b.is_ascii_digit()))
            {
                return Err(denied("invalidResult"));
            }
            Ok(json!({"count":total}))
        }
        Release::Check if data["reachable"] == true => Ok(json!({"reachable":true})),
        Release::Check if data["authenticated"] == true => Ok(authentication_receipt(data)),
        Release::WriteReceipt if data["affectedRows"].is_u64() && data["commit"] == "committed" => {
            Ok(json!({"affectedRows":data["affectedRows"],"commit":"committed"}))
        }
        Release::Schema => project_schema(kind, data),
        Release::ObjectReceipt if data["acknowledged"] == true => Ok(json!({"acknowledged":true})),
        Release::KeyInfo
            if matches!(
                data["type"].as_str(),
                Some("none" | "string" | "list" | "set" | "zset" | "hash" | "stream")
            ) && data["ttl"].as_i64().is_some_and(|n| n >= -2) =>
        {
            Ok(json!({"type":data["type"],"ttl":data["ttl"]}))
        }
        Release::Search
            if data["matched"].as_u64().is_some_and(|n| n <= 50)
                && data["localValue"].is_array() =>
        {
            Ok(json!({"matched":data["matched"],"visibility":"summary"}))
        }
        Release::ValueSummary
            if data["bytes"].as_u64().is_some_and(|n| n <= 256 * 1024)
                && data["found"].is_boolean() =>
        {
            Ok(json!({"bytes":data["bytes"],"found":data["found"],"visibility":"summary"}))
        }
        _ => Err(denied("invalidResult")),
    }
}

fn project_schema(kind: &str, data: &Value) -> Result<Value> {
    let rows = data["rows"]
        .as_array()
        .ok_or_else(|| denied("invalidResult"))?;
    let columns = data["columns"]
        .as_array()
        .ok_or_else(|| denied("invalidResult"))?;
    let names: &[&str] = match kind {
        "tables" => &["TABLE_NAME", "TABLE_TYPE"],
        "columns" => &["COLUMN_NAME", "DATA_TYPE", "IS_NULLABLE", "NULLABLE"],
        _ => &["INDEX_NAME", "COLUMN_NAME", "NON_UNIQUE"],
    };
    if columns.is_empty()
        || columns.len() > names.len()
        || !columns
            .iter()
            .all(|c| c.as_str().is_some_and(|s| names.contains(&s)))
        || rows.len() > 100
        || !rows.iter().all(|r| {
            r.as_array().is_some_and(|cells| {
                cells.len() == columns.len()
                    && cells.iter().all(|v| {
                        v.is_null() || v.is_u64() || v.as_str().is_some_and(|s| s.len() <= 256)
                    })
            })
        })
    {
        return Err(denied("invalidResult"));
    }
    Ok(json!({"columns":columns,"rows":rows}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn new_engines_and_operations_do_not_inherit_existing_grants() {
        assert!(lookup("mysql", "putObject").is_err());
        assert!(lookup("custom", "check").is_err());
        assert!(lookup("redis", "searchIndex").is_err());
        assert!(lookup("unregistered", "check").is_err());
        assert!(lookup("nacos", "putObject").unwrap().write);
        assert!(!lookup("elasticsearch", "searchIndex").unwrap().write);
    }
    #[test]
    fn unregistered_operations_cannot_disclose_driver_data() {
        assert!(
            project_result(
                "mysql",
                &json!({"kind":"newOperation"}),
                &json!({"body":"private"})
            )
            .is_err()
        );
    }

    #[test]
    fn write_receipt_only_discloses_approved_fields() {
        let receipt = project_result(
            "mysql",
            &json!({"kind":"update"}),
            &json!({
                "affectedRows": 1, "commit":"committed", "body":"private"
            }),
        )
        .unwrap();
        assert_eq!(receipt, json!({"affectedRows":1,"commit":"committed"}));
    }
}
