//! The languages: their grammars, file extensions, names and how a pattern's metavariables
//! survive their parsers.
//!
//! A pattern is code of the file's language with `$NAME`, `$$$NAME`, `$_` and `$$$` in place of
//! nodes. Where `$` cannot start an identifier (or means something else: PHP and Bash
//! variables) the sigils are replaced by `µ` before parsing, so `$X` parses as the identifier
//! `µX`; JavaScript, TypeScript and Java accept `$` in identifiers and keep it. Rewrite
//! templates are plain text and always use `$`.

use std::borrow::Cow;
use std::sync::OnceLock;

use ast_grep_core::matcher::PatternBuilder;
use ast_grep_core::tree_sitter::{LanguageExt, StrDoc, TSLanguage};
use ast_grep_core::{Language, Pattern, PatternError};

/// A language with a grammar.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Lang {
    TypeScript,
    Tsx,
    JavaScript,
    Python,
    Rust,
    Go,
    Java,
    Kotlin,
    CSharp,
    C,
    Cpp,
    Php,
    Ruby,
    Swift,
    Bash,
}

/// How many languages there are.
pub(crate) const COUNT: usize = 15;

/// The sigil that replaces `$` where the grammar does not accept it in identifiers.
const EXPANDO: char = 'µ';

impl Lang {
    /// Every language, in a stable order.
    pub const ALL: [Self; COUNT] = [
        Self::TypeScript,
        Self::Tsx,
        Self::JavaScript,
        Self::Python,
        Self::Rust,
        Self::Go,
        Self::Java,
        Self::Kotlin,
        Self::CSharp,
        Self::C,
        Self::Cpp,
        Self::Php,
        Self::Ruby,
        Self::Swift,
        Self::Bash,
    ];

    /// The position in [`Lang::ALL`].
    pub(crate) fn index(self) -> usize {
        Self::ALL.iter().position(|l| *l == self).unwrap_or(0)
    }

    /// The name used in tool input and output (`typescript`, `cpp`).
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Self::TypeScript => "typescript",
            Self::Tsx => "tsx",
            Self::JavaScript => "javascript",
            Self::Python => "python",
            Self::Rust => "rust",
            Self::Go => "go",
            Self::Java => "java",
            Self::Kotlin => "kotlin",
            Self::CSharp => "csharp",
            Self::C => "c",
            Self::Cpp => "cpp",
            Self::Php => "php",
            Self::Ruby => "ruby",
            Self::Swift => "swift",
            Self::Bash => "bash",
        }
    }

    /// The name people write (`TypeScript`, `C++`).
    #[must_use]
    pub fn title(self) -> &'static str {
        match self {
            Self::TypeScript => "TypeScript",
            Self::Tsx => "TSX",
            Self::JavaScript => "JavaScript",
            Self::Python => "Python",
            Self::Rust => "Rust",
            Self::Go => "Go",
            Self::Java => "Java",
            Self::Kotlin => "Kotlin",
            Self::CSharp => "C#",
            Self::C => "C",
            Self::Cpp => "C++",
            Self::Php => "PHP",
            Self::Ruby => "Ruby",
            Self::Swift => "Swift",
            Self::Bash => "Bash",
        }
    }

    /// The language of a file extension (without the dot, any case). `.h` is C; a C++ search
    /// reads it as C++ ([`Selection::file_kind`]).
    #[must_use]
    pub fn from_extension(ext: &str) -> Option<Self> {
        let ext = ext.to_ascii_lowercase();
        Some(match ext.as_str() {
            "ts" | "mts" | "cts" => Self::TypeScript,
            "tsx" => Self::Tsx,
            "js" | "jsx" | "mjs" | "cjs" => Self::JavaScript,
            "py" | "pyi" => Self::Python,
            "rs" => Self::Rust,
            "go" => Self::Go,
            "java" => Self::Java,
            "kt" | "kts" => Self::Kotlin,
            "cs" | "csx" => Self::CSharp,
            "c" | "h" => Self::C,
            "cc" | "cpp" | "cxx" | "c++" | "hpp" | "hh" | "hxx" | "h++" | "ipp" | "inl" | "cu"
            | "cuh" => Self::Cpp,
            "php" => Self::Php,
            "rb" | "rake" | "gemspec" => Self::Ruby,
            "swift" => Self::Swift,
            "sh" | "bash" => Self::Bash,
            _ => return None,
        })
    }

    /// Where `$` cannot start an identifier, the character the sigils become while parsing.
    fn expando(self) -> char {
        match self {
            Self::TypeScript | Self::Tsx | Self::JavaScript | Self::Java => '$',
            _ => EXPANDO,
        }
    }

    /// The tree-sitter grammar, loaded once.
    #[must_use]
    pub fn grammar(self) -> TSLanguage {
        static GRAMMARS: [OnceLock<TSLanguage>; COUNT] = [const { OnceLock::new() }; COUNT];
        GRAMMARS[self.index()]
            .get_or_init(|| match self {
                Self::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
                Self::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
                Self::JavaScript => tree_sitter_javascript::LANGUAGE.into(),
                Self::Python => tree_sitter_python::LANGUAGE.into(),
                Self::Rust => tree_sitter_rust::LANGUAGE.into(),
                Self::Go => tree_sitter_go::LANGUAGE.into(),
                Self::Java => tree_sitter_java::LANGUAGE.into(),
                Self::Kotlin => tree_sitter_kotlin_ng::LANGUAGE.into(),
                Self::CSharp => tree_sitter_c_sharp::LANGUAGE.into(),
                Self::C => tree_sitter_c::LANGUAGE.into(),
                Self::Cpp => tree_sitter_cpp::LANGUAGE.into(),
                // PHP code without the template text around it: patterns have no `<?php`.
                Self::Php => tree_sitter_php::LANGUAGE_PHP_ONLY.into(),
                Self::Ruby => tree_sitter_ruby::LANGUAGE.into(),
                Self::Swift => tree_sitter_swift::LANGUAGE.into(),
                Self::Bash => tree_sitter_bash::LANGUAGE.into(),
            })
            .clone()
    }
}

impl Language for Lang {
    fn pre_process_pattern<'q>(&self, query: &'q str) -> Cow<'q, str> {
        let expando = self.expando();
        if expando == '$' || !query.contains('$') {
            return Cow::Borrowed(query);
        }
        Cow::Owned(replace_sigils(query, expando))
    }

    fn expando_char(&self) -> char {
        self.expando()
    }

    fn kind_to_id(&self, kind: &str) -> u16 {
        self.grammar().id_for_node_kind(kind, true)
    }

    fn field_to_id(&self, field: &str) -> Option<u16> {
        self.grammar().field_id_for_name(field).map(|id| id.get())
    }

    fn build_pattern(&self, builder: &PatternBuilder) -> Result<Pattern, PatternError> {
        builder.build(|src| StrDoc::try_new(src, *self))
    }
}

impl LanguageExt for Lang {
    fn get_ts_language(&self) -> TSLanguage {
        self.grammar()
    }
}

/// Replaces the `$` of each metavariable (`$A`, `$$$ARGS`, `$_`, `$$$`) with `expando`; other
/// dollars (inside a string, `$x` in lower case) stay.
fn replace_sigils(query: &str, expando: char) -> String {
    let mut out = String::with_capacity(query.len() + 4);
    let mut chars = query.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '$' {
            out.push(c);
            continue;
        }
        let mut run = 1;
        while run < 3 && chars.peek() == Some(&'$') {
            chars.next();
            run += 1;
        }
        let names = chars
            .peek()
            .is_some_and(|n| n.is_ascii_uppercase() || *n == '_');
        let sigil = if names || run == 3 { expando } else { '$' };
        for _ in 0..run {
            out.push(sigil);
        }
    }
    out
}

/// What a `lang` option selects.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Selection {
    /// Every supported file, each in its own language.
    All,
    /// One language family: TypeScript includes `.tsx` and TypeScript blocks of `.vue` files,
    /// JavaScript the JavaScript blocks; C++ reads `.h` as C++.
    Lang(Lang),
    /// The script blocks of `.vue` files only.
    Vue,
}

/// How a file is parsed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileKind {
    /// The whole file in one language.
    Plain(Lang),
    /// A Vue single-file component: its `<script>` blocks.
    Vue,
}

/// The names `lang` accepts besides [`Lang::name`].
const ALIASES: [(&str, Lang); 15] = [
    ("ts", Lang::TypeScript),
    ("js", Lang::JavaScript),
    ("jsx", Lang::JavaScript),
    ("py", Lang::Python),
    ("rs", Lang::Rust),
    ("golang", Lang::Go),
    ("kt", Lang::Kotlin),
    ("c#", Lang::CSharp),
    ("cs", Lang::CSharp),
    ("c++", Lang::Cpp),
    ("cxx", Lang::Cpp),
    ("cc", Lang::Cpp),
    ("rb", Lang::Ruby),
    ("sh", Lang::Bash),
    ("shell", Lang::Bash),
];

impl Selection {
    /// Reads a `lang` option: a language name or a common alias, any case.
    ///
    /// # Errors
    ///
    /// The name is not a supported language; the message lists them.
    pub fn parse(name: Option<&str>) -> Result<Self, String> {
        let Some(name) = name.map(str::trim).filter(|n| !n.is_empty()) else {
            return Ok(Self::All);
        };
        let lower = name.to_ascii_lowercase();
        if lower == "vue" {
            return Ok(Self::Vue);
        }
        Lang::ALL
            .into_iter()
            .find(|l| l.name() == lower)
            .or_else(|| ALIASES.iter().find(|(a, _)| *a == lower).map(|(_, l)| *l))
            .map(Self::Lang)
            .ok_or_else(|| {
                format!(
                    "`{name}` is not a supported language. Supported: {}, vue.",
                    Lang::ALL.map(Lang::name).join(", ")
                )
            })
    }

    /// How a file with this name is parsed under this selection, or `None` when the selection
    /// leaves it out (or no grammar reads it).
    #[must_use]
    pub fn file_kind(self, file_name: &str) -> Option<FileKind> {
        let ext = file_name.rsplit_once('.').map(|(_, e)| e)?;
        if ext.eq_ignore_ascii_case("vue") {
            return matches!(
                self,
                Self::All | Self::Vue | Self::Lang(Lang::TypeScript | Lang::JavaScript | Lang::Tsx)
            )
            .then_some(FileKind::Vue);
        }
        let lang = Lang::from_extension(ext)?;
        match self {
            Self::All => Some(FileKind::Plain(lang)),
            Self::Vue => None,
            Self::Lang(Lang::TypeScript) => {
                matches!(lang, Lang::TypeScript | Lang::Tsx).then_some(FileKind::Plain(lang))
            }
            Self::Lang(Lang::Cpp) if ext.eq_ignore_ascii_case("h") => {
                Some(FileKind::Plain(Lang::Cpp))
            }
            Self::Lang(wanted) => (lang == wanted).then_some(FileKind::Plain(lang)),
        }
    }

    /// Whether a script block in this language is searched.
    #[must_use]
    pub fn takes_block(self, block: Lang) -> bool {
        match self {
            Self::All | Self::Vue => true,
            Self::Lang(Lang::TypeScript) => matches!(block, Lang::TypeScript | Lang::Tsx),
            Self::Lang(wanted) => wanted == block,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sigils_become_the_expando_only_for_metavariables() {
        assert_eq!(replace_sigils("foo($A, $$$REST)", 'µ'), "foo(µA, µµµREST)");
        assert_eq!(replace_sigils("f($_, $$$)", 'µ'), "f(µ_, µµµ)");
        assert_eq!(replace_sigils("\"$x\" + $Y", 'µ'), "\"$x\" + µY");
        assert_eq!(replace_sigils("cost $5", 'µ'), "cost $5");
        assert_eq!(replace_sigils("$$", 'µ'), "$$");
    }

    #[test]
    fn every_grammar_loads() {
        for lang in Lang::ALL {
            assert!(lang.grammar().node_kind_count() > 0, "{}", lang.title());
            assert_eq!(Selection::parse(Some(lang.name())), Ok(Selection::Lang(lang)));
        }
    }

    #[test]
    fn extensions_names_and_selections() {
        assert_eq!(Lang::from_extension("TSX"), Some(Lang::Tsx));
        assert_eq!(Lang::from_extension("h"), Some(Lang::C));
        assert_eq!(Lang::from_extension("kts"), Some(Lang::Kotlin));
        assert_eq!(Lang::from_extension("md"), None);
        assert_eq!(Selection::parse(Some("C++")), Ok(Selection::Lang(Lang::Cpp)));
        assert_eq!(Selection::parse(Some("C#")), Ok(Selection::Lang(Lang::CSharp)));
        assert_eq!(Selection::parse(None), Ok(Selection::All));
        assert!(Selection::parse(Some("cobol")).is_err());
        let ts = Selection::Lang(Lang::TypeScript);
        assert_eq!(ts.file_kind("a.tsx"), Some(FileKind::Plain(Lang::Tsx)));
        assert_eq!(ts.file_kind("a.vue"), Some(FileKind::Vue));
        assert_eq!(ts.file_kind("a.js"), None);
        assert_eq!(
            Selection::Lang(Lang::Cpp).file_kind("x.h"),
            Some(FileKind::Plain(Lang::Cpp))
        );
        assert_eq!(Selection::All.file_kind("x.h"), Some(FileKind::Plain(Lang::C)));
        assert_eq!(Selection::Vue.file_kind("x.ts"), None);
        assert_eq!(Selection::All.file_kind("README"), None);
        assert!(ts.takes_block(Lang::Tsx) && !ts.takes_block(Lang::JavaScript));
    }
}
