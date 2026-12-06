//! ADR-0148: the `LSP` tool through the real Core: the tool gate, `lsp/run`, the planned-edit
//! decision and card, `piarc_fs::replace`, the checkpoint and the audit, with the scripted
//! server of `crate::lsp::mock` (protocol fixtures; real servers are in `tests/lsp_servers.rs`).

use std::sync::atomic::Ordering;

use super::*;
use crate::lsp::mock::MockSpawner;

struct Lsp {
    f: Fixture,
    spawner: Arc<MockSpawner>,
}

impl Lsp {
    async fn new(files: &[(&str, &str)]) -> Self {
        Self::with_limits(files, crate::lsp::LspLimits::default()).await
    }

    async fn with_limits(files: &[(&str, &str)], limits: crate::lsp::LspLimits) -> Self {
        Self::on(Fixture::new().await, files, limits)
    }

    fn on(mut f: Fixture, files: &[(&str, &str)], limits: crate::lsp::LspLimits) -> Self {
        let spawner = Arc::new(MockSpawner::default());
        f.io = f.io.clone().with_lsp(spawner.clone(), limits);
        // The test binary stands in for the program: Core only checks that it exists.
        let program = std::env::current_exe().expect("test binary");
        std::fs::write(
            f.root.join("data").join("settings.json"),
            serde_json::to_string(&json!({ "lsp": { "servers": { "mock": {
                "name": "Mock", "command": program, "extensions": ["mock"], "rootMarkers": ["mock.toml"]
            } } } }))
            .expect("json"),
        )
        .expect("user settings");
        std::fs::write(f.work.join("mock.toml"), "").expect("marker");
        for (path, text) in files {
            let target = f.work.join(path);
            std::fs::create_dir_all(target.parent().expect("parent")).expect("dirs");
            std::fs::write(target, text).expect("file");
        }
        Self { f, spawner }
    }

    fn project_settings(&self, text: &str) {
        std::fs::write(self.f.work.join(".piarc/settings.json"), text).expect("settings");
    }

    async fn run(&self, call: &str, input: Value) -> Value {
        let gate = self.f.evaluate(call, "LSP", input.clone()).await;
        assert_eq!(gate["allowed"], true, "{gate}");
        self.dispatch(call, input).await
    }

    async fn dispatch(&self, call: &str, input: Value) -> Value {
        let params = json!({ "sessionId": SESSION, "toolCallId": call, "input": input });
        self.f
            .io
            .dispatch(
                "lsp/run",
                params.as_object().expect("params").clone(),
                self.f.peer.clone(),
            )
            .await
            .expect("lsp/run")
    }

    /// Starts `lsp/run` in the background (an edit that waits for a card).
    fn spawn_run(&self, call: &'static str, input: Value) -> tokio::task::JoinHandle<Value> {
        let io = self.f.io.clone();
        let peer = self.f.peer.clone();
        tokio::spawn(async move {
            let gate = io
                .dispatch(
                    "policy/evaluate",
                    json!({ "sessionId": SESSION, "toolCallId": call, "tool": "LSP", "input": input.clone() })
                        .as_object()
                        .expect("params")
                        .clone(),
                    peer.clone(),
                )
                .await
                .expect("gate");
            assert_eq!(gate["allowed"], true, "{gate}");
            io.dispatch(
                "lsp/run",
                json!({ "sessionId": SESSION, "toolCallId": call, "input": input })
                    .as_object()
                    .expect("params")
                    .clone(),
                peer,
            )
            .await
            .expect("lsp/run")
        })
    }

    fn read(&self, path: &str) -> String {
        std::fs::read_to_string(self.f.work.join(path)).unwrap_or_default()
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
}

#[tokio::test]
async fn navigation_spans_files_and_leaves_out_what_read_rules_deny() {
    let lsp = Lsp::new(&[
        ("src/a.mock", "def greet\n"),
        ("src/b.mock", "use greet\n  greet again\n"),
        ("secret/c.mock", "greet\n"),
    ])
    .await;
    lsp.project_settings(r#"{"permissions":{"deny":["Read(secret/**)"]}}"#);
    let refs = lsp.run("r1", json!({ "operation": "references", "path": "src/b.mock", "line": 2, "symbol": "greet" })).await;
    let text = refs["text"].as_str().unwrap_or_default();
    assert!(text.contains("3 references in 2 files"), "{text}");
    assert!(text.contains("src/a.mock\n  1:5  def greet"), "{text}");
    assert!(text.contains("  2:3  greet again"), "{text}");
    assert!(!text.contains("secret"), "{text}");
    assert!(
        text.contains("1 locations in files the permission rules hide"),
        "{text}"
    );
    let def = lsp.run("d1", json!({ "operation": "definition", "path": "src/b.mock", "line": 1, "symbol": "greet" })).await;
    assert!(
        def["text"]
            .as_str()
            .unwrap_or_default()
            .contains("src/a.mock\n  1:5  def greet"),
        "{def}"
    );
    let hover = lsp
        .run(
            "h1",
            json!({ "operation": "hover", "path": "src/b.mock", "line": 1, "symbol": "greet" }),
        )
        .await;
    assert_eq!(hover["text"], "mock symbol `greet`");
    let denied = lsp
        .run(
            "x1",
            json!({ "operation": "hover", "path": "secret/c.mock", "line": 1, "symbol": "greet" }),
        )
        .await;
    assert_eq!(denied["isError"], true, "{denied}");
    let outline = lsp
        .run(
            "s1",
            json!({ "operation": "documentSymbols", "path": "src/a.mock" }),
        )
        .await;
    assert!(
        outline["text"]
            .as_str()
            .unwrap_or_default()
            .contains("function greet"),
        "{outline}"
    );
    // One server process served every query.
    assert_eq!(lsp.spawner.starts.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_rename_shows_every_file_and_writes_only_after_approval() {
    let lsp = Lsp::new(&[
        ("a.mock", "def greet\n"),
        ("b.mock", "use greet\r\ngreet()\r\n"),
    ])
    .await;
    let run = lsp.spawn_run("rename", json!({ "operation": "rename", "path": "a.mock", "line": 1, "symbol": "greet", "newName": "hello" }));
    let card = lsp.f.pending().await;
    assert_eq!(card.tool, "LSP");
    assert_eq!(card.kind, ApprovalKind::FileChange);
    assert_eq!(card.protected_path, Some(true));
    assert_eq!(card.files.len(), 2);
    assert!(
        card.command
            .as_deref()
            .unwrap_or_default()
            .contains("Renamed `greet` to `hello` (2 files)")
    );
    // Nothing is written while the card waits.
    assert_eq!(lsp.read("a.mock"), "def greet\n");
    lsp.f
        .io
        .answer_approval(answer(&card, ApprovalDecision::AllowOnce))
        .await
        .expect("answer");
    let result = run.await.expect("joined");
    assert_eq!(result["isError"], Value::Null, "{result}");
    assert_eq!(result["changes"].as_array().map(Vec::len), Some(2));
    assert_eq!(lsp.read("a.mock"), "def hello\n");
    // Line endings and untouched text stay as they were.
    assert_eq!(lsp.read("b.mock"), "use hello\r\nhello()\r\n");
    let kinds = lsp.audit_kinds();
    assert!(kinds.iter().any(|k| k == "lsp"), "{kinds:?}");
    // A rejected rename writes nothing.
    let again = lsp.spawn_run("rename2", json!({ "operation": "rename", "path": "a.mock", "line": 1, "symbol": "hello", "newName": "bye" }));
    let card = lsp.f.pending().await;
    lsp.f
        .io
        .answer_approval(answer(&card, ApprovalDecision::Deny))
        .await
        .expect("answer");
    let rejected = again.await.expect("joined");
    assert_eq!(rejected["isError"], true);
    assert_eq!(lsp.read("a.mock"), "def hello\n");
}

#[tokio::test]
async fn an_edit_rule_on_one_planned_file_denies_the_whole_edit() {
    let lsp = Lsp::new(&[("a.mock", "def greet\n"), ("locked/b.mock", "use greet\n")]).await;
    lsp.project_settings(r#"{"permissions":{"deny":["Edit(locked/**)"]}}"#);
    let result = lsp.run("rename", json!({ "operation": "rename", "path": "a.mock", "line": 1, "symbol": "greet", "newName": "hello" })).await;
    assert_eq!(result["isError"], true, "{result}");
    assert!(
        result["text"].as_str().unwrap_or_default().contains("deny"),
        "{result}"
    );
    assert_eq!(lsp.read("a.mock"), "def greet\n");
    assert_eq!(lsp.read("locked/b.mock"), "use greet\n");
}

#[tokio::test]
async fn accept_edits_mode_writes_workspace_files_without_a_card() {
    let lsp = Lsp::new(&[("a.mock", "def greet\n"), ("b.mock", "use greet\n")]).await;
    lsp.f
        .io
        .session_mode(SESSION, PermissionMode::AcceptEdits)
        .expect("mode");
    let result = lsp.run("rename", json!({ "operation": "rename", "path": "a.mock", "line": 1, "symbol": "greet", "newName": "hello" })).await;
    assert_eq!(
        result["changes"].as_array().map(Vec::len),
        Some(2),
        "{result}"
    );
    assert_eq!(lsp.read("b.mock"), "use hello\n");
    // Plan mode refuses edits outright.
    lsp.f
        .io
        .session_mode(SESSION, PermissionMode::Plan)
        .expect("mode");
    let planned = lsp.run("rename2", json!({ "operation": "rename", "path": "a.mock", "line": 1, "symbol": "hello", "newName": "x" })).await;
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
async fn a_file_changed_after_planning_stops_the_whole_edit() {
    let lsp = Lsp::new(&[("a.mock", "def greet\n"), ("b.mock", "use greet\n")]).await;
    let run = lsp.spawn_run("rename", json!({ "operation": "rename", "path": "a.mock", "line": 1, "symbol": "greet", "newName": "hello" }));
    let card = lsp.f.pending().await;
    std::fs::write(
        lsp.f.work.join("b.mock"),
        "use greet\n# edited by someone else\n",
    )
    .expect("external change");
    lsp.f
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
    assert_eq!(lsp.read("a.mock"), "def greet\n");
}

#[tokio::test]
async fn moving_a_file_updates_its_imports() {
    let lsp = Lsp::new(&[
        ("main.mock", "import util\nuse x\n"),
        ("util.mock", "def x\n"),
    ])
    .await;
    let run = lsp.spawn_run(
        "move",
        json!({ "operation": "moveFile", "path": "util.mock", "destination": "lib/helpers.mock" }),
    );
    let card = lsp.f.pending().await;
    assert_eq!(
        card.files.len(),
        3,
        "{:?}",
        card.files.iter().map(|f| &f.path).collect::<Vec<_>>()
    );
    lsp.f
        .io
        .answer_approval(answer(&card, ApprovalDecision::AllowOnce))
        .await
        .expect("answer");
    let result = run.await.expect("joined");
    assert_eq!(result["isError"], Value::Null, "{result}");
    assert_eq!(lsp.read("main.mock"), "import helpers\nuse x\n");
    assert!(!lsp.f.work.join("util.mock").exists());
    assert_eq!(lsp.read("lib/helpers.mock"), "def x\n");
}

#[tokio::test]
async fn code_actions_are_listed_then_applied_by_title() {
    let lsp = Lsp::new(&[("x.mock", "def a ERROR\n")]).await;
    let diags = lsp
        .run("d", json!({ "operation": "diagnostics", "path": "x.mock" }))
        .await;
    assert!(
        diags["text"]
            .as_str()
            .unwrap_or_default()
            .contains("1:7 error [mock] ERROR is not allowed"),
        "{diags}"
    );
    let listed = lsp
        .run(
            "l",
            json!({ "operation": "codeActions", "path": "x.mock", "line": 1 }),
        )
        .await;
    assert!(
        listed["text"]
            .as_str()
            .unwrap_or_default()
            .contains("1. [quickfix] Remove ERROR (preferred)"),
        "{listed}"
    );
    lsp.f
        .io
        .session_mode(SESSION, PermissionMode::AcceptEdits)
        .expect("mode");
    let applied = lsp.run("a", json!({ "operation": "applyCodeAction", "path": "x.mock", "line": 1, "action": "remove error" })).await;
    assert_eq!(applied["isError"], Value::Null, "{applied}");
    assert_eq!(lsp.read("x.mock"), "def a \n");
}

#[tokio::test]
async fn untrusted_projects_start_no_server() {
    let lsp = Lsp::new(&[("a.mock", "def greet\n")]).await;
    TrustService::new(lsp.f.storage.clone())
        .revoke(&lsp.f.work)
        .await
        .expect("revoke");
    let result = lsp
        .run(
            "r",
            json!({ "operation": "hover", "path": "a.mock", "line": 1, "symbol": "greet" }),
        )
        .await;
    assert_eq!(result["isError"], true);
    assert!(
        result["text"]
            .as_str()
            .unwrap_or_default()
            .contains("not trusted"),
        "{result}"
    );
    assert_eq!(lsp.spawner.starts.load(Ordering::SeqCst), 0);
    let status = lsp
        .f
        .io
        .dispatch(
            "lsp/status",
            json!({ "sessionId": SESSION })
                .as_object()
                .expect("params")
                .clone(),
            lsp.f.peer.clone(),
        )
        .await
        .expect("status");
    assert_eq!(status["available"], false);
}

#[tokio::test]
async fn a_crashing_server_restarts_then_gives_up() {
    let limits = crate::lsp::LspLimits {
        restarts: 1,
        ..crate::lsp::LspLimits::default()
    };
    let lsp = Lsp::with_limits(
        &[("a.mock", "def greet\n"), ("boom.mock", "CRASH\n")],
        limits,
    )
    .await;
    let ok = lsp
        .run(
            "1",
            json!({ "operation": "hover", "path": "a.mock", "line": 1, "symbol": "greet" }),
        )
        .await;
    assert_eq!(ok["text"], "mock symbol `greet`");
    // Opening the crashing file ends the process.
    let _ = lsp
        .run(
            "2",
            json!({ "operation": "hover", "path": "boom.mock", "line": 1 }),
        )
        .await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    // The next use restarts it once…
    let again = lsp
        .run(
            "3",
            json!({ "operation": "hover", "path": "a.mock", "line": 1, "symbol": "greet" }),
        )
        .await;
    assert_eq!(again["text"], "mock symbol `greet`", "{again}");
    assert_eq!(lsp.spawner.starts.load(Ordering::SeqCst), 2);
    let _ = lsp
        .run(
            "4",
            json!({ "operation": "hover", "path": "boom.mock", "line": 1 }),
        )
        .await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    // …and then it stays failed until the user restarts it.
    let failed = lsp
        .run(
            "5",
            json!({ "operation": "hover", "path": "a.mock", "line": 1, "symbol": "greet" }),
        )
        .await;
    assert_eq!(failed["isError"], true, "{failed}");
    assert!(
        failed["text"]
            .as_str()
            .unwrap_or_default()
            .contains("exited"),
        "{failed}"
    );
    assert_eq!(lsp.spawner.starts.load(Ordering::SeqCst), 2);
    lsp.f.io.lsp_restart(&lsp.f.work, "mock").await;
    let restarted = lsp
        .run(
            "6",
            json!({ "operation": "hover", "path": "a.mock", "line": 1, "symbol": "greet" }),
        )
        .await;
    assert_eq!(restarted["text"], "mock symbol `greet`", "{restarted}");
}

#[tokio::test]
async fn status_lists_the_workspace_servers() {
    let lsp = Lsp::new(&[("a.mock", "def greet\n")]).await;
    let status = lsp
        .f
        .io
        .dispatch(
            "lsp/status",
            json!({ "sessionId": SESSION })
                .as_object()
                .expect("params")
                .clone(),
            lsp.f.peer.clone(),
        )
        .await
        .expect("status");
    assert_eq!(status["available"], true, "{status}");
    let mock = status["servers"]
        .as_array()
        .and_then(|s| s.iter().find(|s| s["id"] == "mock"))
        .cloned()
        .unwrap_or_default();
    assert_eq!(mock["state"], "idle", "{status}");
    assert_eq!(mock["custom"], true);
    let _ = lsp
        .run(
            "h",
            json!({ "operation": "hover", "path": "a.mock", "line": 1, "symbol": "greet" }),
        )
        .await;
    let after = lsp.f.io.lsp_refresh(&lsp.f.work).await;
    let mock = after.servers.iter().find(|s| s.id == "mock").cloned();
    assert_eq!(
        mock.map(|m| (m.state, m.roots)),
        Some((
            piarc_protocol::lsp::LspServerState::Ready,
            vec![".".to_owned()]
        ))
    );
}

/// A fake npm layout of the Vue server with `typescript-language-server` and TypeScript
/// `version` beside it (only the files Core looks at); the Vue server's program.
fn vue_tools(root: &Path, typescript: &str) -> PathBuf {
    let modules = root.join("tools").join("vue").join("node_modules");
    let write = |rel: &str, text: &str| {
        let path = modules.join(rel);
        std::fs::create_dir_all(path.parent().expect("parent")).expect("dirs");
        std::fs::write(path, text).expect("file");
    };
    write(
        "@vue/language-server/package.json",
        r#"{ "name": "@vue/language-server" }"#,
    );
    write("@vue/language-server/bin/vue-language-server.js", "");
    write(
        "typescript/package.json",
        &format!(r#"{{ "name": "typescript", "version": "{typescript}" }}"#),
    );
    if !typescript.starts_with('7') {
        write("typescript/lib/tsserver.js", "");
    }
    write("typescript-language-server/lib/cli.mjs", "");
    // Node beside each launcher (Core runs an npm script with the Node next to it first).
    let node = if cfg!(windows) { "node.exe" } else { "node" };
    write(&format!("@vue/language-server/bin/{node}"), "");
    write(&format!(".bin/{node}"), "");
    if cfg!(windows) {
        write(
            ".bin/typescript-language-server.cmd",
            "\"%_prog%\"  \"%dp0%\\..\\typescript-language-server\\lib\\cli.mjs\" %*\r\n",
        );
    } else {
        write(".bin/typescript-language-server", "#!/usr/bin/env node\n");
    }
    modules.join("@vue/language-server/bin/vue-language-server.js")
}

impl Lsp {
    /// A Vue project whose Vue server is the fake layout above (TypeScript `typescript`).
    async fn vue(typescript: &str) -> Self {
        // An empty `PATH`: no TypeScript, server or Node of the machine is found.
        let f = Fixture::with_env(super::super::super::CommandEnv::Fixed(vec![(
            "PATH".into(),
            std::env::temp_dir()
                .join("piarc-empty-path")
                .into_os_string(),
        )]))
        .await;
        let lsp = Self::on(
            f,
            &[
                (
                    "package.json",
                    r#"{ "name": "app", "dependencies": { "vue": "^3.5.0" } }"#,
                ),
                ("tsconfig.json", "{}"),
                ("src/math.ts", "def addNumbers\n"),
                ("src/App.vue", "use addNumbers\n"),
            ],
            crate::lsp::LspLimits::default(),
        );
        let program = vue_tools(&lsp.f.root, typescript);
        std::fs::write(
            lsp.f.root.join("data").join("settings.json"),
            serde_json::to_string(
                &json!({ "lsp": { "servers": { "vue": { "command": program } } } }),
            )
            .expect("json"),
        )
        .expect("user settings");
        lsp
    }

    fn roles(&self) -> Vec<&'static str> {
        self.spawner
            .roles
            .lock()
            .map(|r| r.clone())
            .unwrap_or_default()
    }
}

#[tokio::test]
async fn vue_files_go_to_the_typescript_companion_which_answers_the_vue_server() {
    let lsp = Lsp::vue("6.0.3").await;
    let refs = lsp
        .run("r1", json!({ "operation": "references", "path": "src/App.vue", "line": 1, "symbol": "addNumbers" }))
        .await;
    let text = refs["text"].as_str().unwrap_or_default();
    assert!(text.contains("2 references in 2 files"), "{text}");
    assert!(
        text.contains("src/math.ts") && text.contains("src/App.vue"),
        "{text}"
    );
    assert_eq!(lsp.roles(), ["companion", "vue"]);
    // The Vue server's `tsserver/request` reached the companion and its answer came back.
    let diags = lsp
        .run(
            "d1",
            json!({ "operation": "diagnostics", "path": "src/App.vue" }),
        )
        .await;
    let text = diags["text"].as_str().unwrap_or_default();
    assert!(
        text.contains("[vue] project: ") && text.contains("tsconfig.json"),
        "{text}"
    );
    // The project's TypeScript goes to the same companion: its uses in `.vue` files count.
    let from_ts = lsp
        .run("r2", json!({ "operation": "references", "path": "src/math.ts", "line": 1, "symbol": "addNumbers" }))
        .await;
    let text = from_ts["text"].as_str().unwrap_or_default();
    assert!(text.contains("src/App.vue"), "{text}");
    assert_eq!(
        lsp.roles(),
        ["companion", "vue"],
        "no other TypeScript server started"
    );
    // The companion is shown and restarted with the Vue row; the TypeScript row has nothing.
    let status = lsp.f.io.lsp_refresh(&lsp.f.work).await;
    let row = |id: &str| status.servers.iter().find(|s| s.id == id).cloned();
    let vue = row("vue").expect("vue row");
    assert_eq!(
        (vue.state, vue.roots.clone(), vue.detail.clone()),
        (
            piarc_protocol::lsp::LspServerState::Ready,
            vec![".".to_owned()],
            None
        ),
        "{status:?}"
    );
    assert!(
        row("typescript").is_some_and(|t| t.roots.is_empty()),
        "{status:?}"
    );
    lsp.f.io.lsp_restart(&lsp.f.work, "vue").await;
    let running: Vec<String> = lsp
        .f
        .io
        .lsp
        .of_workspace(&lsp.f.work)
        .iter()
        .filter(|i| i.client().is_some())
        .map(|i| i.spec.id.clone())
        .collect();
    assert!(
        running.is_empty(),
        "still running after a restart: {running:?}"
    );
}

#[tokio::test]
async fn without_an_older_typescript_the_vue_server_serves_single_files_and_says_why() {
    let lsp = Lsp::vue("7.0.2").await;
    let diags = lsp
        .run(
            "d1",
            json!({ "operation": "diagnostics", "path": "src/App.vue" }),
        )
        .await;
    let text = diags["text"].as_str().unwrap_or_default();
    // No companion: the Vue server's request was answered with `null`, it did not hang.
    assert!(text.contains("[vue] project: none"), "{text}");
    assert_eq!(lsp.roles(), ["vue"]);
    let status = lsp.f.io.lsp_refresh(&lsp.f.work).await;
    let detail = status
        .servers
        .iter()
        .find(|s| s.id == "vue")
        .and_then(|v| v.detail.clone())
        .unwrap_or_default();
    assert!(detail.contains("TypeScript 6 or older"), "{status:?}");
}
