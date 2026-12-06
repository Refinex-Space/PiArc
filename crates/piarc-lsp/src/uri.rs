//! File paths and `file:` URIs.
//!
//! Servers spell the same file differently: `file:///C:/a/b.ts`, `file:///c%3A/a/b.ts` (VS Code's
//! form) or with percent-encoded spaces and non-ASCII characters. [`to_path`] accepts all of them;
//! [`from_path`] writes the plain form. Windows verbatim paths (`\\?\C:\…`) are written without
//! the prefix: servers do not understand it and Core's results never show it.

use std::path::{Path, PathBuf};

use url::Url;

/// The `file:` URI of an absolute path.
#[must_use]
pub fn from_path(path: &Path) -> Option<String> {
    let plain = plain(path);
    Url::from_file_path(&plain).ok().map(String::from)
}

/// The path of a `file:` URI; `None` for other schemes and malformed URIs.
#[must_use]
pub fn to_path(uri: &str) -> Option<PathBuf> {
    let url = Url::parse(uri).ok()?;
    if url.scheme() != "file" {
        return None;
    }
    url.to_file_path().ok()
}

/// The path without a Windows verbatim prefix (`\\?\C:\x` → `C:\x`, `\\?\UNC\h\s` → `\\h\s`).
#[must_use]
pub fn plain(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path.to_path_buf()
}

/// A key that compares two spellings of the same file equal: plain, with `\` as `/`, and
/// lower-case on Windows (whose file systems are case-insensitive by default).
#[must_use]
pub fn key(path: &Path) -> String {
    let text = plain(path).to_string_lossy().replace('\\', "/");
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn windows_spellings_resolve_to_one_path() {
        let path = PathBuf::from(r"C:\Work\my app\源.ts");
        let uri = from_path(&path).unwrap_or_default();
        assert_eq!(uri, "file:///C:/Work/my%20app/%E6%BA%90.ts");
        assert_eq!(to_path(&uri), Some(path.clone()));
        let vscode = "file:///c%3A/Work/my%20app/%E6%BA%90.ts";
        let parsed = to_path(vscode).unwrap_or_default();
        assert_eq!(key(&parsed), key(&path));
        let verbatim = PathBuf::from(r"\\?\C:\Work\my app\源.ts");
        assert_eq!(from_path(&verbatim), Some(uri));
    }

    #[cfg(unix)]
    #[test]
    fn unix_paths_round_trip() {
        let path = PathBuf::from("/work/my app/源#1.ts");
        let uri = from_path(&path).unwrap_or_default();
        assert_eq!(uri, "file:///work/my%20app/%E6%BA%90%231.ts");
        assert_eq!(to_path(&uri), Some(path));
    }

    #[test]
    fn other_schemes_are_not_paths() {
        assert_eq!(
            to_path("jdt://contents/rt.jar/java.lang/String.class"),
            None
        );
        assert_eq!(to_path("untitled:Untitled-1"), None);
        assert_eq!(to_path("not a uri"), None);
    }
}
