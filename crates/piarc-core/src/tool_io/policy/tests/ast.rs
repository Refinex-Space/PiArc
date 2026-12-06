//! ADR-0149: `AstGrep` and `AstEdit` through the real Core: the tool gate, `ast/search` and
//! `ast/edit`, `Read` deny rules on the walk, the planned-edit decision and card, the
//! hash-checked writes, the checkpoint (rewinding the whole edit) and the audit.

use super::*;
use crate::checkpoints::{CheckpointConfig, Checkpoints};

struct Ast {
    f: Fixture,
}

impl Ast {
    async fn new(files: &[(&str, &str)]) -> Self {
        let f = Fixture::new().await;
        for (path, text) in files {
            let target = f.work.join(path);
            std::fs::create_dir_all(target.parent().expect("parent")).expect("dirs");
            std::fs::write(target, text).expect("file");
        }
        Self { f }
    }

    /// With Core's snapshot store, as the runtime builds `ToolIo`.
    async fn with_checkpoints(files: &[(&str, &str)]) -> (Self, Checkpoints) {
        let mut ast = Self::new(files).await;
        let cp = Checkpoints::open(ast.f.storage.clone(), CheckpointConfig::default())
            .expect("checkpoints");
        let placeholder = ToolIo::new(ToolIoConfig::new(ast.f.root.join("unused")));
        let io = std::mem::replace(&mut ast.f.io, placeholder);
        ast.f.io = io.with_checkpoints(cp.clone());
        (ast, cp)
    }

    fn project_settings(&self, text: &str) {
        std::fs::write(self.f.work.join(".piarc/settings.json"), text).expect("settings");
    }

    fn read(&self, path: &str) -> String {
        std::fs::read_to_string(self.f.work.join(path)).unwrap_or_default()
    }

    async fn call(&self, tool: &str, call: &str, input: Value) -> Value {
        let gate = self.f.evaluate(call, tool, input.clone()).await;
        assert_eq!(gate["allowed"], true, "{gate}");
        let method = if tool == "AstGrep" { "ast/search" } else { "ast/edit" };
        let params = json!({ "sessionId": SESSION, "toolCallId": call, "input": input });
        self.f
            .io
            .dispatch(
                method,
                params.as_object().expect("params").clone(),
                self.f.peer.clone(),
            )
            .await
            .expect(method)
    }

    async fn grep(&self, call: &str, input: Value) -> String {
        let result = self.call("AstGrep", call, input).await;
        result["text"].as_str().unwrap_or_default().to_owned()
    }

    /// Starts `AstEdit` in the background (an edit that waits for a card).
    fn spawn_edit(&self, call: &'static str, input: Value) -> tokio::task::JoinHandle<Value> {
        let io = self.f.io.clone();
        let peer = self.f.peer.clone();
        tokio::spawn(async move {
            let gate = io
                .dispatch(
                    "policy/evaluate",
                    json!({ "sessionId": SESSION, "toolCallId": call, "tool": "AstEdit", "input": input.clone() })
                        .as_object()
                        .expect("params")
                        .clone(),
                    peer.clone(),
                )
                .await
                .expect("gate");
            assert_eq!(gate["allowed"], true, "{gate}");
            io.dispatch(
                "ast/edit",
                json!({ "sessionId": SESSION, "toolCallId": call, "input": input })
                    .as_object()
                    .expect("params")
                    .clone(),
                peer,
            )
            .await
            .expect("ast/edit")
        })
    }

    fn audit_kinds(&self) -> Vec<String> {
        self.f
            .storage
            .with(|s| s.audit_events(200))
            .expect("storage")
            .expect("audit")
            .into_iter()
            .map(|e| e.kind)
            .collect()
    }

    fn accept_edits(&self) {
        self.f
            .io
            .session_mode(SESSION, PermissionMode::AcceptEdits)
            .expect("mode");
    }
}

const CLIENT: &str = "import { request } from './http';\n\n// request.get(url) is the old way\nexport function load(url: string) {\n  const note = 'request.get(x) in a string';\n  return request.get(url, { retries: 2 });\n}\n";
const PAGE: &str = "import { request } from './http';\n\nexport async function page(id: number) {\n  const a = await request.get(`/p/${id}`);\n  const b = await request.get('/q', { cache: true });\n  return [a, b];\n}\n";

#[tokio::test]
async fn search_matches_code_not_comments_and_hides_denied_files() {
    let ast = Ast::new(&[
        ("src/client.ts", CLIENT),
        ("src/page.ts", PAGE),
        ("secret/keys.ts", "request.get(SECRET_URL);\n"),
        ("dist/bundle.js", "request.get(a);\n"),
        (".gitignore", "dist/\n"),
        (".git/HEAD", "ref: refs/heads/main\n"),
    ])
    .await;
    ast.project_settings(r#"{"permissions":{"deny":["Read(secret/**)"]}}"#);
    let text = ast
        .grep("g1", json!({ "pattern": "request.get($URL, $$$REST)" }))
        .await;
    assert!(text.starts_with("3 matches in 2 files (searched 2 files (TypeScript))."), "{text}");
    assert!(
        text.contains("src/client.ts\n  6:10    return request.get(url, { retries: 2 });\n"),
        "{text}"
    );
    assert!(text.contains("$URL = url · $REST = { retries: 2 }"), "{text}");
    assert!(text.contains("src/page.ts\n  4:19"), "{text}");
    assert!(!text.contains("secret"), "{text}");
    assert!(!text.contains("bundle"), "{text}");
    assert!(text.contains("1 file left out by Read deny rules."), "{text}");
    // The comment and the string never matched.
    assert!(!text.contains("3:"), "{text}");
    // Pages: one match at a time, in path order.
    let second = ast
        .grep(
            "g2",
            json!({ "pattern": "request.get($URL, $$$REST)", "offset": 1, "limit": 1 }),
        )
        .await;
    assert!(second.contains("src/page.ts\n  4:19"), "{second}");
    assert!(
        second.contains("Showing matches 2–2 of 3; call again with offset 2 for more."),
        "{second}"
    );
}

#[tokio::test]
async fn bad_patterns_and_scopes_are_explained() {
    let ast = Ast::new(&[("a.ts", "foo(1);\n")]).await;
    let broken = ast.call("AstGrep", "b1", json!({ "pattern": "foo(" })).await;
    assert_eq!(broken["isError"], true, "{broken}");
    assert!(
        broken["text"]
            .as_str()
            .unwrap_or_default()
            .contains("not valid TypeScript code"),
        "{broken}"
    );
    let lang = ast
        .call("AstGrep", "b2", json!({ "pattern": "foo($A)", "lang": "cobol" }))
        .await;
    assert_eq!(lang["isError"], true, "{lang}");
    let outside = ast
        .call("AstGrep", "b3", json!({ "pattern": "foo($A)", "path": ".." }))
        .await;
    assert_eq!(outside["isError"], true, "{outside}");
    assert!(
        outside["text"]
            .as_str()
            .unwrap_or_default()
            .contains("outside the workspace"),
        "{outside}"
    );
    let missing_capture = ast
        .call(
            "AstEdit",
            "b4",
            json!({ "pattern": "foo($A)", "rewrite": "bar($B)" }),
        )
        .await;
    assert_eq!(missing_capture["isError"], true, "{missing_capture}");
    assert!(
        missing_capture["text"]
            .as_str()
            .unwrap_or_default()
            .contains("$B"),
        "{missing_capture}"
    );
    assert_eq!(ast.read("a.ts"), "foo(1);\n");
}

#[tokio::test]
async fn a_preview_writes_nothing_and_its_id_guards_the_edit() {
    let ast = Ast::new(&[("src/client.ts", CLIENT), ("src/page.ts", PAGE)]).await;
    let input = json!({
        "pattern": "request.get($URL, $$$REST)",
        "rewrite": "http.get($URL, $$$REST)",
        "path": "src",
    });
    let preview = ast.grep("p1", input.clone()).await;
    assert!(
        preview.starts_with("Preview: 3 replacements in 2 files"),
        "{preview}"
    );
    assert!(
        preview.contains("  6:10  - request.get(url, { retries: 2 })\n          + http.get(url, { retries: 2 })"),
        "{preview}"
    );
    assert_eq!(ast.read("src/client.ts"), CLIENT);
    let id = preview
        .split("previewId \"")
        .nth(1)
        .and_then(|rest| rest.split('"').next())
        .expect("preview id")
        .to_owned();
    // Someone changes a file in scope: the previewed change no longer exists.
    std::fs::write(
        ast.f.work.join("src/page.ts"),
        PAGE.replace("/q", "/r"),
    )
    .expect("external change");
    ast.accept_edits();
    let mut edit = json!({
        "pattern": "request.get($URL, $$$REST)",
        "rewrite": "http.get($URL, $$$REST)",
        "path": "src",
        "previewId": id,
    });
    let stale = ast.call("AstEdit", "e1", edit.clone()).await;
    assert_eq!(stale["isError"], true, "{stale}");
    assert!(
        stale["text"]
            .as_str()
            .unwrap_or_default()
            .contains("no longer give the change previewed"),
        "{stale}"
    );
    assert_eq!(ast.read("src/client.ts"), CLIENT);
    // A fresh preview's id writes.
    let fresh = ast.grep("p2", input).await;
    let id = fresh
        .split("previewId \"")
        .nth(1)
        .and_then(|rest| rest.split('"').next())
        .expect("preview id")
        .to_owned();
    edit["previewId"] = Value::String(id);
    let applied = ast.call("AstEdit", "e2", edit).await;
    assert_eq!(applied["isError"], Value::Null, "{applied}");
    assert_eq!(applied["changes"].as_array().map(Vec::len), Some(2));
    assert!(ast.read("src/client.ts").contains("  return http.get(url, { retries: 2 });"));
    // The comment and the string are untouched.
    assert!(ast.read("src/client.ts").contains("// request.get(url) is the old way"));
    assert!(ast.read("src/client.ts").contains("'request.get(x) in a string'"));
    assert!(
        ast.read("src/page.ts")
            .contains("await http.get('/r', { cache: true })")
    );
    assert!(ast.audit_kinds().iter().any(|k| k == "astEdit"));
}

#[tokio::test]
async fn an_edit_shows_every_file_on_one_card_and_writes_only_after_approval() {
    let ast = Ast::new(&[
        ("a.py", "import log\n\ndef f(x):\n    log.warn('a', x)\n"),
        ("b.py", "def g():\r\n    log.warn('b')\r\n"),
    ])
    .await;
    let input = json!({ "pattern": "log.warn($$$ARGS)", "rewrite": "log.warning($$$ARGS)" });
    let run = ast.spawn_edit("e1", input.clone());
    let card = ast.f.pending().await;
    assert_eq!(card.tool, "AstEdit");
    assert_eq!(card.kind, ApprovalKind::FileChange);
    assert_eq!(card.protected_path, Some(true));
    assert_eq!(card.files.len(), 2);
    assert!(
        card.command
            .as_deref()
            .unwrap_or_default()
            .contains("(2 replacements in 2 files)"),
        "{:?}",
        card.command
    );
    assert_eq!(ast.read("a.py"), "import log\n\ndef f(x):\n    log.warn('a', x)\n");
    ast.f
        .io
        .answer_approval(answer(&card, ApprovalDecision::AllowOnce))
        .await
        .expect("answer");
    let result = run.await.expect("joined");
    assert_eq!(result["isError"], Value::Null, "{result}");
    assert_eq!(ast.read("a.py"), "import log\n\ndef f(x):\n    log.warning('a', x)\n");
    // Line endings stay.
    assert_eq!(ast.read("b.py"), "def g():\r\n    log.warning('b')\r\n");
    let text = result["text"].as_str().unwrap_or_default();
    assert!(text.starts_with("Rewrote 2 matches in 2 files."), "{text}");
    // A rejected edit writes nothing.
    let again = ast.spawn_edit(
        "e2",
        json!({ "pattern": "log.warning($$$ARGS)", "rewrite": "log.warn($$$ARGS)" }),
    );
    let card = ast.f.pending().await;
    ast.f
        .io
        .answer_approval(answer(&card, ApprovalDecision::Deny))
        .await
        .expect("answer");
    let rejected = again.await.expect("joined");
    assert_eq!(rejected["isError"], true);
    assert!(ast.read("a.py").contains("log.warning('a', x)"));
}

#[tokio::test]
async fn a_deny_rule_or_protected_path_on_one_file_refuses_the_whole_edit() {
    let ast = Ast::new(&[
        ("src/a.go", "package a\n\nfunc A() { legacy(1) }\n"),
        ("vendor/b.go", "package b\n\nfunc B() { legacy(2) }\n"),
    ])
    .await;
    ast.project_settings(r#"{"permissions":{"deny":["Edit(vendor/**)"]}}"#);
    ast.accept_edits();
    let result = ast
        .call(
            "AstEdit",
            "e1",
            json!({ "pattern": "legacy($N)", "rewrite": "modern($N)" }),
        )
        .await;
    assert_eq!(result["isError"], true, "{result}");
    assert!(
        result["text"]
            .as_str()
            .unwrap_or_default()
            .contains("Permission rules deny editing vendor/b.go"),
        "{result}"
    );
    assert_eq!(ast.read("src/a.go"), "package a\n\nfunc A() { legacy(1) }\n");
    // Narrowing the scope leaves the protected file out.
    let narrowed = ast
        .call(
            "AstEdit",
            "e2",
            json!({ "pattern": "legacy($N)", "rewrite": "modern($N)", "path": "src" }),
        )
        .await;
    assert_eq!(narrowed["isError"], Value::Null, "{narrowed}");
    assert_eq!(ast.read("src/a.go"), "package a\n\nfunc A() { modern(1) }\n");
    assert_eq!(ast.read("vendor/b.go"), "package b\n\nfunc B() { legacy(2) }\n");
    // Plan mode refuses edits outright.
    ast.f
        .io
        .session_mode(SESSION, PermissionMode::Plan)
        .expect("mode");
    let planned = ast
        .call(
            "AstEdit",
            "e3",
            json!({ "pattern": "modern($N)", "rewrite": "legacy($N)", "path": "src" }),
        )
        .await;
    assert_eq!(planned["isError"], true, "{planned}");
    assert!(
        planned["text"]
            .as_str()
            .unwrap_or_default()
            .contains("plan mode"),
        "{planned}"
    );
}

#[tokio::test]
async fn broken_files_and_breaking_rewrites_refuse_the_whole_edit() {
    let ast = Ast::new(&[
        ("ok.js", "track('a');\n"),
        ("broken.js", "track('b');\nfunction (\n"),
    ])
    .await;
    ast.accept_edits();
    let result = ast
        .call(
            "AstEdit",
            "e1",
            json!({ "pattern": "track($E)", "rewrite": "analytics.track($E)" }),
        )
        .await;
    assert_eq!(result["isError"], true, "{result}");
    let text = result["text"].as_str().unwrap_or_default();
    assert!(text.contains("broken.js:2:1: syntax error"), "{text}");
    assert_eq!(ast.read("ok.js"), "track('a');\n");
    // A template that does not parse is caught before anything is written.
    let bad = ast
        .call(
            "AstEdit",
            "e2",
            json!({ "pattern": "track($E)", "rewrite": "analytics.track($E", "path": "ok.js" }),
        )
        .await;
    assert_eq!(bad["isError"], true, "{bad}");
    assert!(
        bad["text"]
            .as_str()
            .unwrap_or_default()
            .contains("the rewritten code does not parse"),
        "{bad}"
    );
    assert_eq!(ast.read("ok.js"), "track('a');\n");
    // No match is an error that says so.
    let none = ast
        .call(
            "AstEdit",
            "e3",
            json!({ "pattern": "missing($E)", "rewrite": "x($E)", "path": "ok.js" }),
        )
        .await;
    assert_eq!(none["isError"], true, "{none}");
    assert!(
        none["text"]
            .as_str()
            .unwrap_or_default()
            .contains("no code matches the pattern"),
        "{none}"
    );
}

#[tokio::test]
async fn a_file_changed_after_planning_stops_the_whole_edit() {
    let ast = Ast::new(&[("a.rs", "fn a() { old(1); }\n"), ("b.rs", "fn b() { old(2); }\n")]).await;
    let run = ast.spawn_edit("e1", json!({ "pattern": "old($X)", "rewrite": "new_api($X)" }));
    let card = ast.f.pending().await;
    std::fs::write(ast.f.work.join("b.rs"), "fn b() { old(2); old(3); }\n").expect("external");
    ast.f
        .io
        .answer_approval(answer(&card, ApprovalDecision::AllowOnce))
        .await
        .expect("answer");
    let result = run.await.expect("joined");
    assert_eq!(result["isError"], true, "{result}");
    assert!(
        result["text"]
            .as_str()
            .unwrap_or_default()
            .contains("changed after the edit was planned"),
        "{result}"
    );
    assert_eq!(ast.read("a.rs"), "fn a() { old(1); }\n");
}

#[tokio::test]
async fn an_edit_joins_the_turn_checkpoint_and_rewinds_as_a_whole() {
    let (ast, cp) = Ast::with_checkpoints(&[
        ("A.java", "class A { @Deprecated void a() {} }\n"),
        ("B.java", "class B {\n    @Deprecated\n    void b() {}\n}\n"),
    ])
    .await;
    let s = ast.f.io.session(SESSION).expect("session");
    ast.f
        .io
        .checkpoint_creation(&s, SESSION, "turn-1")
        .expect("snapshots on")
        .await;
    ast.f.io.turn_started(SESSION, "turn-1");
    assert!(cp.checkpoint_of(SESSION, "turn-1").expect("read").is_some());
    ast.accept_edits();
    let result = ast
        .call(
            "AstEdit",
            "e1",
            json!({
                "pattern": "class X { @Deprecated void m() {} }",
                "selector": "marker_annotation",
                "rewrite": "@Deprecated(since = \"2.0\", forRemoval = true)",
                "lang": "java",
            }),
        )
        .await;
    assert_eq!(result["isError"], Value::Null, "{result}");
    assert!(ast.read("B.java").contains("    @Deprecated(since = \"2.0\", forRemoval = true)\n    void b()"));
    let preview = ast.f.io.rewind_preview(SESSION, "turn-1").await.expect("preview");
    assert_eq!(preview.files.len(), 2, "{preview:?}");
    ast.f
        .io
        .rewind_code(SESSION, "turn-1", Vec::new())
        .await
        .expect("rewind");
    assert_eq!(ast.read("A.java"), "class A { @Deprecated void a() {} }\n");
    assert_eq!(ast.read("B.java"), "class B {\n    @Deprecated\n    void b() {}\n}\n");
}

#[tokio::test]
async fn vue_scripts_and_nested_matches() {
    let ast = Ast::new(&[(
        "src/App.vue",
        "<template>\n  <p @click=\"wrap(wrap(x))\">{{ wrap(y) }}</p>\n</template>\n<script setup lang=\"ts\">\nconst v: number = wrap(wrap(1))\n</script>\n",
    )])
    .await;
    ast.accept_edits();
    let result = ast
        .call(
            "AstEdit",
            "e1",
            json!({ "pattern": "wrap($A)", "rewrite": "box($A)", "lang": "vue" }),
        )
        .await;
    assert_eq!(result["isError"], Value::Null, "{result}");
    let text = result["text"].as_str().unwrap_or_default();
    assert!(text.contains("1 match inside other matches"), "{text}");
    let after = ast.read("src/App.vue");
    assert!(after.contains("const v: number = box(wrap(1))"), "{after}");
    // The template is not script code.
    assert!(after.contains("@click=\"wrap(wrap(x))\""), "{after}");
}
