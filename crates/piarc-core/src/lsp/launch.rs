//! How Core starts one server for one project root: the program (found on the command
//! environment's `PATH`, never inside the workspace except a trusted project's own
//! `node_modules`), its arguments, environment and initialization options.
//!
//! - npm's Windows wrappers run as Node scripts; Node is the one beside the wrapper, on `PATH`,
//!   or the bundled one.
//! - TypeScript: a project or global TypeScript 7 runs its native `tsc --lsp --stdio`; older
//!   TypeScript runs through `typescript-language-server`, which is given the TypeScript
//!   installed beside it when the project has none.
//! - jdtls runs on the newest installed JDK at or above 21 (`lsp.servers.jdtls.env.JAVA_HOME`,
//!   `JAVA_HOME`, the system JDK locations), with its data in PiArc's data directory.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

use piarc_lsp::ServerSpec;
use piarc_lsp::catalog::{TYPESCRIPT, TYPESCRIPT_VUE, VUE};
use piarc_lsp::launch::{self, Launch};
use serde_json::{Value, json};

/// Variables of the user's login environment a language server gets besides the command
/// environment (ADR-0035 admits the toolchain roots; these choose the interpreter or module
/// configuration the user's own builds use, ADR-0148).
pub(super) const EXTRA_ENV: &[&str] = &[
    "VIRTUAL_ENV",
    "CONDA_PREFIX",
    "GOFLAGS",
    "GOPROXY",
    "GOPRIVATE",
    "GONOPROXY",
    "GONOSUMDB",
    "GOWORK",
    "GOTOOLCHAIN",
    "RUSTUP_TOOLCHAIN",
    "GRADLE_USER_HOME",
];

/// The oldest Java jdtls accepts; newer distributions may need more (they say so when they
/// fail to start, and the newest installed JDK is chosen anyway).
const JDTLS_MIN_JAVA: u32 = 21;

/// Everything needed to start a server.
#[derive(Debug, Clone)]
pub(crate) struct Prepared {
    pub program: PathBuf,
    pub args: Vec<OsString>,
    pub env: Vec<(OsString, OsString)>,
    pub initialization_options: Value,
    /// What runs, for the status (`typescript-language-server`, `tsc --lsp`, a path).
    pub shown: String,
}

/// Why a server cannot start.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Unavailable {
    /// Its program is not installed (or not where the settings say).
    Missing(String),
    /// It is installed but cannot run here (a batch file Core will not run, no suitable Java).
    Unusable(String),
}

impl Unavailable {
    pub fn message(&self) -> &str {
        match self {
            Self::Missing(m) | Self::Unusable(m) => m,
        }
    }
}

/// Inputs for resolution.
pub(crate) struct Context<'a> {
    pub env: &'a [(OsString, OsString)],
    pub workspace: &'a Path,
    pub root: &'a Path,
    pub data_dir: &'a Path,
    pub bundled_node: Option<&'a Path>,
}

fn var<'a>(env: &'a [(OsString, OsString)], name: &str) -> Option<&'a OsStr> {
    env.iter()
        .find(|(k, _)| {
            if cfg!(windows) {
                k.to_string_lossy().eq_ignore_ascii_case(name)
            } else {
                k == name
            }
        })
        .map(|(_, v)| v.as_os_str())
}

fn set(env: &mut Vec<(OsString, OsString)>, name: &str, value: OsString) {
    env.retain(|(k, _)| {
        if cfg!(windows) {
            !k.to_string_lossy().eq_ignore_ascii_case(name)
        } else {
            k != name
        }
    });
    env.push((name.into(), value));
}

impl Context<'_> {
    fn find(&self, name: &str) -> Option<PathBuf> {
        launch::find_program(
            name,
            var(self.env, "PATH"),
            var(self.env, "PATHEXT"),
            &[self.workspace],
        )
        .map(|p| piarc_lsp::uri::plain(&p))
    }

    /// The Node that runs a script: beside an npm wrapper, on `PATH`, or bundled.
    fn node_for(&self, wrapper: Option<&Path>) -> Option<PathBuf> {
        let beside = wrapper
            .and_then(Path::parent)
            .map(|d| d.join(if cfg!(windows) { "node.exe" } else { "node" }))
            .filter(|p| p.is_file());
        beside
            .or_else(|| self.find("node"))
            .or_else(|| self.bundled_node.map(Path::to_path_buf))
    }

    /// The program a command names: an absolute path, or a name on `PATH`.
    fn locate(&self, command: &str) -> Option<PathBuf> {
        if Path::new(command).is_absolute() {
            let path = PathBuf::from(command);
            return path.is_file().then_some(path);
        }
        self.find(command)
    }
}

/// Resolves how to start `spec` for the context's root.
pub(crate) fn prepare(spec: &ServerSpec, ctx: &Context<'_>) -> Result<Prepared, Unavailable> {
    let mut env = ctx.env.to_vec();
    for (name, value) in &spec.env {
        set(&mut env, name, value.into());
    }
    if spec.id == TYPESCRIPT && spec.built_in && spec.command == ["typescript-language-server"] {
        return typescript(spec, ctx, env);
    }
    if spec.id == TYPESCRIPT_VUE {
        return vue_companion(spec, ctx, env);
    }
    let found = spec
        .command
        .iter()
        .find_map(|c| ctx.locate(c).map(|p| (c, p)));
    let Some((name, program)) = found else {
        return Err(Unavailable::Missing(missing_text(spec)));
    };
    let shown = Path::new(name)
        .file_name()
        .map_or_else(|| name.clone(), |n| n.to_string_lossy().into_owned());
    let data = data_dir(ctx, spec);
    let args: Vec<OsString> = spec
        .args
        .iter()
        .map(|a| OsString::from(a.replace("{data}", &data.display().to_string())))
        .collect();
    match launch::launch_of(&program) {
        Launch::Direct(path) if launch::runnable(&Launch::Direct(path.clone())) => Ok(Prepared {
            program: path,
            args,
            env,
            initialization_options: spec.initialization_options.clone(),
            shown,
        }),
        Launch::Direct(path) => Err(Unavailable::Unusable(format!(
            "{} is a batch file; PiArc runs language servers without a shell. Set lsp.servers.{}.command to the server's executable.",
            path.display(),
            spec.id
        ))),
        Launch::Node(script) => {
            let node = ctx.node_for(Some(&program)).ok_or_else(|| {
                Unavailable::Unusable(format!("{shown} needs Node.js, which was not found"))
            })?;
            // The Vue server loads the same TypeScript as its companion (one with tsserver).
            let tsdk = (spec.id == VUE && spec.built_in)
                .then(|| older_typescript(ctx, Some(&script)))
                .flatten();
            let mut all = vec![script.into_os_string()];
            all.extend(args);
            if let Some(lib) = tsdk {
                let mut flag = OsString::from("--tsdk=");
                flag.push(piarc_lsp::uri::plain(&lib));
                all.push(flag);
            }
            Ok(Prepared {
                program: node,
                args: all,
                env,
                initialization_options: spec.initialization_options.clone(),
                shown,
            })
        }
        Launch::Jdtls(home) => jdtls(spec, env, &home, &data),
    }
}

fn missing_text(spec: &ServerSpec) -> String {
    let names = spec.command.join("` or `");
    if spec.install.is_empty() {
        format!("`{names}` was not found on PATH")
    } else {
        format!(
            "`{names}` was not found on PATH; install it with: {}",
            spec.install
        )
    }
}

/// `<data dir>/lsp/<server>/<root hash>`: the server's private data (jdtls' workspace).
fn data_dir(ctx: &Context<'_>, spec: &ServerSpec) -> PathBuf {
    use sha2::Digest as _;
    let digest = sha2::Sha256::digest(piarc_lsp::uri::key(ctx.root).as_bytes());
    let hex: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
    ctx.data_dir.join("lsp").join(&spec.id).join(hex)
}

fn jdtls(
    spec: &ServerSpec,
    mut env: Vec<(OsString, OsString)>,
    home: &Path,
    data: &Path,
) -> Result<Prepared, Unavailable> {
    let java_home = java_home(&env).ok_or_else(|| {
        Unavailable::Unusable(format!(
            "jdtls needs Java {JDTLS_MIN_JAVA} or later and none was found; install a recent JDK or set lsp.servers.jdtls.env.JAVA_HOME"
        ))
    })?;
    set(&mut env, "JAVA_HOME", java_home.clone().into_os_string());
    let args = launch::jdtls_args(home, data).ok_or_else(|| {
        Unavailable::Unusable(format!(
            "{} is not a complete jdtls distribution",
            home.display()
        ))
    })?;
    let _ = std::fs::create_dir_all(data);
    Ok(Prepared {
        program: launch::java_program(&java_home),
        args,
        env,
        initialization_options: spec.initialization_options.clone(),
        shown: format!(
            "jdtls (Java {})",
            launch::java_release(&java_home).unwrap_or(0)
        ),
    })
}

/// The newest JDK at or above [`JDTLS_MIN_JAVA`] among `JAVA_HOME` (from the server's own
/// environment first) and the system locations.
fn java_home(env: &[(OsString, OsString)]) -> Option<PathBuf> {
    let mut homes: Vec<PathBuf> = Vec::new();
    if let Some(home) = var(env, "JAVA_HOME") {
        homes.push(PathBuf::from(home));
    }
    for program in crate::tool_io::installed_jdk_programs() {
        if let Some(home) = program.parent().and_then(Path::parent) {
            homes.push(home.to_path_buf());
        }
    }
    let explicit = var(env, "JAVA_HOME").map(PathBuf::from);
    homes
        .into_iter()
        .filter(|h| launch::java_program(h).is_file())
        .filter_map(|h| launch::java_release(&h).map(|v| (v, h)))
        .filter(|(v, _)| *v >= JDTLS_MIN_JAVA)
        // An explicit JAVA_HOME that qualifies wins; otherwise the newest.
        .max_by_key(|(v, h)| (Some(h) == explicit.as_ref(), *v))
        .map(|(_, h)| h)
}

/// TypeScript and JavaScript: the project's TypeScript decides the server.
fn typescript(
    spec: &ServerSpec,
    ctx: &Context<'_>,
    env: Vec<(OsString, OsString)>,
) -> Result<Prepared, Unavailable> {
    let project = ctx.root.join("node_modules").join("typescript");
    let global = global_typescript(ctx);
    let chosen = if project.join("package.json").is_file() {
        Some(project.clone())
    } else {
        global.clone()
    };
    if let Some(pkg) = &chosen
        && typescript_major(pkg).is_some_and(|m| m >= 7)
    {
        let native = native_tsc(pkg).ok_or_else(|| {
            Unavailable::Unusable(format!(
                "TypeScript 7 at {} has no native compiler for this platform",
                pkg.display()
            ))
        })?;
        return Ok(Prepared {
            program: native,
            args: vec!["--lsp".into(), "--stdio".into()],
            env,
            initialization_options: spec.initialization_options.clone(),
            shown: "tsc --lsp".into(),
        });
    }
    let Some(wrapper) = typescript_server(ctx, None) else {
        return Err(Unavailable::Missing(if chosen.is_some() {
            format!(
                "TypeScript older than 7 needs `typescript-language-server`; install it with: {}",
                spec.install
            )
        } else {
            missing_text(spec)
        }));
    };
    let (program, args, script) = typescript_server_command(ctx, &wrapper)?;
    let mut options = spec.initialization_options.clone();
    if !project.join("lib").join("tsserver.js").is_file() {
        let beside = launch::typescript_beside(&script).or_else(|| {
            global
                .map(|g| g.join("lib"))
                .filter(|l| l.join("tsserver.js").is_file())
        });
        match beside {
            Some(lib) => {
                options["tsserver"] = json!({ "fallbackPath": piarc_lsp::uri::plain(&lib) })
            }
            None => {
                return Err(Unavailable::Missing(format!(
                    "no TypeScript was found for typescript-language-server; install it with: {}",
                    spec.install
                )));
            }
        }
    }
    Ok(Prepared {
        program,
        args,
        env,
        initialization_options: options,
        shown: "typescript-language-server".into(),
    })
}

/// A TypeScript older than 7, as its `lib` directory (with `tsserver.js`: Vue's TypeScript plugin
/// runs inside tsserver, which TypeScript 7 does not have): the project's, one installed with
/// `beside` (the Vue server), or the global one.
fn older_typescript(ctx: &Context<'_>, beside: Option<&Path>) -> Option<PathBuf> {
    let usable = |pkg: PathBuf| -> Option<PathBuf> {
        let lib = pkg.join("lib");
        (typescript_major(&pkg).is_some_and(|m| m < 7) && lib.join("tsserver.js").is_file())
            .then_some(lib)
    };
    usable(ctx.root.join("node_modules").join("typescript"))
        .or_else(|| {
            beside.and_then(|script| {
                script
                    .ancestors()
                    .filter(|d| d.file_name().is_some_and(|n| n == "node_modules"))
                    .map(|modules| modules.join("typescript"))
                    .find_map(usable)
            })
        })
        .or_else(|| global_typescript(ctx).and_then(usable))
}

/// The Vue server's script (an npm package run with Node), from the commands `spec` names.
fn vue_script(spec: &ServerSpec, ctx: &Context<'_>) -> Option<PathBuf> {
    let program = spec.command.iter().find_map(|c| ctx.locate(c))?;
    match launch::launch_of(&program) {
        Launch::Node(script) => Some(script),
        _ => None,
    }
}

/// `typescript-language-server`'s npm wrapper: the project's, one installed with `beside` (the
/// Vue server's script), or the one on `PATH`.
fn typescript_server(ctx: &Context<'_>, beside: Option<&Path>) -> Option<PathBuf> {
    let name = if cfg!(windows) {
        "typescript-language-server.cmd"
    } else {
        "typescript-language-server"
    };
    let installed_with = beside.into_iter().flat_map(|script| {
        script
            .ancestors()
            .filter(|d| d.file_name().is_some_and(|n| n == "node_modules"))
            .map(Path::to_path_buf)
    });
    std::iter::once(ctx.root.join("node_modules"))
        .chain(installed_with)
        .map(|modules| modules.join(".bin").join(name))
        .find(|p| p.is_file())
        .or_else(|| ctx.find("typescript-language-server"))
}

/// How to run `typescript-language-server` from its wrapper over stdio: the program, its
/// arguments and the script (TypeScript may be installed beside it).
fn typescript_server_command(
    ctx: &Context<'_>,
    wrapper: &Path,
) -> Result<(PathBuf, Vec<OsString>, PathBuf), Unavailable> {
    let script = match launch::launch_of(wrapper) {
        Launch::Node(script) | Launch::Direct(script) => script,
        Launch::Jdtls(_) => {
            return Err(Unavailable::Unusable(format!(
                "{} is not typescript-language-server",
                wrapper.display()
            )));
        }
    };
    if !script
        .extension()
        .is_some_and(|e| e == "js" || e == "mjs" || e == "cjs")
    {
        return Ok((script.clone(), vec!["--stdio".into()], script));
    }
    let node = ctx.node_for(Some(wrapper)).ok_or_else(|| {
        Unavailable::Unusable(
            "typescript-language-server needs Node.js, which was not found".into(),
        )
    })?;
    let args = vec![script.clone().into_os_string(), "--stdio".into()];
    Ok((node, args, script))
}

/// The Vue server's companion: `typescript-language-server` on a TypeScript older than 7 with
/// `@vue/typescript-plugin`, found from the Vue server's package (tsserver resolves the plugin
/// from that directory upwards).
fn vue_companion(
    spec: &ServerSpec,
    ctx: &Context<'_>,
    env: Vec<(OsString, OsString)>,
) -> Result<Prepared, Unavailable> {
    let script = vue_script(spec, ctx).ok_or_else(|| Unavailable::Missing(missing_text(spec)))?;
    let package = launch::package_dir(&script).ok_or_else(|| {
        Unavailable::Unusable(format!("{} is not inside an npm package", script.display()))
    })?;
    let lib = older_typescript(ctx, Some(&script)).ok_or_else(|| {
        Unavailable::Unusable(
            "cross-file TypeScript in Vue files needs TypeScript 6 or older (TypeScript 7 does not load tsserver plugins); install typescript@6 in the project or beside @vue/language-server".into(),
        )
    })?;
    let wrapper = typescript_server(ctx, Some(&script)).ok_or_else(|| {
        Unavailable::Missing(
            "cross-file TypeScript in Vue files needs `typescript-language-server`; install it with: npm install -g typescript-language-server".into(),
        )
    })?;
    let (program, args, _) = typescript_server_command(ctx, &wrapper)?;
    let mut options = spec.initialization_options.clone();
    piarc_lsp::catalog::merge(
        &mut options,
        &json!({
            "plugins": [{
                "name": "@vue/typescript-plugin",
                "location": piarc_lsp::uri::plain(&package),
                "languages": ["vue"]
            }],
            "tsserver": { "path": piarc_lsp::uri::plain(&lib) }
        }),
    );
    let version = lib
        .parent()
        .and_then(typescript_major)
        .map_or_else(String::new, |m| format!(" (TypeScript {m})"));
    Ok(Prepared {
        program,
        args,
        env,
        initialization_options: options,
        shown: format!("typescript-language-server + @vue/typescript-plugin{version}"),
    })
}

/// The `typescript` package behind the `tsc` on `PATH`.
fn global_typescript(ctx: &Context<'_>) -> Option<PathBuf> {
    let tsc = ctx.find("tsc")?;
    let script = match launch::launch_of(&tsc) {
        Launch::Node(script) => script,
        Launch::Direct(path) => std::fs::canonicalize(&path)
            .map(|p| piarc_lsp::uri::plain(&p))
            .unwrap_or(path),
        Launch::Jdtls(_) => return None,
    };
    launch::package_dir(&script).filter(|d| d.file_name().is_some_and(|n| n == "typescript"))
}

fn typescript_major(pkg: &Path) -> Option<u32> {
    let text = std::fs::read_to_string(pkg.join("package.json")).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    value
        .get("version")?
        .as_str()?
        .split('.')
        .next()?
        .parse()
        .ok()
}

/// TypeScript 7's native compiler: `@typescript/typescript-<platform>-<arch>/lib/tsc`.
fn native_tsc(pkg: &Path) -> Option<PathBuf> {
    let platform = match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    };
    let name = format!("typescript-{platform}-{arch}");
    let exe = if cfg!(windows) { "tsc.exe" } else { "tsc" };
    let candidates = [
        pkg.join("node_modules").join("@typescript").join(&name),
        pkg.parent()?.join("@typescript").join(&name),
    ];
    candidates
        .iter()
        .map(|dir| dir.join("lib").join(exe))
        .find(|p| p.is_file())
}

/// The environment of every server: the command environment, the [`EXTRA_ENV`] variables of
/// the login environment, and the effective proxy.
pub(crate) fn base_env(
    inherited: Vec<(OsString, OsString)>,
    expansion: &[(OsString, OsString)],
    proxy: Vec<(OsString, OsString)>,
) -> Vec<(OsString, OsString)> {
    let mut env = inherited;
    for name in EXTRA_ENV {
        if var(&env, name).is_none()
            && let Some(value) = var(expansion, name)
        {
            env.push(((*name).into(), value.to_owned()));
        }
    }
    for (name, value) in proxy {
        set(&mut env, &name.to_string_lossy(), value);
    }
    env
}

/// Settings for one instance: the spec's, plus the project's Python environment for Pyright.
pub(crate) fn instance_settings(spec: &ServerSpec, root: &Path) -> Value {
    let mut settings = spec.settings.clone();
    if spec.languages.iter().any(|l| l.id == "python")
        && let Some(python) = piarc_lsp::roots::python_environment(root)
    {
        let path = Value::String(piarc_lsp::uri::plain(&python).display().to_string());
        piarc_lsp::catalog::merge(&mut settings, &json!({ "python": { "pythonPath": path } }));
    }
    settings
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extra_variables_join_the_command_environment_and_the_proxy_wins() {
        let inherited = vec![(OsString::from("PATH"), OsString::from("/bin"))];
        let login = vec![
            (OsString::from("VIRTUAL_ENV"), OsString::from("/venv")),
            (OsString::from("SECRET_TOKEN"), OsString::from("x")),
        ];
        let proxy = vec![(OsString::from("HTTPS_PROXY"), OsString::from("http://p:1"))];
        let env = base_env(inherited, &login, proxy);
        let names: Vec<String> = env
            .iter()
            .map(|(k, _)| k.to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, ["PATH", "VIRTUAL_ENV", "HTTPS_PROXY"]);
    }
}
