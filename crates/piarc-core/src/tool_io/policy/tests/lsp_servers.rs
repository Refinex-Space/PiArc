//! ADR-0148 acceptance with real language servers through the real Core (gate, `lsp/run`,
//! planned-edit decision, `piarc_fs::replace`). Off by default: `PIARC_LSP_REAL` lists the
//! languages to run (`rust,typescript,python,go,cpp,java,vue`); the servers come from the test
//! process's `PATH` (jdtls from `PIARC_LSP_JDTLS` with `PIARC_LSP_JAVA_HOME`). A language not
//! listed prints NOT RUN. Each multi-module project checks: a definition in another module,
//! references across files, hover, a reference added outside Core, diagnostics, and a rename
//! across files written by Core.
//!
//! ```text
//! PIARC_LSP_REAL=rust,go cargo test -p piarc-core --lib tool_io::policy::tests::lsp_servers -- --nocapture --test-threads 1
//! ```

use std::time::Instant;

use super::*;

struct Case {
    lang: &'static str,
    files: Vec<(String, String)>,
    /// The file and line of a use of the symbol in another module than its definition.
    query: (&'static str, u64),
    symbol: &'static str,
    /// The defining file's label, as the result lists it.
    definition: &'static str,
    /// References at least (including the declaration).
    references: usize,
    hover: &'static str,
    /// A line appended to the query file outside Core (or put in place of `/* more */`): one
    /// more reference.
    added: &'static str,
    /// A file and a content with an error in it.
    broken: (&'static str, &'static str),
    rename: &'static str,
    settings: Option<Value>,
}

fn wanted(lang: &str) -> bool {
    std::env::var("PIARC_LSP_REAL")
        .is_ok_and(|v| v.split(',').any(|l| l.trim().eq_ignore_ascii_case(lang)))
}

struct Real {
    f: Fixture,
}

impl Real {
    async fn run(&self, call: &str, input: Value) -> Value {
        let gate = self.f.evaluate(call, "LSP", input.clone()).await;
        assert_eq!(gate["allowed"], true, "{gate}");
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
}

fn count(text: &str) -> usize {
    text.split_whitespace()
        .next()
        .and_then(|n| n.parse().ok())
        .unwrap_or(0)
}

/// The project of `case` in a fresh fixture.
async fn project(case: &Case) -> Real {
    let f = Fixture::new().await;
    std::fs::write(f.work.join(".piarc/settings.json"), "{}").expect("settings");
    for (path, text) in &case.files {
        let target = f.work.join(path);
        std::fs::create_dir_all(target.parent().expect("parent")).expect("dirs");
        std::fs::write(
            target,
            text.replace("{root}", &f.work.display().to_string().replace('\\', "/")),
        )
        .expect("file");
    }
    if let Some(settings) = &case.settings {
        std::fs::write(
            f.root.join("data").join("settings.json"),
            settings.to_string(),
        )
        .expect("user settings");
    }
    Real { f }
}

/// Diagnostics on a file broken outside Core, then a rename across files written by Core.
async fn accept_edits(real: &Real, case: &Case) {
    let lang = case.lang;
    let (file, line) = case.query;
    let (broken, bad) = case.broken;
    std::fs::write(real.f.work.join(broken), bad).expect("broken file");
    let t = Instant::now();
    let diags = real
        .run(
            "diag",
            json!({ "operation": "diagnostics", "path": broken }),
        )
        .await;
    let text = diags["text"].as_str().unwrap_or_default().to_owned();
    eprintln!(
        "REAL {lang} diagnostics ({} ms): {}",
        t.elapsed().as_millis(),
        text.replace('\n', " | ")
    );
    assert!(text.contains(" error"), "{lang} diagnostics: {text}");

    real.f
        .io
        .session_mode(SESSION, PermissionMode::AcceptEdits)
        .expect("mode");
    let t = Instant::now();
    let renamed = real
        .run("rename", json!({ "operation": "rename", "path": file, "line": line, "symbol": case.symbol, "newName": case.rename }))
        .await;
    let text = renamed["text"].as_str().unwrap_or_default().to_owned();
    eprintln!(
        "REAL {lang} rename ({} ms): {}",
        t.elapsed().as_millis(),
        text.replace('\n', " | ")
    );
    let changed = renamed["changes"].as_array().map_or(0, Vec::len);
    assert!(changed >= 2, "{lang} rename spans files: {renamed}");
    let mut renamed_in = 0;
    for (rel, _) in &case.files {
        let now = std::fs::read_to_string(real.f.work.join(rel)).unwrap_or_default();
        if now.contains(case.rename) {
            renamed_in += 1;
        }
    }
    assert!(
        renamed_in >= 2,
        "{lang}: the new name is in {renamed_in} files on disk"
    );
}

async fn accept(case: Case) -> Option<Real> {
    if !wanted(case.lang) {
        eprintln!("NOT RUN {}: not listed in PIARC_LSP_REAL", case.lang);
        return None;
    }
    let real = project(&case).await;
    let lang = case.lang;
    let (file, line) = case.query;
    let at =
        |op: &str| json!({ "operation": op, "path": file, "line": line, "symbol": case.symbol });

    let status = real
        .f
        .io
        .dispatch(
            "lsp/status",
            json!({ "sessionId": SESSION })
                .as_object()
                .expect("p")
                .clone(),
            real.f.peer.clone(),
        )
        .await
        .expect("status");
    eprintln!("REAL {lang} status: {}", status["servers"]);
    assert_eq!(status["available"], true, "{lang}: {status}");

    let started = Instant::now();
    let def = real.run("def", at("definition")).await;
    let text = def["text"].as_str().unwrap_or_default();
    eprintln!(
        "REAL {lang} definition ({} ms): {}",
        started.elapsed().as_millis(),
        text.replace('\n', " | ")
    );
    assert!(text.contains(case.definition), "{lang} definition: {text}");

    let t = Instant::now();
    let refs = real.run("refs", at("references")).await;
    let text = refs["text"].as_str().unwrap_or_default().to_owned();
    eprintln!(
        "REAL {lang} references ({} ms): {}",
        t.elapsed().as_millis(),
        text.replace('\n', " | ")
    );
    let before = count(&text);
    assert!(before >= case.references, "{lang} references: {text}");
    assert!(
        text.contains(" files for "),
        "{lang} references span files: {text}"
    );

    let hover = real.run("hover", at("hover")).await;
    let text = hover["text"].as_str().unwrap_or_default();
    eprintln!("REAL {lang} hover: {}", text.replace('\n', " | "));
    assert!(text.contains(case.hover), "{lang} hover: {text}");

    // A use added outside Core (an editor, a command) shows up in the next query.
    let path = real.f.work.join(file);
    let mut content = std::fs::read_to_string(&path).expect("query file");
    if content.contains("/* more */") {
        content = content.replace("/* more */", case.added);
    } else {
        content.push_str(case.added);
    }
    std::fs::write(&path, content).expect("external change");
    let t = Instant::now();
    let refs = real.run("refs2", at("references")).await;
    let text = refs["text"].as_str().unwrap_or_default().to_owned();
    eprintln!(
        "REAL {lang} references after an outside change ({} ms): {}",
        t.elapsed().as_millis(),
        text.replace('\n', " | ")
    );
    assert_eq!(count(&text), before + 1, "{lang} external change: {text}");

    accept_edits(&real, &case).await;
    eprintln!(
        "REAL {lang} PASS ({} s in all)",
        started.elapsed().as_secs()
    );
    Some(real)
}

fn files(items: &[(&str, &str)]) -> Vec<(String, String)> {
    items
        .iter()
        .map(|(p, t)| ((*p).to_owned(), (*t).to_owned()))
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn rust_analyzer_on_a_cargo_workspace() {
    accept(Case {
        lang: "rust",
        files: files(&[
            ("Cargo.toml", "[workspace]\nmembers = [\"crates/core\", \"crates/app\"]\nresolver = \"2\"\n"),
            ("crates/core/Cargo.toml", "[package]\nname = \"core_lib\"\nversion = \"0.1.0\"\nedition = \"2021\"\n"),
            ("crates/core/src/lib.rs", "/// Adds two numbers.\npub fn add_numbers(a: i32, b: i32) -> i32 {\n    a + b\n}\n"),
            ("crates/app/Cargo.toml", "[package]\nname = \"app\"\nversion = \"0.1.0\"\nedition = \"2021\"\n\n[dependencies]\ncore_lib = { path = \"../core\" }\n"),
            ("crates/app/src/main.rs", "use core_lib::add_numbers;\n\nfn main() {\n    println!(\"{}\", add_numbers(1, 2));\n}\n"),
        ]),
        query: ("crates/app/src/main.rs", 4),
        symbol: "add_numbers",
        definition: "crates/core/src/lib.rs",
        references: 3,
        hover: "fn add_numbers",
        added: "\npub fn more() -> i32 { add_numbers(3, 4) }\n",
        broken: ("crates/core/src/lib.rs", "/// Adds two numbers.\npub fn add_numbers(a: i32, b: i32) -> i32 {\n    let x: i32 = \"text\";\n    a + b + x\n}\n"),
        rename: "sum_numbers",
        settings: None,
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn typescript_on_a_project_with_modules() {
    accept(Case {
        lang: "typescript",
        files: files(&[
            ("package.json", "{ \"name\": \"ts-fixture\", \"private\": true }\n"),
            ("tsconfig.json", "{ \"compilerOptions\": { \"strict\": true, \"target\": \"ES2022\", \"module\": \"ESNext\", \"moduleResolution\": \"Bundler\", \"noEmit\": true }, \"include\": [\"src\"] }\n"),
            ("src/util/math.ts", "export function addNumbers(a: number, b: number): number {\n  return a + b;\n}\n"),
            ("src/main.ts", "import { addNumbers } from \"./util/math\";\n\nconst total: number = addNumbers(1, 2);\nconsole.log(total);\n"),
        ]),
        query: ("src/main.ts", 3),
        symbol: "addNumbers",
        definition: "src/util/math.ts",
        references: 3,
        hover: "addNumbers(a: number, b: number): number",
        added: "console.log(addNumbers(3, 4));\n",
        broken: ("src/util/math.ts", "export function addNumbers(a: number, b: number): number {\n  const x: number = \"text\";\n  return a + b + x;\n}\n"),
        rename: "sumNumbers",
        settings: None,
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn pyright_on_a_package() {
    accept(Case {
        lang: "python",
        files: files(&[
            ("pyproject.toml", "[project]\nname = \"pyfix\"\nversion = \"0.1.0\"\n"),
            ("pkg/__init__.py", ""),
            ("pkg/math_utils.py", "def add_numbers(a: int, b: int) -> int:\n    \"\"\"Add two numbers.\"\"\"\n    return a + b\n"),
            ("main.py", "from pkg.math_utils import add_numbers\n\ntotal: int = add_numbers(1, 2)\n"),
        ]),
        query: ("main.py", 3),
        symbol: "add_numbers",
        definition: "pkg/math_utils.py",
        references: 3,
        hover: "def add_numbers",
        added: "print(add_numbers(3, 4))\n",
        broken: ("pkg/math_utils.py", "def add_numbers(a: int, b: int) -> int:\n    x: int = \"text\"\n    return a + b + x\n"),
        rename: "sum_numbers",
        settings: None,
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn gopls_on_a_go_work_with_two_modules() {
    accept(Case {
        lang: "go",
        files: files(&[
            ("go.work", "go 1.22\n\nuse (\n\t./lib\n\t./app\n)\n"),
            ("lib/go.mod", "module example.com/lib\n\ngo 1.22\n"),
            ("lib/math.go", "package lib\n\n// AddNumbers adds two numbers.\nfunc AddNumbers(a, b int) int {\n\treturn a + b\n}\n"),
            ("app/go.mod", "module example.com/app\n\ngo 1.22\n\nrequire example.com/lib v0.0.0\n"),
            ("app/main.go", "package main\n\nimport (\n\t\"fmt\"\n\n\t\"example.com/lib\"\n)\n\nfunc main() {\n\tfmt.Println(lib.AddNumbers(1, 2))\n}\n"),
        ]),
        query: ("app/main.go", 10),
        symbol: "AddNumbers",
        definition: "lib/math.go",
        references: 2,
        hover: "func lib.AddNumbers",
        added: "\nfunc more() int { return lib.AddNumbers(3, 4) }\n",
        broken: ("lib/math.go", "package lib\n\n// AddNumbers adds two numbers.\nfunc AddNumbers(a, b int) int {\n\tvar x int = \"text\"\n\treturn a + b + x\n}\n"),
        rename: "SumNumbers",
        settings: None,
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn clangd_on_a_compilation_database() {
    accept(Case {
        lang: "cpp",
        files: files(&[
            ("src/math.h", "#pragma once\nint add_numbers(int a, int b);\n"),
            ("src/math.cpp", "#include \"math.h\"\nint add_numbers(int a, int b) { return a + b; }\n"),
            ("src/main.cpp", "#include \"math.h\"\nint main() { return add_numbers(1, 2); }\n"),
            ("compile_commands.json", "[\n {\"directory\": \"{root}\", \"command\": \"clang++ -std=c++17 -c src/math.cpp\", \"file\": \"src/math.cpp\"},\n {\"directory\": \"{root}\", \"command\": \"clang++ -std=c++17 -c src/main.cpp\", \"file\": \"src/main.cpp\"}\n]\n"),
        ]),
        query: ("src/main.cpp", 2),
        symbol: "add_numbers",
        definition: "src/math",
        references: 3,
        hover: "add_numbers",
        added: "int more() { return add_numbers(3, 4); }\n",
        broken: ("src/math.cpp", "#include \"math.h\"\nint add_numbers(int a, int b) { int x = \"text\"; return a + b + x; }\n"),
        rename: "sum_numbers",
        settings: None,
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn jdtls_on_a_maven_multi_module_build() {
    let settings = std::env::var("PIARC_LSP_JDTLS").ok().map(|command| {
        let java = std::env::var("PIARC_LSP_JAVA_HOME").unwrap_or_default();
        json!({ "lsp": { "servers": { "jdtls": { "command": command, "env": { "JAVA_HOME": java } } } } })
    });
    accept(Case {
        lang: "java",
        files: files(&[
            ("pom.xml", "<project xmlns=\"http://maven.apache.org/POM/4.0.0\"><modelVersion>4.0.0</modelVersion><groupId>demo</groupId><artifactId>parent</artifactId><version>1.0</version><packaging>pom</packaging><properties><maven.compiler.source>17</maven.compiler.source><maven.compiler.target>17</maven.compiler.target></properties><modules><module>core</module><module>app</module></modules></project>\n"),
            ("core/pom.xml", "<project xmlns=\"http://maven.apache.org/POM/4.0.0\"><modelVersion>4.0.0</modelVersion><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1.0</version></parent><artifactId>core</artifactId></project>\n"),
            ("app/pom.xml", "<project xmlns=\"http://maven.apache.org/POM/4.0.0\"><modelVersion>4.0.0</modelVersion><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1.0</version></parent><artifactId>app</artifactId><dependencies><dependency><groupId>demo</groupId><artifactId>core</artifactId><version>1.0</version></dependency></dependencies></project>\n"),
            ("core/src/main/java/demo/core/MathUtil.java", "package demo.core;\n\npublic class MathUtil {\n    public static int addNumbers(int a, int b) {\n        return a + b;\n    }\n}\n"),
            ("app/src/main/java/demo/app/Main.java", "package demo.app;\n\nimport demo.core.MathUtil;\n\npublic class Main {\n    public static void main(String[] args) {\n        System.out.println(MathUtil.addNumbers(1, 2));\n    }\n}\n"),
        ]),
        query: ("app/src/main/java/demo/app/Main.java", 7),
        symbol: "addNumbers",
        definition: "core/src/main/java/demo/core/MathUtil.java",
        references: 2,
        hover: "addNumbers(int a, int b)",
        added: "class More { int more() { return demo.core.MathUtil.addNumbers(3, 4); } }\n",
        broken: ("core/src/main/java/demo/core/MathUtil.java", "package demo.core;\n\npublic class MathUtil {\n    public static int addNumbers(int a, int b) {\n        int x = \"text\";\n        return a + b + x;\n    }\n}\n"),
        rename: "sumNumbers",
        settings,
    })
    .await;
}

/// Vue: `.vue` and the project's TypeScript go to `typescript-language-server` with
/// `@vue/typescript-plugin` (TypeScript 6 or older beside `@vue/language-server` on `PATH`); the
/// Vue server's `tsserver/request` notifications are forwarded to it.
#[tokio::test(flavor = "multi_thread")]
async fn vue_with_its_typescript_companion() {
    let app = "<script setup lang=\"ts\">\nimport { addNumbers } from \"./util/math\";\n\nconst total: number = addNumbers(1, 2);\n/* more */\n</script>\n\n<template>\n  <p>{{ total }}</p>\n</template>\n";
    let Some(real) = accept(Case {
        lang: "vue",
        files: files(&[
            ("package.json", "{ \"name\": \"vue-fixture\", \"private\": true, \"dependencies\": { \"vue\": \"^3.5.0\" } }\n"),
            ("tsconfig.json", "{ \"compilerOptions\": { \"strict\": true, \"target\": \"ES2022\", \"module\": \"ESNext\", \"moduleResolution\": \"Bundler\", \"noEmit\": true }, \"include\": [\"src/**/*.ts\", \"src/**/*.vue\"] }\n"),
            ("src/util/math.ts", "export function addNumbers(a: number, b: number): number {\n  return a + b;\n}\n"),
            ("src/App.vue", app),
        ]),
        query: ("src/App.vue", 4),
        symbol: "addNumbers",
        definition: "src/util/math.ts",
        references: 3,
        hover: "addNumbers(a: number, b: number): number",
        added: "console.log(addNumbers(3, 4));",
        broken: ("src/util/math.ts", "export function addNumbers(a: number, b: number): number {\n  const x: number = \"text\";\n  return a + b + x;\n}\n"),
        rename: "sumNumbers",
        settings: None,
    })
    .await
    else {
        return;
    };
    let status = real.f.io.lsp_refresh(&real.f.work).await;
    eprintln!("REAL vue servers: {:?}", status.servers);
    // Template checking needs the project's `vue` package: `PIARC_LSP_VUE_RUNTIME` is a
    // `node_modules` with it (the fixture has no install of its own).
    let Some(runtime) = std::env::var_os("PIARC_LSP_VUE_RUNTIME") else {
        eprintln!("NOT RUN vue template check: PIARC_LSP_VUE_RUNTIME is not set");
        return;
    };
    copy_tree(Path::new(&runtime), &real.f.work.join("node_modules"));
    let vue = status.servers.iter().find(|s| s.id == "vue");
    assert_eq!(vue.and_then(|v| v.detail.clone()), None, "{status:?}");
    // A type error in the template (only tsserver with the Vue plugin sees it) and a missing end
    // tag (the Vue server's own check, which waits for its forwarded `_vue:projectInfo`).
    std::fs::write(
        real.f.work.join("src/App.vue"),
        "<script setup lang=\"ts\">\nconst total: number = 3;\n</script>\n\n<template>\n  <p>{{ totl }}</p>\n  <div>\n</template>\n",
    )
    .expect("template error");
    let t = Instant::now();
    let diags = real
        .run(
            "diag-vue",
            json!({ "operation": "diagnostics", "path": "src/App.vue" }),
        )
        .await;
    let text = diags["text"].as_str().unwrap_or_default().to_owned();
    eprintln!(
        "REAL vue template diagnostics ({} ms): {}",
        t.elapsed().as_millis(),
        text.replace('\n', " | ")
    );
    assert!(text.contains("totl"), "vue template diagnostics: {text}");
    assert!(
        text.contains("[vue"),
        "the Vue server's diagnostics: {text}"
    );
}

fn copy_tree(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).expect("dir");
    for entry in std::fs::read_dir(from).expect("read dir").flatten() {
        let target = to.join(entry.file_name());
        if entry.file_type().is_ok_and(|t| t.is_dir()) {
            copy_tree(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).expect("copy");
        }
    }
}
