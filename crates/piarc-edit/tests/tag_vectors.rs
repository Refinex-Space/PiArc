//! The line tags of `tests/edit/tag-vectors.json`, which the Agent Host's `anchors.ts` checks
//! too. `PIARC_UPDATE_EDIT_VECTORS=1 cargo test -p piarc-edit --test tag_vectors` rewrites the
//! expected tags; review the change before committing it (a changed tag breaks anchors that
//! models copied from earlier reads).

use std::path::PathBuf;

use serde_json::{Value, json};

fn vectors_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tests/edit/tag-vectors.json")
}

const LINES: &[&str] = &[
    "",
    " ",
    "\t",
    "}",
    "    }",
    "\t}",
    "fn main() {",
    "fn main() {   ",
    "fn main() {\r",
    "fn main() {\t \u{000b}\u{000c}",
    "    let x = 1;",
    "import { readFile } from 'node:fs/promises';",
    "// 中文注释：读取配置",
    "    println!(\"{} 🚀\", name);",
    "const a = \"tab\\tinside\";",
    "\u{feff}leading byte order mark",
    "trailing nbsp\u{00a0}",
    "x\u{2028}",
    "12:kq\tlooks like an anchor",
    "#!/usr/bin/env bash",
];

#[test]
fn tags_match_the_shared_vectors() {
    let expected: Vec<Value> = LINES
        .iter()
        .map(|line| json!({ "line": line, "tag": piarc_edit::tag::tag_letters(line) }))
        .collect();
    let path = vectors_path();
    if std::env::var_os("PIARC_UPDATE_EDIT_VECTORS").is_some() {
        let text =
            serde_json::to_string_pretty(&json!({ "vectors": expected })).unwrap_or_default();
        std::fs::write(&path, format!("{text}\n")).unwrap_or_else(|e| panic!("{e}"));
        return;
    }
    let stored: Value = serde_json::from_str(
        &std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display())),
    )
    .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(stored["vectors"], Value::Array(expected));
}
