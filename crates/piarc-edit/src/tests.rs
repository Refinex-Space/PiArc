use serde_json::{Map, Value, json};

use super::*;
use crate::history::History;
use crate::tag::anchor;

const NONE: Digest = [0; 32];

fn input(value: &Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

fn at(text: &str, line: usize) -> String {
    let lines = Lines::split(text);
    anchor(line, lines.text[line - 1])
}

fn ok(value: &Value, before: &str) -> Applied {
    apply(&input(value), before, &History::default(), &NONE).unwrap_or_else(|r| panic!("{r}"))
}

fn rejected(value: &Value, before: &str) -> Rejection {
    match apply(&input(value), before, &History::default(), &NONE) {
        Ok(applied) => panic!("applied: {:?}", applied.text),
        Err(rejection) => rejection,
    }
}

const SOURCE: &str = "fn main() {\n    let a = 1;\n    let b = 2;\n    println!(\"{a}{b}\");\n}\n";

#[test]
fn formats_are_told_apart_by_shape() {
    assert_eq!(
        format_of(&input(&json!({"patch": "@@"}))),
        Some(Format::Patch)
    );
    assert_eq!(
        format_of(&input(
            &json!({"edits": [{"oldText": "a", "newText": "b"}]})
        )),
        Some(Format::Replace)
    );
    assert_eq!(
        format_of(&input(
            &json!({"edits": [{"op": "replace", "start": "1:aa"}]})
        )),
        Some(Format::Anchored)
    );
    assert_eq!(format_of(&input(&json!({"edits": []}))), None);
}

#[test]
fn anchored_replace_delete_and_inserts() {
    let edit = json!({"path": "m.rs", "edits": [
        {"op": "replace", "start": at(SOURCE, 2), "end": at(SOURCE, 3), "text": "    let a = 10;\n    let b = 20;\n    let c = 30;"},
        {"op": "insert_before", "start": at(SOURCE, 1), "text": "// top"},
        {"op": "insert_after", "start": at(SOURCE, 5), "text": "\nfn other() {}\n"}
    ]});
    let done = ok(&edit, SOURCE);
    assert_eq!(
        done.text,
        "// top\nfn main() {\n    let a = 10;\n    let b = 20;\n    let c = 30;\n    println!(\"{a}{b}\");\n}\n\nfn other() {}\n"
    );
    let delete = json!({"path": "m.rs", "edits": [{"op": "delete", "start": at(SOURCE, 4)}]});
    assert_eq!(
        ok(&delete, SOURCE).text,
        "fn main() {\n    let a = 1;\n    let b = 2;\n}\n"
    );
    let top = json!({"path": "m.rs", "edits": [{"op": "insert_after", "start": "0", "text": "#![deny(warnings)]"}]});
    assert!(
        ok(&top, SOURCE)
            .text
            .starts_with("#![deny(warnings)]\nfn main")
    );
    let empty =
        json!({"path": "e.txt", "edits": [{"op": "insert_after", "start": "0", "text": "first"}]});
    assert_eq!(ok(&empty, "").text, "first\n");
}

#[test]
fn anchored_keeps_crlf_and_a_missing_final_break() {
    let text = "a\r\nb\r\nc";
    let edit =
        json!({"path": "t", "edits": [{"op": "replace", "start": at(text, 3), "text": "C\nD"}]});
    assert_eq!(ok(&edit, text).text, "a\r\nb\r\nC\r\nD");
    let edit =
        json!({"path": "t", "edits": [{"op": "replace", "start": at(text, 2), "text": "B\r\n"}]});
    assert_eq!(ok(&edit, text).text, "a\r\nB\r\nc");
}

#[test]
fn anchored_accepts_loose_anchor_spellings_and_strips_copied_prefixes() {
    let line2 = at(SOURCE, 2);
    let (number, tag) = line2.split_once(':').unwrap_or_default();
    let copied = format!("{line2}\t    let a = 5;");
    let edit = json!({"path": "m.rs", "edits": [
        {"op": "replace", "start": format!(" L{number}#{tag} "), "text": copied}
    ]});
    let done = ok(&edit, SOURCE);
    assert!(done.text.contains("\n    let a = 5;\n"), "{}", done.text);
    assert!(done.warnings.iter().any(|w| w.contains("prefixes")));
}

#[test]
fn anchored_rejections_explain_and_show_lines() {
    let wrong = json!({"path": "m.rs", "edits": [{"op": "replace", "start": "3:zz", "text": "x"}]});
    let rejection = rejected(&wrong, SOURCE);
    assert_eq!(rejection.reason, Reason::Mismatch);
    assert!(
        rejection.message.contains("Line 3 now reads `let b = 2;`"),
        "{}",
        rejection.message
    );
    assert!(!rejection.windows.is_empty());
    let shifted = at(SOURCE, 2).replacen('2', "3", 1);
    let rejection = rejected(
        &json!({"path": "m.rs", "edits": [{"op": "delete", "start": shifted}]}),
        SOURCE,
    );
    assert!(
        rejection
            .message
            .contains("A line with that tag is at line 2"),
        "{}",
        rejection.message
    );
    let past = json!({"path": "m.rs", "edits": [{"op": "delete", "start": "40:ab"}]});
    assert!(
        rejected(&past, SOURCE)
            .message
            .contains("the file has 5 lines")
    );
    let bare = json!({"path": "m.rs", "edits": [{"op": "delete", "start": "2"}]});
    assert_eq!(rejected(&bare, SOURCE).reason, Reason::Invalid);
    let same = json!({"path": "m.rs", "edits": [{"op": "replace", "start": at(SOURCE, 2), "text": "    let a = 1;"}]});
    assert_eq!(rejected(&same, SOURCE).reason, Reason::NoChange);
    let overlap = json!({"path": "m.rs", "edits": [
        {"op": "replace", "start": at(SOURCE, 2), "end": at(SOURCE, 3), "text": "x"},
        {"op": "delete", "start": at(SOURCE, 3)}
    ]});
    assert_eq!(rejected(&overlap, SOURCE).reason, Reason::Overlap);
}

#[test]
fn anchored_warns_about_a_repeated_boundary_line() {
    let edit = json!({"path": "m.rs", "edits": [
        {"op": "replace", "start": at(SOURCE, 4), "text": "    println!(\"done\");\n}"}
    ]});
    let done = ok(&edit, SOURCE);
    assert!(
        done.warnings.iter().any(|w| w.contains("duplicated")),
        "{:?}",
        done.warnings
    );
}

/// Applies `value` to `text` as the session's next edit, recording the transition.
fn next(
    history: &mut History,
    version: &mut u8,
    text: &str,
    value: &Value,
) -> Result<Applied, Rejection> {
    let current = [*version; 32];
    let done = apply(&input(value), text, history, &current)?;
    *version += 1;
    history.transition(current, text, done.map.clone(), [*version; 32]);
    Ok(done)
}

#[test]
fn anchors_from_before_an_own_edit_move_with_the_lines() {
    let mut history = History::default();
    let mut version = 1;
    let first = json!({"path": "m.rs", "edits": [{"op": "insert_after", "start": at(SOURCE, 1), "text": "    // one\n    // two"}]});
    let v1 = next(&mut history, &mut version, SOURCE, &first).unwrap_or_else(|r| panic!("{r}"));
    // Taken from the first Read: line 4 is println.
    let second = json!({"path": "m.rs", "edits": [{"op": "replace", "start": at(SOURCE, 4), "text": "    println!(\"{a}\");"}]});
    let v2 = next(&mut history, &mut version, &v1.text, &second).unwrap_or_else(|r| panic!("{r}"));
    assert!(
        v2.text
            .contains("    // two\n    let a = 1;\n    let b = 2;\n    println!(\"{a}\");\n}"),
        "{}",
        v2.text
    );
    assert!(
        v2.warnings.iter().any(|w| w.contains("moved")),
        "{:?}",
        v2.warnings
    );
}

#[test]
fn anchors_into_lines_an_own_edit_changed_are_stale() {
    let mut history = History::default();
    let mut version = 1;
    let first = json!({"path": "m.rs", "edits": [{"op": "replace", "start": at(SOURCE, 2), "end": at(SOURCE, 3), "text": "    let (a, b) = (1, 2);"}]});
    let v1 = next(&mut history, &mut version, SOURCE, &first).unwrap_or_else(|r| panic!("{r}"));
    let second = json!({"path": "m.rs", "edits": [{"op": "replace", "start": at(SOURCE, 3), "text": "    let b = 3;"}]});
    let rejection = next(&mut history, &mut version, &v1.text, &second).err();
    assert_eq!(rejection.map(|r| r.reason), Some(Reason::Stale));
}

#[test]
fn anchors_that_fit_two_versions_at_different_lines_are_ambiguous() {
    let text = "a\nb\na\nb\n";
    let mut history = History::default();
    let mut version = 1;
    let first = json!({"path": "t", "edits": [{"op": "insert_before", "start": at(text, 1), "text": "n\nn"}]});
    let v1 = next(&mut history, &mut version, text, &first).unwrap_or_else(|r| panic!("{r}"));
    let second =
        json!({"path": "t", "edits": [{"op": "replace", "start": at(text, 3), "text": "A"}]});
    let rejection = next(&mut history, &mut version, &v1.text, &second).err();
    assert_eq!(rejection.map(|r| r.reason), Some(Reason::Ambiguous));
}

#[test]
fn patches_apply_with_envelopes_headers_and_loose_context() {
    let patch = "*** Begin Patch\n*** Update File: src/m.rs\n@@ fn main() {\n     let a = 1;\n-    let b = 2;\n+    let b = 3;\n     println!(\"{a}{b}\");\n*** End Patch\n";
    let done = ok(&json!({"path": "src/m.rs", "patch": patch}), SOURCE);
    assert!(done.text.contains("let b = 3;"));
    let unified = "--- a/m.rs\n+++ b/m.rs\n@@ -4,2 +4,2 @@\n-    println!(\"{a}{b}\");\n+    println!(\"{b}{a}\");\n }\n";
    assert!(
        ok(&json!({"path": "m.rs", "patch": unified}), SOURCE)
            .text
            .contains("{b}{a}")
    );
    let loose = "@@\nfn main() {\n-    let a = 1;\n+    let a = 0;\n";
    let done = ok(&json!({"path": "m.rs", "patch": loose}), SOURCE);
    assert!(done.text.contains("let a = 0;"));
    assert!(done.warnings.iter().any(|w| w.contains("no leading space")));
}

#[test]
fn patches_match_loosely_but_keep_the_files_context_lines() {
    let text = "def f():  \n\tif x:\n\t\treturn 1\n\treturn 0\n";
    let patch = "@@\n def f():\n     if x:\n-        return 1\n+        return 2\n";
    let done = ok(&json!({"path": "f.py", "patch": patch}), text);
    assert_eq!(done.text, "def f():  \n\tif x:\n\t\treturn 2\n\treturn 0\n");
    let text = "  a\n  b\n";
    let patch = "@@\n a\n-b\n+c\n+d\n";
    assert_eq!(
        ok(&json!({"path": "t", "patch": patch}), text).text,
        "  a\n  c\n  d\n"
    );
}

#[test]
fn patch_rejections_explain() {
    let dup = "x = 1\ny = 2\nx = 1\ny = 2\n";
    let patch = "@@\n-x = 1\n+x = 9\n";
    let rejection = rejected(&json!({"path": "t", "patch": patch}), dup);
    assert_eq!(rejection.reason, Reason::AmbiguousMatch);
    assert!(
        rejection.message.contains("lines 1, 3"),
        "{}",
        rejection.message
    );
    let picked = "@@ -3,1 +3,1 @@\n-x = 1\n+x = 9\n";
    assert_eq!(
        ok(&json!({"path": "t", "patch": picked}), dup).text,
        "x = 1\ny = 2\nx = 9\ny = 2\n"
    );
    let missing = "@@\n x = 1\n-y = 3\n+y = 4\n";
    let rejection = rejected(&json!({"path": "t", "patch": missing}), dup);
    assert_eq!(rejection.reason, Reason::NoMatch);
    assert!(
        rejection.message.contains("first 1 line(s) match"),
        "{}",
        rejection.message
    );
    let order = "@@\n-y = 2\n+y = 5\n x = 1\n@@\n-x = 1\n+x = 0\n y = 2\n x = 1\n";
    assert!(
        rejected(
            &json!({"path": "t", "patch": order}),
            "a\nx = 1\ny = 2\nx = 1\n"
        )
        .message
        .contains("above the previous hunk")
    );
    let add = "*** Begin Patch\n*** Add File: new.rs\n+fn x() {}\n*** End Patch";
    assert_eq!(
        rejected(&json!({"path": "new.rs", "patch": add}), "").reason,
        Reason::Unsupported
    );
    let other = "*** Begin Patch\n*** Update File: other.rs\n@@\n-a\n+b\n*** End Patch";
    assert_eq!(
        rejected(&json!({"path": "m.rs", "patch": other}), "a\n").reason,
        Reason::Invalid
    );
    let only_add = "@@\n+fn x() {}\n";
    assert_eq!(
        rejected(&json!({"path": "t", "patch": only_add}), dup).reason,
        Reason::Invalid
    );
    let at_end = "@@\n+tail\n*** End of File\n";
    assert_eq!(
        ok(&json!({"path": "t", "patch": at_end}), dup).text,
        format!("{dup}tail\n")
    );
}

#[test]
fn patches_keep_crlf() {
    let text = "a\r\nb\r\nc\r\n";
    let patch = "@@\n a\n-b\n+B\n+B2\n c\n";
    assert_eq!(
        ok(&json!({"path": "t", "patch": patch}), text).text,
        "a\r\nB\r\nB2\r\nc\r\n"
    );
}
