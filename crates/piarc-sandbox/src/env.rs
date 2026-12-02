//! Environment variables of sandboxed commands: the proxy, the temporary directory and the
//! package-manager caches.
//!
//! `GIT_CONFIG_COUNT` replaces any the command inherits: git configuration passed that way is
//! not available inside the sandbox.
//!
//! Caches go to `<session tmp>/cache/` instead of the user's directories. A writable shared
//! cache would let a sandboxed command plant code that runs later outside the sandbox: an
//! unpacked crate in `~/.cargo/registry/src` is compiled (and its `build.rs` run) by the next
//! unsandboxed `cargo build` without any check. The price is a cold cache in every session and,
//! for Cargo, that `CARGO_HOME` moves: `~/.cargo/config.toml` (registry mirrors) and
//! credentials are not read inside the sandbox. T39 decides whether to carry the user's Cargo
//! configuration over.

use std::ffi::OsString;
use std::path::Path;

/// The variables a sandboxed command gets on top of its normal environment, replacing any of
/// the same name.
#[must_use]
pub fn sandbox_env(session_tmp: &Path, proxy_port: u16) -> Vec<(OsString, OsString)> {
    let proxy = OsString::from(format!("http://127.0.0.1:{proxy_port}"));
    let cache = session_tmp.join("cache");
    let mut env = command_proxy_env(proxy_port, "");

    // Tools whose own configuration outranks the variables above: Cargo and git read
    // `http.proxy` from the user's git configuration before the environment, npm reads
    // `.npmrc`. Their environment overrides win over every configuration file.
    let overrides = [
        ("CARGO_HTTP_PROXY", proxy.clone()),
        ("PIP_PROXY", proxy.clone()),
        ("GIT_CONFIG_COUNT", OsString::from("2")),
        ("GIT_CONFIG_KEY_0", OsString::from("http.proxy")),
        ("GIT_CONFIG_VALUE_0", proxy.clone()),
        ("GIT_CONFIG_KEY_1", OsString::from("https.proxy")),
        ("GIT_CONFIG_VALUE_1", proxy.clone()),
    ];
    env.extend(
        overrides
            .into_iter()
            .map(|(name, value)| (OsString::from(name), value)),
    );
    let fixed = [
        ("TMPDIR", session_tmp.as_os_str().to_owned()),
        ("XDG_CACHE_HOME", cache.as_os_str().to_owned()),
        ("npm_config_cache", cache.join("npm").into_os_string()),
        ("CARGO_HOME", cache.join("cargo").into_os_string()),
        ("PIP_CACHE_DIR", cache.join("pip").into_os_string()),
        ("GOCACHE", cache.join("go-build").into_os_string()),
        ("GOMODCACHE", cache.join("go-mod").into_os_string()),
    ];
    env.extend(
        fixed
            .into_iter()
            .map(|(name, value)| (OsString::from(name), value)),
    );
    env
}

/// Process-local proxy adapter for Node and npm. Neither the upstream address nor any
/// credentials enter the child. Sandbox callers supply an empty bypass list.
#[must_use]
pub fn command_proxy_env(proxy_port: u16, bypass: &str) -> Vec<(OsString, OsString)> {
    let proxy = OsString::from(format!("http://127.0.0.1:{proxy_port}"));
    let mut env: Vec<(OsString, OsString)> = [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "npm_config_proxy",
        "npm_config_https_proxy",
    ]
    .into_iter()
    .map(|name| (OsString::from(name), proxy.clone()))
    .collect();
    for name in ["NO_PROXY", "no_proxy"] {
        env.push((name.into(), bypass.into()));
    }
    // npm ignores an empty environment option and would use a project `.npmrc` instead.
    // A comma is an explicit list of zero host entries in npm's proxy matcher.
    let npm_bypass = if bypass.is_empty() { "," } else { bypass };
    env.push(("npm_config_noproxy".into(), npm_bypass.into()));
    env.push(("NODE_USE_ENV_PROXY".into(), "1".into()));
    env
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proxy_and_caches_point_into_the_session() {
        let tmp = Path::new("/data/sessions/s 1/tmp");
        let env = sandbox_env(tmp, 4321);
        let get = |name: &str| {
            env.iter()
                .find(|(k, _)| k == name)
                .map(|(_, v)| v.clone())
                .unwrap_or_else(|| panic!("{name} is set"))
        };
        for name in [
            "HTTP_PROXY",
            "https_proxy",
            "ALL_PROXY",
            "CARGO_HTTP_PROXY",
            "npm_config_https_proxy",
            "GIT_CONFIG_VALUE_0",
        ] {
            assert_eq!(get(name), "http://127.0.0.1:4321");
        }
        assert_eq!(get("NO_PROXY"), "");
        assert_eq!(get("TMPDIR"), tmp.as_os_str());
        assert_eq!(
            get("CARGO_HOME"),
            tmp.join("cache").join("cargo").as_os_str()
        );
        assert_eq!(
            get("npm_config_cache"),
            tmp.join("cache").join("npm").as_os_str()
        );
    }
}
