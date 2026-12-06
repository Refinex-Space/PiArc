//! What the client declares at `initialize`, and reading what the server declared back.

use serde_json::{Value, json};

use crate::position::Encoding;

/// The client capabilities PiArc declares. Position encodings prefer UTF-8 (no conversion for
/// servers that accept it); edits come back as `documentChanges` with resource operations,
/// applied all-or-nothing by Core.
#[must_use]
pub fn client_capabilities() -> Value {
    let symbol_kinds: Vec<u32> = (1..=26).collect();
    json!({
        "general": { "positionEncodings": ["utf-8", "utf-16"] },
        "textDocument": {
            "synchronization": { "didSave": true, "willSave": false, "dynamicRegistration": false },
            "hover": { "contentFormat": ["markdown", "plaintext"] },
            "definition": { "linkSupport": true },
            "declaration": { "linkSupport": true },
            "typeDefinition": { "linkSupport": true },
            "implementation": { "linkSupport": true },
            "references": {},
            "documentSymbol": {
                "hierarchicalDocumentSymbolSupport": true,
                "symbolKind": { "valueSet": symbol_kinds }
            },
            "rename": { "prepareSupport": true },
            "codeAction": {
                "codeActionLiteralSupport": { "codeActionKind": { "valueSet": [
                    "", "quickfix", "refactor", "refactor.extract", "refactor.inline",
                    "refactor.rewrite", "source", "source.organizeImports", "source.fixAll"
                ] } },
                "resolveSupport": { "properties": ["edit"] },
                "dataSupport": true,
                "isPreferredSupport": true,
                "disabledSupport": true
            },
            "publishDiagnostics": {
                "relatedInformation": true,
                "versionSupport": true,
                "tagSupport": { "valueSet": [1, 2] },
                "codeDescriptionSupport": true,
                "dataSupport": true
            },
            "diagnostic": { "dynamicRegistration": true, "relatedDocumentSupport": false },
            "callHierarchy": {},
            "formatting": {}
        },
        "workspace": {
            "applyEdit": true,
            "workspaceEdit": {
                "documentChanges": true,
                "resourceOperations": ["create", "rename", "delete"],
                "failureHandling": "abort"
            },
            "configuration": true,
            "workspaceFolders": true,
            "didChangeConfiguration": { "dynamicRegistration": true },
            "didChangeWatchedFiles": { "dynamicRegistration": true, "relativePatternSupport": true },
            "symbol": { "symbolKind": { "valueSet": (1..=26).collect::<Vec<u32>>() } },
            "executeCommand": {},
            "fileOperations": { "willRename": true, "didRename": true, "didCreate": true, "didDelete": true },
            "diagnostics": { "refreshSupport": true }
        },
        "window": { "workDoneProgress": true, "showMessage": {} },
        "experimental": { "serverStatusNotification": true }
    })
}

/// The negotiated position encoding; UTF-16 when the server names none (the protocol default).
#[must_use]
pub fn position_encoding(capabilities: &Value) -> Encoding {
    capabilities
        .get("positionEncoding")
        .and_then(Value::as_str)
        .and_then(Encoding::from_name)
        .unwrap_or_default()
}

/// Whether a capability value means "supported" (`true` or an options object).
fn truthy(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Bool(b)) => *b,
        Some(Value::Object(_)) => true,
        _ => false,
    }
}

/// Whether the server's static capabilities cover a request method.
#[must_use]
pub fn supports_statically(capabilities: &Value, method: &str) -> bool {
    let provider = |name: &str| truthy(capabilities.get(name));
    match method {
        "textDocument/definition" => provider("definitionProvider"),
        "textDocument/declaration" => provider("declarationProvider"),
        "textDocument/typeDefinition" => provider("typeDefinitionProvider"),
        "textDocument/implementation" => provider("implementationProvider"),
        "textDocument/references" => provider("referencesProvider"),
        "textDocument/hover" => provider("hoverProvider"),
        "textDocument/documentSymbol" => provider("documentSymbolProvider"),
        "workspace/symbol" => provider("workspaceSymbolProvider"),
        "textDocument/rename" => provider("renameProvider"),
        "textDocument/prepareRename" => capabilities
            .pointer("/renameProvider/prepareProvider")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        "textDocument/codeAction" => provider("codeActionProvider"),
        "codeAction/resolve" => capabilities
            .pointer("/codeActionProvider/resolveProvider")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        "textDocument/prepareCallHierarchy"
        | "callHierarchy/incomingCalls"
        | "callHierarchy/outgoingCalls" => provider("callHierarchyProvider"),
        "textDocument/diagnostic" => provider("diagnosticProvider"),
        "textDocument/formatting" => provider("documentFormattingProvider"),
        "workspace/willRenameFiles" => {
            truthy(capabilities.pointer("/workspace/fileOperations/willRename"))
        }
        "workspace/didRenameFiles" => {
            truthy(capabilities.pointer("/workspace/fileOperations/didRename"))
        }
        "workspace/didChangeWorkspaceFolders" => capabilities
            .pointer("/workspace/workspaceFolders/changeNotifications")
            .is_some_and(|v| v.as_bool().unwrap_or(false) || v.is_string()),
        _ => false,
    }
}

/// Whether `didSave` should carry the document's text.
#[must_use]
pub fn save_includes_text(capabilities: &Value) -> bool {
    capabilities
        .pointer("/textDocumentSync/save/includeText")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// The commands the server executes itself (`executeCommandProvider.commands`).
#[must_use]
pub fn server_commands(capabilities: &Value) -> Vec<String> {
    capabilities
        .pointer("/executeCommandProvider/commands")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capabilities_are_read_from_booleans_and_option_objects() {
        let caps = json!({
            "positionEncoding": "utf-8",
            "definitionProvider": true,
            "referencesProvider": { "workDoneProgress": true },
            "hoverProvider": false,
            "renameProvider": { "prepareProvider": true },
            "workspace": { "fileOperations": { "willRename": { "filters": [] } }, "workspaceFolders": { "changeNotifications": "id" } },
            "textDocumentSync": { "save": { "includeText": true } },
            "executeCommandProvider": { "commands": ["a", "b"] }
        });
        assert_eq!(position_encoding(&caps), Encoding::Utf8);
        assert_eq!(position_encoding(&json!({})), Encoding::Utf16);
        assert!(supports_statically(&caps, "textDocument/definition"));
        assert!(supports_statically(&caps, "textDocument/references"));
        assert!(!supports_statically(&caps, "textDocument/hover"));
        assert!(supports_statically(&caps, "textDocument/prepareRename"));
        assert!(supports_statically(&caps, "workspace/willRenameFiles"));
        assert!(supports_statically(
            &caps,
            "workspace/didChangeWorkspaceFolders"
        ));
        assert!(save_includes_text(&caps));
        assert_eq!(server_commands(&caps), ["a", "b"]);
    }
}
