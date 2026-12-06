//! The server catalog: which language server handles which files, how it starts and where its
//! project root is. Built-in entries cover PiArc's first languages; the user-level `lsp` setting
//! turns entries off, changes their command, arguments, environment and settings, or adds
//! servers for other languages.
//!
//! Only the user level configures servers. A server command is an executable, and a project's
//! own files must not choose what PiArc runs (the same rule as `git` and `webSearch` settings).

use std::collections::BTreeMap;

use serde_json::{Map, Value, json};

/// How a server's project root is found for a file (see [`crate::roots`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RootStrategy {
    /// The outermost directory, up to the workspace, that has one of the markers.
    Outermost,
    /// The nearest directory above the file that has one of the markers.
    Nearest,
    /// Cargo: the first `Cargo.toml` declaring `[workspace]` from the file's package upwards,
    /// else the package's own (Cargo's rule).
    Cargo,
    /// Go: the outermost `go.work`, else the nearest `go.mod`.
    GoWork,
}

/// A language a server handles: file extensions (without the dot, lower-case) or exact file
/// names, and the protocol's `languageId`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Language {
    /// The `languageId` sent in `didOpen`.
    pub id: String,
    /// Extensions, lower-case, without the dot.
    pub extensions: Vec<String>,
}

/// One server.
#[derive(Debug, Clone, PartialEq)]
pub struct ServerSpec {
    /// The stable id used in settings, status and logs.
    pub id: String,
    /// The name shown to people.
    pub name: String,
    /// What it handles.
    pub languages: Vec<Language>,
    /// Program names tried in order on the command environment's `PATH`, or absolute paths.
    pub command: Vec<String>,
    /// Arguments; `{data}` is replaced by the server's private data directory.
    pub args: Vec<String>,
    /// Extra environment variables for this server.
    pub env: BTreeMap<String, String>,
    /// Root detection.
    pub root: RootStrategy,
    /// Files whose presence marks a project root.
    pub root_markers: Vec<String>,
    /// `initializationOptions`.
    pub initialization_options: Value,
    /// Settings answered to `workspace/configuration` and sent with `didChangeConfiguration`.
    pub settings: Value,
    /// How to install it, shown when it is missing.
    pub install: String,
    /// Whether it may start.
    pub enabled: bool,
    /// Whether the entry is built in (false for servers the user added).
    pub built_in: bool,
    /// Whether the server may take minutes to import a project (it gets longer start-up
    /// budgets).
    pub slow_start: bool,
    /// How the server signals that its project is loaded.
    pub ready: crate::client::Ready,
}

impl ServerSpec {
    /// The `languageId` for a file name, when the server handles it.
    #[must_use]
    pub fn language_for(&self, file_name: &str) -> Option<&str> {
        let lower = file_name.to_ascii_lowercase();
        let extension = lower.rsplit_once('.').map(|(_, e)| e);
        self.languages
            .iter()
            .find(|l| {
                l.extensions
                    .iter()
                    .any(|e| Some(e.as_str()) == extension || *e == lower)
            })
            .map(|l| l.id.as_str())
    }
}

fn lang(id: &str, extensions: &[&str]) -> Language {
    Language {
        id: id.to_owned(),
        extensions: extensions.iter().map(|e| (*e).to_owned()).collect(),
    }
}

fn strings(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_owned()).collect()
}

struct Builtin<'a> {
    id: &'a str,
    name: &'a str,
    languages: Vec<Language>,
    command: &'a [&'a str],
    args: &'a [&'a str],
    root: RootStrategy,
    markers: &'a [&'a str],
    initialization_options: Value,
    settings: Value,
    install: &'a str,
    slow_start: bool,
    ready: crate::client::Ready,
}

impl Builtin<'_> {
    fn spec(self) -> ServerSpec {
        ServerSpec {
            id: self.id.to_owned(),
            name: self.name.to_owned(),
            languages: self.languages,
            command: strings(self.command),
            args: strings(self.args),
            env: BTreeMap::new(),
            root: self.root,
            root_markers: strings(self.markers),
            initialization_options: self.initialization_options,
            settings: self.settings,
            install: self.install.to_owned(),
            enabled: true,
            built_in: true,
            slow_start: self.slow_start,
            ready: self.ready,
        }
    }
}

/// The id of the TypeScript and JavaScript server (the Vue server pairs with it).
pub const TYPESCRIPT: &str = "typescript";
/// The id of the Vue server.
pub const VUE: &str = "vue";
/// The id of the TypeScript server that loads Vue's TypeScript plugin (the Vue server's
/// companion, not listed in the catalog).
pub const TYPESCRIPT_VUE: &str = "typescript-vue";

/// The TypeScript server a Vue project's files go to: `typescript-language-server` with
/// `@vue/typescript-plugin`, at the Vue project's root. It answers `.vue` files (their
/// TypeScript, script and template expressions) and the project's TypeScript and JavaScript,
/// so references and renames cross between them; the Vue server asks it for project
/// information (`tsserver/request`).
#[must_use]
pub fn vue_companion(typescript: &ServerSpec, vue: &ServerSpec) -> ServerSpec {
    let mut languages = typescript.languages.clone();
    languages.extend(vue.languages.iter().cloned());
    ServerSpec {
        id: TYPESCRIPT_VUE.to_owned(),
        name: format!("{} (Vue)", typescript.name),
        languages,
        // The Vue server's program: the companion is found from its npm package (the
        // `typescript-language-server` and TypeScript installed with it), so a user's own
        // `lsp.servers.vue.command` moves both.
        command: vue.command.clone(),
        args: vec!["--stdio".to_owned()],
        env: vue.env.clone(),
        root: vue.root,
        root_markers: vue.root_markers.clone(),
        initialization_options: typescript.initialization_options.clone(),
        settings: typescript.settings.clone(),
        install: vue.install.clone(),
        enabled: typescript.enabled && vue.enabled,
        built_in: true,
        slow_start: false,
        ready: crate::client::Ready::Progress,
    }
}

/// The built-in servers, in the order they are preferred when several handle a file.
#[must_use]
#[expect(
    clippy::too_many_lines,
    reason = "one declarative table of the built-in servers"
)]
pub fn builtins() -> Vec<ServerSpec> {
    vec![
        Builtin {
            id: "rust-analyzer",
            name: "rust-analyzer",
            languages: vec![lang("rust", &["rs"])],
            command: &["rust-analyzer"],
            args: &[],
            root: RootStrategy::Cargo,
            markers: &["Cargo.toml", "rust-project.json"],
            initialization_options: json!({ "checkOnSave": false, "cargo": { "buildScripts": { "enable": true } }, "procMacro": { "enable": true } }),
            settings: json!({}),
            install: "rustup component add rust-analyzer",
            slow_start: true,
            ready: crate::client::Ready::ServerStatus,
        }
        .spec(),
        Builtin {
            id: TYPESCRIPT,
            name: "TypeScript Language Server",
            languages: vec![
                lang("typescript", &["ts", "mts", "cts"]),
                lang("typescriptreact", &["tsx"]),
                lang("javascript", &["js", "mjs", "cjs"]),
                lang("javascriptreact", &["jsx"]),
            ],
            command: &["typescript-language-server"],
            args: &["--stdio"],
            root: RootStrategy::Outermost,
            markers: &["tsconfig.json", "jsconfig.json", "package.json"],
            // A rename at an imported name renames the declaration and every use, instead of
            // introducing an alias in the importing file (`import { a as b }`).
            initialization_options: json!({ "hostInfo": "piarc", "preferences": { "includeCompletionsForModulePaths": false, "providePrefixAndSuffixTextForRename": false } }),
            settings: json!({
                "typescript": { "preferences": { "useAliasesForRenames": false } },
                "javascript": { "preferences": { "useAliasesForRenames": false } }
            }),
            install: "npm install -g typescript-language-server typescript",
            slow_start: false,
            ready: crate::client::Ready::Progress,
        }
        .spec(),
        Builtin {
            id: VUE,
            name: "Vue Language Server",
            languages: vec![lang("vue", &["vue"])],
            command: &["vue-language-server"],
            args: &["--stdio"],
            root: RootStrategy::Outermost,
            markers: &["package.json", "vite.config.ts", "vite.config.js", "nuxt.config.ts", "vue.config.js"],
            initialization_options: json!({}),
            settings: json!({}),
            install: "npm install -g @vue/language-server typescript-language-server typescript",
            slow_start: false,
            ready: crate::client::Ready::Progress,
        }
        .spec(),
        Builtin {
            id: "pyright",
            name: "Pyright",
            languages: vec![lang("python", &["py", "pyi"])],
            command: &["basedpyright-langserver", "pyright-langserver"],
            args: &["--stdio"],
            root: RootStrategy::Outermost,
            markers: &["pyproject.toml", "pyrightconfig.json", "setup.py", "setup.cfg", "requirements.txt", "Pipfile"],
            initialization_options: json!({}),
            settings: json!({ "python": { "analysis": { "autoSearchPaths": true, "useLibraryCodeForTypes": true, "diagnosticMode": "openFilesOnly" } }, "basedpyright": { "analysis": { "autoSearchPaths": true, "useLibraryCodeForTypes": true, "diagnosticMode": "openFilesOnly" } } }),
            install: "npm install -g pyright",
            slow_start: false,
            ready: crate::client::Ready::Progress,
        }
        .spec(),
        Builtin {
            id: "gopls",
            name: "gopls",
            languages: vec![lang("go", &["go"])],
            command: &["gopls"],
            args: &[],
            root: RootStrategy::GoWork,
            markers: &["go.work", "go.mod"],
            initialization_options: json!({}),
            settings: json!({ "gopls": {} }),
            install: "go install golang.org/x/tools/gopls@latest",
            slow_start: false,
            ready: crate::client::Ready::Progress,
        }
        .spec(),
        Builtin {
            id: "clangd",
            name: "clangd",
            languages: vec![
                lang("c", &["c", "h"]),
                lang("cpp", &["cc", "cpp", "cxx", "c++", "hh", "hpp", "hxx", "inl", "ipp", "cppm", "ixx"]),
                lang("objective-c", &["m"]),
                lang("objective-cpp", &["mm"]),
                lang("cuda", &["cu", "cuh"]),
            ],
            command: &["clangd"],
            args: &["--background-index", "--header-insertion=never", "--log=error"],
            root: RootStrategy::Nearest,
            markers: &["compile_commands.json", "compile_flags.txt", ".clangd", "CMakeLists.txt"],
            initialization_options: json!({ "clangdFileStatus": true }),
            settings: json!({}),
            install: "install clangd from your LLVM distribution or https://clangd.llvm.org/installation",
            slow_start: false,
            ready: crate::client::Ready::Progress,
        }
        .spec(),
        Builtin {
            id: "jdtls",
            name: "Eclipse JDT Language Server",
            languages: vec![lang("java", &["java"])],
            command: &["jdtls"],
            args: &["-data", "{data}"],
            root: RootStrategy::Outermost,
            markers: &["settings.gradle", "settings.gradle.kts", "pom.xml", "build.gradle", "build.gradle.kts", ".project"],
            initialization_options: json!({ "settings": { "java": { "autobuild": { "enabled": false } } } }),
            settings: json!({ "java": { "autobuild": { "enabled": false } } }),
            install: "install Eclipse JDT Language Server (needs Java 21 or later) and put its `jdtls` launcher on PATH, or set lsp.servers.jdtls.command",
            slow_start: true,
            ready: crate::client::Ready::LanguageStatus,
        }
        .spec(),
    ]
}

/// The catalog after the user's settings: built-in entries with their overrides, then the
/// user's own servers.
#[derive(Debug, Clone, PartialEq)]
pub struct Catalog {
    /// Whether code intelligence is on at all.
    pub enabled: bool,
    /// The servers, in preference order.
    pub servers: Vec<ServerSpec>,
    /// Problems in the setting, shown in diagnostics.
    pub issues: Vec<String>,
}

impl Default for Catalog {
    fn default() -> Self {
        Self::from_settings(None)
    }
}

impl Catalog {
    /// Applies the user-level `lsp` setting to the built-in servers.
    #[must_use]
    pub fn from_settings(setting: Option<&Value>) -> Self {
        let mut servers = builtins();
        let mut issues = Vec::new();
        let mut enabled = true;
        if let Some(setting) = setting {
            match setting.as_object() {
                Some(object) => {
                    if let Some(on) = object.get("enabled") {
                        enabled = on.as_bool().unwrap_or_else(|| {
                            issues.push("lsp.enabled must be true or false".into());
                            true
                        });
                    }
                    if let Some(entries) = object.get("servers") {
                        apply_servers(&mut servers, entries, &mut issues);
                    }
                }
                None => issues.push("lsp must be an object".into()),
            }
        }
        Self {
            enabled,
            servers,
            issues,
        }
    }

    /// The enabled servers that handle a file name, in preference order.
    #[must_use]
    pub fn for_file(&self, file_name: &str) -> Vec<&ServerSpec> {
        if !self.enabled {
            return Vec::new();
        }
        self.servers
            .iter()
            .filter(|s| s.enabled && s.language_for(file_name).is_some())
            .collect()
    }

    /// The server with this id.
    #[must_use]
    pub fn get(&self, id: &str) -> Option<&ServerSpec> {
        self.servers.iter().find(|s| s.id == id)
    }
}

fn apply_servers(servers: &mut Vec<ServerSpec>, entries: &Value, issues: &mut Vec<String>) {
    let Some(entries) = entries.as_object() else {
        issues.push("lsp.servers must be an object keyed by server id".into());
        return;
    };
    for (id, entry) in entries {
        let Some(entry) = entry.as_object() else {
            issues.push(format!("lsp.servers.{id} must be an object"));
            continue;
        };
        if let Some(spec) = servers.iter_mut().find(|s| s.id == *id) {
            override_spec(spec, entry, issues);
            continue;
        }
        match custom_spec(id, entry) {
            Ok(spec) => servers.push(spec),
            Err(problem) => issues.push(format!("lsp.servers.{id}: {problem}")),
        }
    }
}

fn override_spec(spec: &mut ServerSpec, entry: &Map<String, Value>, issues: &mut Vec<String>) {
    let id = spec.id.clone();
    if let Some(on) = entry.get("enabled") {
        match on.as_bool() {
            Some(on) => spec.enabled = on,
            None => issues.push(format!("lsp.servers.{id}.enabled must be true or false")),
        }
    }
    if let Some(command) = entry.get("command") {
        match command_of(command) {
            Some(command) => spec.command = vec![command],
            None => issues.push(format!(
                "lsp.servers.{id}.command must be a non-empty string"
            )),
        }
    }
    if let Some(args) = entry.get("args") {
        match string_list(args) {
            Some(args) => spec.args = args,
            None => issues.push(format!("lsp.servers.{id}.args must be a list of strings")),
        }
    }
    if let Some(env) = entry.get("env") {
        match string_map(env) {
            Some(env) => spec.env = env,
            None => issues.push(format!("lsp.servers.{id}.env must map names to strings")),
        }
    }
    if let Some(options) = entry.get("initializationOptions") {
        merge(&mut spec.initialization_options, options);
    }
    if let Some(settings) = entry.get("settings") {
        merge(&mut spec.settings, settings);
    }
}

fn custom_spec(id: &str, entry: &Map<String, Value>) -> Result<ServerSpec, String> {
    if id.is_empty()
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
    {
        return Err("ids use letters, digits, '-', '_' and '.'".into());
    }
    let command = entry
        .get("command")
        .and_then(command_of)
        .ok_or("a server the user adds needs a command")?;
    let extensions = entry
        .get("extensions")
        .and_then(string_list)
        .filter(|e| !e.is_empty())
        .ok_or("a server the user adds needs extensions")?;
    let language = entry
        .get("languageId")
        .and_then(Value::as_str)
        .unwrap_or(id)
        .to_owned();
    Ok(ServerSpec {
        id: id.to_owned(),
        name: entry
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(id)
            .to_owned(),
        languages: vec![Language {
            id: language,
            extensions: extensions
                .iter()
                .map(|e| e.trim_start_matches('.').to_ascii_lowercase())
                .collect(),
        }],
        command: vec![command],
        args: entry.get("args").and_then(string_list).unwrap_or_default(),
        env: entry.get("env").and_then(string_map).unwrap_or_default(),
        root: RootStrategy::Outermost,
        root_markers: entry
            .get("rootMarkers")
            .and_then(string_list)
            .unwrap_or_default(),
        initialization_options: entry
            .get("initializationOptions")
            .cloned()
            .unwrap_or_else(|| json!({})),
        settings: entry.get("settings").cloned().unwrap_or_else(|| json!({})),
        install: String::new(),
        enabled: entry
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        built_in: false,
        slow_start: false,
        ready: crate::client::Ready::Progress,
    })
}

fn command_of(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn string_list(value: &Value) -> Option<Vec<String>> {
    value
        .as_array()?
        .iter()
        .map(|v| v.as_str().map(str::to_owned))
        .collect()
}

fn string_map(value: &Value) -> Option<BTreeMap<String, String>> {
    value
        .as_object()?
        .iter()
        .map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_owned())))
        .collect()
}

/// Merges `patch` into `base`: objects key by key, anything else replaces.
pub fn merge(base: &mut Value, patch: &Value) {
    match (base.as_object_mut(), patch.as_object()) {
        (Some(base), Some(patch)) => {
            for (key, value) in patch {
                merge(base.entry(key.clone()).or_insert(Value::Null), value);
            }
        }
        _ => *base = patch.clone(),
    }
}

/// The value of a dotted section (`python.analysis`) in a settings object; `None` when absent.
#[must_use]
pub fn section<'a>(settings: &'a Value, section: &str) -> Option<&'a Value> {
    if section.is_empty() {
        return Some(settings);
    }
    section
        .split('.')
        .try_fold(settings, |value, key| value.get(key))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn files_map_to_servers_in_preference_order() {
        let catalog = Catalog::default();
        let ids = |name: &str| -> Vec<String> {
            catalog
                .for_file(name)
                .iter()
                .map(|s| s.id.clone())
                .collect()
        };
        assert_eq!(ids("src/main.rs"), ["rust-analyzer"]);
        assert_eq!(ids("App.TSX"), [TYPESCRIPT]);
        assert_eq!(ids("Comp.vue"), [VUE]);
        assert_eq!(ids("a.py"), ["pyright"]);
        assert_eq!(ids("x.hpp"), ["clangd"]);
        assert_eq!(ids("Main.java"), ["jdtls"]);
        assert!(ids("README.md").is_empty());
        let rust = catalog.get("rust-analyzer");
        assert_eq!(rust.and_then(|s| s.language_for("lib.rs")), Some("rust"));
    }

    #[test]
    fn the_vue_companion_handles_typescript_and_vue_at_the_vue_root() {
        let catalog = Catalog::default();
        let (Some(ts), Some(vue)) = (catalog.get(TYPESCRIPT), catalog.get(VUE)) else {
            panic!("built-in servers");
        };
        let companion = vue_companion(ts, vue);
        assert_eq!(companion.id, TYPESCRIPT_VUE);
        assert_eq!(companion.language_for("Comp.vue"), Some("vue"));
        assert_eq!(companion.language_for("a.ts"), Some("typescript"));
        assert_eq!(companion.root_markers, vue.root_markers);
        assert_eq!(companion.command, vue.command);
    }

    #[test]
    fn the_user_setting_overrides_and_adds_servers() {
        let setting = json!({
            "servers": {
                "rust-analyzer": { "enabled": false },
                "jdtls": { "command": "D:/tools/jdtls/bin/jdtls.bat", "env": { "JAVA_HOME": "D:/JDK/21" }, "settings": { "java": { "home": "D:/JDK/21" } } },
                "zls": { "command": "zls", "extensions": [".zig"], "rootMarkers": ["build.zig"] },
                "broken": { "extensions": ["x"] },
                "pyright": { "args": "nope" }
            }
        });
        let catalog = Catalog::from_settings(Some(&setting));
        assert!(catalog.for_file("a.rs").is_empty());
        let java = catalog
            .get("jdtls")
            .cloned()
            .unwrap_or_else(|| builtins().remove(0));
        assert_eq!(java.command, ["D:/tools/jdtls/bin/jdtls.bat"]);
        assert_eq!(
            java.env.get("JAVA_HOME").map(String::as_str),
            Some("D:/JDK/21")
        );
        assert_eq!(
            section(&java.settings, "java.autobuild.enabled"),
            Some(&json!(false))
        );
        assert_eq!(
            section(&java.settings, "java.home"),
            Some(&json!("D:/JDK/21"))
        );
        assert_eq!(
            catalog.for_file("build.zig").first().map(|s| s.id.as_str()),
            Some("zls")
        );
        assert_eq!(catalog.issues.len(), 2, "{:?}", catalog.issues);
        let off = Catalog::from_settings(Some(&json!({ "enabled": false })));
        assert!(off.for_file("a.ts").is_empty());
    }
}
