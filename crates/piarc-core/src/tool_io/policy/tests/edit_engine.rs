//! ADR-0146 through the real Core preflight: `fs/edit` applies the approved line-anchor or
//! patch call with the file invariants (freshness, encoding, the session's own-edit history),
//! and grants bind each format to its own write path.
use super::*;
use piarc_edit::tag::anchor;

impl Fixture {
    async fn send(&self, method: &str, params: Value) -> Result<Value, ErrorObject> {
        self.io
            .dispatch(
                method,
                params.as_object().expect("params").clone(),
                self.peer.clone(),
            )
            .await
    }

    /// What the Agent Host's Read does after its preflight.
    async fn read_whole(&self, call: &str, path: &str) {
        assert_eq!(
            self.evaluate(call, "Read", json!({"path": path})).await["allowed"],
            true
        );
        let origin = json!({"tool": "Read", "toolCallId": call});
        let read = json!({"sessionId": SESSION, "path": path, "read": {}, "origin": origin});
        self.send("fs/stat", read.clone()).await.expect("stat");
        self.send(
            "fs/read",
            json!({"sessionId": SESSION, "path": path, "origin": origin}),
        )
        .await
        .expect("read");
        let mut done = read;
        done["completeRead"] = true.into();
        self.send("fs/stat", done).await.expect("complete read");
    }

    /// An `Edit` call in a Core-applied format: preflight, then `fs/edit`.
    async fn engine_edit(&self, call: &str, input: Value) -> Result<Value, ErrorObject> {
        let path = input["path"].as_str().expect("path").to_owned();
        assert_eq!(self.evaluate(call, "Edit", input).await["allowed"], true);
        self.send(
            "fs/edit",
            json!({"sessionId": SESSION, "path": path, "origin": {"tool": "Edit", "toolCallId": call}}),
        )
        .await
    }

    fn file(&self, rel: &str) -> Vec<u8> {
        std::fs::read(self.root.join("workspace").join(rel)).expect("file")
    }
}

/// The anchor of line `line` (1-based) of `text`.
fn at(text: &str, line: usize) -> String {
    let lines: Vec<&str> = text.split('\n').map(|l| l.trim_end_matches('\r')).collect();
    anchor(line, lines[line - 1])
}

const CODE: &str = "fn main() {\r\n    let a = 1;\r\n    let b = 2;\r\n}\r\n";

async fn ready(name: &str) -> Fixture {
    let f = Fixture::new().await;
    f.io.changed_mode(SESSION, PermissionMode::AcceptEdits)
        .await
        .expect("mode");
    std::fs::write(f.root.join("workspace").join(name), CODE).expect("file");
    f.read_whole("read", name).await;
    f
}

#[tokio::test]
async fn anchored_edits_apply_keep_crlf_and_follow_the_sessions_own_edits() {
    let f = ready("main.rs").await;
    let first = json!({"path": "main.rs", "edits": [
        {"op": "insert_after", "start": at(CODE, 1), "text": "    // setup\n    // more"}
    ]});
    let done = f.engine_edit("e1", first).await.expect("applied");
    assert_eq!(done["applied"], true, "{done}");
    assert!(done["diff"]["added"].as_u64() == Some(2), "{done}");
    assert!(done["excerpt"].as_array().is_some_and(|e| !e.is_empty()));
    // Line 3 of the first read (`let b`) is line 5 now.
    let second = json!({"path": "main.rs", "edits": [
        {"op": "replace", "start": at(CODE, 3), "text": "    let b = 3;"}
    ]});
    let done = f.engine_edit("e2", second).await.expect("applied");
    assert_eq!(done["applied"], true, "{done}");
    assert!(
        done["warnings"][0]
            .as_str()
            .is_some_and(|w| w.contains("moved")),
        "{done}"
    );
    assert_eq!(
        f.file("main.rs"),
        b"fn main() {\r\n    // setup\r\n    // more\r\n    let a = 1;\r\n    let b = 3;\r\n}\r\n"
    );
}

#[tokio::test]
async fn mismatched_anchors_leave_the_file_and_show_its_lines() {
    let f = ready("main.rs").await;
    let wrong = json!({"path": "main.rs", "edits": [{"op": "delete", "start": "2:zz"}]});
    let done = f.engine_edit("e1", wrong).await.expect("answered");
    assert_eq!(done["applied"], false);
    assert_eq!(done["rejection"], "mismatch");
    assert!(
        done["excerpt"].as_array().is_some_and(|e| e.len() >= 3),
        "{done}"
    );
    assert_eq!(f.file("main.rs"), CODE.as_bytes());
}

#[tokio::test]
async fn an_outside_change_is_shown_counted_as_read_and_then_editable() {
    let f = ready("main.rs").await;
    let changed = CODE.replace("let a = 1", "let a = 10");
    std::fs::write(f.root.join("workspace/main.rs"), &changed).expect("outside change");
    let edit = json!({"path": "main.rs", "edits": [
        {"op": "replace", "start": at(CODE, 3), "text": "    let b = 20;"}
    ]});
    let done = f.engine_edit("e1", edit.clone()).await.expect("answered");
    assert_eq!(done["rejection"], "fileModified", "{done}");
    assert!(
        done["message"]
            .as_str()
            .is_some_and(|m| m.contains("sending it again")),
        "{done}"
    );
    assert_eq!(f.file("main.rs"), changed.as_bytes());
    // The excerpt counts as a read of those lines: the same edit now applies.
    let done = f.engine_edit("e2", edit).await.expect("applied");
    assert_eq!(done["applied"], true, "{done}");
    assert_eq!(
        f.file("main.rs"),
        changed.replace("let b = 2", "let b = 20").as_bytes()
    );
}

#[tokio::test]
async fn patches_apply_and_unread_files_are_refused() {
    let f = ready("main.rs").await;
    let patch = json!({"path": "main.rs", "patch": "@@\n     let a = 1;\n-    let b = 2;\n+    let b = 5;\n }\n"});
    let done = f.engine_edit("p1", patch).await.expect("applied");
    assert_eq!(done["applied"], true, "{done}");
    assert!(
        done.get("excerpt").is_none(),
        "patches need no anchors back"
    );
    assert_eq!(f.file("main.rs"), CODE.replace("b = 2", "b = 5").as_bytes());
    std::fs::write(f.root.join("workspace/other.rs"), "x\n").expect("file");
    let error = f
        .engine_edit("p2", json!({"path": "other.rs", "patch": "@@\n-x\n+y\n"}))
        .await
        .expect_err("never read");
    assert_eq!(error.data.kind, ErrorKind::FileNotRead);
}

#[tokio::test]
async fn grants_bind_each_format_to_its_write_path() {
    let f = ready("main.rs").await;
    // A replacement Edit cannot be turned into fs/edit.
    let replace = json!({"path": "main.rs", "edits": [{"oldText": "a = 1", "newText": "a = 2"}]});
    assert_eq!(f.evaluate("r1", "Edit", replace).await["allowed"], true);
    let edit = |call: &str| json!({"sessionId": SESSION, "path": "main.rs", "origin": {"tool": "Edit", "toolCallId": call}});
    assert!(f.send("fs/edit", edit("r1")).await.is_err());
    // An anchored Edit cannot write a text of its own with fs/write.
    let anchored = json!({"path": "main.rs", "edits": [{"op": "delete", "start": at(CODE, 2)}]});
    assert_eq!(f.evaluate("a1", "Edit", anchored).await["allowed"], true);
    let write = json!({"sessionId": SESSION, "path": "main.rs", "content": "nothing", "origin": {"tool": "Edit", "toolCallId": "a1"}});
    assert!(f.send("fs/write", write).await.is_err());
    // fs/edit applies the approved input once.
    let anchored = json!({"path": "main.rs", "edits": [{"op": "delete", "start": at(CODE, 2)}]});
    assert_eq!(
        f.engine_edit("a2", anchored).await.expect("applied")["applied"],
        true
    );
    assert!(f.send("fs/edit", edit("a2")).await.is_err());
    assert_eq!(
        f.file("main.rs"),
        CODE.replace("    let a = 1;\r\n", "").as_bytes()
    );
}

#[tokio::test]
async fn approval_cards_preview_the_engines_result() {
    let f = Fixture::new().await;
    std::fs::write(f.root.join("workspace/main.rs"), CODE).expect("file");
    f.read_whole("read", "main.rs").await;
    let input = json!({"path": "main.rs", "edits": [{"op": "replace", "start": at(CODE, 2), "text": "    let a = 7;"}]});
    let wait = f.evaluate("e1", "Edit", input);
    let respond = async {
        let card = f.pending().await;
        let diff = card.diff.clone().expect("preview");
        assert_eq!((diff.added, diff.removed), (1, 1));
        assert!(diff.unified.contains("+    let a = 7;"), "{}", diff.unified);
        f.io.answer_approval(answer(&card, ApprovalDecision::Deny))
            .await
            .expect("answered");
    };
    let (result, ()) = tokio::join!(wait, respond);
    assert_eq!(result["allowed"], false);
}
