//! A pattern, checked and compiled once per language it meets.

use std::sync::OnceLock;

use ast_grep_core::matcher::PatternNode;
use ast_grep_core::meta_var::MetaVariable;
use ast_grep_core::replacer::TemplateFix;
use ast_grep_core::tree_sitter::StrDoc;
use ast_grep_core::{Language, Pattern, PatternError};

use crate::lang::{COUNT, Lang};
use crate::syntax;
use crate::text::{LineIndex, clip};

/// What a query looks for: a pattern of code with metavariables, optionally the node kind to
/// take from it (`selector`) when the pattern is a larger snippet giving context.
pub struct Query {
    pattern: String,
    selector: Option<String>,
    compiled: [OnceLock<Result<Pattern, String>>; COUNT],
}

impl std::fmt::Debug for Query {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Query")
            .field("pattern", &self.pattern)
            .field("selector", &self.selector)
            .finish_non_exhaustive()
    }
}

impl Query {
    /// A query; the pattern is compiled per language on first use ([`Query::compile`]).
    ///
    /// # Errors
    ///
    /// The pattern or the selector is empty.
    pub fn new(pattern: &str, selector: Option<&str>) -> Result<Self, String> {
        if pattern.trim().is_empty() {
            return Err("`pattern` is empty.".into());
        }
        let selector = match selector.map(str::trim) {
            Some("") => return Err("`selector` is empty; leave it out or name a node kind.".into()),
            other => other.map(str::to_owned),
        };
        Ok(Self {
            pattern: pattern.trim().to_owned(),
            selector,
            compiled: [const { OnceLock::new() }; COUNT],
        })
    }

    /// The pattern as given.
    #[must_use]
    pub fn pattern(&self) -> &str {
        &self.pattern
    }

    /// The pattern compiled for `lang`, or why it cannot be (said for the model).
    ///
    /// # Errors
    ///
    /// The pattern is not valid code of the language, is several nodes, is a bare
    /// metavariable, or the selector names no node of it.
    pub fn compile(&self, lang: Lang) -> Result<&Pattern, &str> {
        let index = lang.index();
        self.compiled[index]
            .get_or_init(|| self.build(lang))
            .as_ref()
            .map_err(String::as_str)
    }

    fn build(&self, lang: Lang) -> Result<Pattern, String> {
        let source = lang.pre_process_pattern(&self.pattern);
        let doc = StrDoc::try_new(&source, lang)
            .map_err(|e| format!("The pattern could not be parsed as {}: {e}", lang.title()))?;
        if let Some(at) = syntax::first_error(doc.tree.root_node(), false) {
            let index = LineIndex::new(&source);
            let (line, column) = index.position(at);
            let shown = index.line(line);
            return Err(format!(
                "The pattern is not valid {} code: syntax error at line {line}, column {column} (`{}`). Write a complete expression, statement or declaration; for a fragment that needs surrounding code (an annotation, a method, an object member), write the surrounding code and name the node with `selector`.",
                lang.title(),
                clip(shown.trim(), 80)
            ));
        }
        let pattern = match &self.selector {
            None => Pattern::try_new(&self.pattern, lang),
            Some(selector) => Pattern::contextual(&self.pattern, selector, lang),
        }
        .map_err(|e| explain(&e, lang, self.selector.as_deref()))?;
        if let PatternNode::MetaVar { meta_var } = &pattern.node
            && !matches!(meta_var, MetaVariable::Multiple | MetaVariable::MultiCapture(_))
        {
            return Err("The pattern is a single metavariable, which matches every node. Give it structure (a call, a declaration) or use `selector` with code around it.".into());
        }
        Ok(pattern)
    }

    /// The rewrite template for `lang`, after checking that every metavariable it uses is one
    /// the pattern captures.
    ///
    /// # Errors
    ///
    /// The pattern does not compile for `lang`, or the template uses a metavariable the
    /// pattern does not capture.
    pub fn template(&self, lang: Lang, template: &str) -> Result<TemplateFix, String> {
        let pattern = self.compile(lang).map_err(str::to_owned)?;
        let Ok(fix) = TemplateFix::try_new(template, &lang);
        let defined = pattern.defined_vars();
        let mut missing: Vec<&str> = fix
            .used_vars()
            .into_iter()
            .filter(|v| !defined.contains(v))
            .collect();
        if !missing.is_empty() {
            missing.sort_unstable();
            let names: Vec<String> = missing.iter().map(|v| format!("${v}")).collect();
            return Err(format!(
                "`rewrite` uses {}, which the pattern does not capture. Captures are written $NAME (one node) or $$$NAME (several) in the pattern; $_ and $$$ match without capturing.",
                names.join(", ")
            ));
        }
        Ok(fix)
    }

    /// The order in which captures are listed: by their first place in the pattern.
    pub(crate) fn capture_rank(&self, name: &str) -> usize {
        self.pattern
            .match_indices(name)
            .find(|(i, _)| self.pattern[..*i].ends_with('$'))
            .map_or(usize::MAX, |(i, _)| i)
    }
}

fn explain(error: &PatternError, lang: Lang, selector: Option<&str>) -> String {
    match error {
        PatternError::MultipleNode(_) => format!(
            "The pattern is several {} nodes (statements or declarations). Search for one node, or give the code around it and name the node to match with `selector`.",
            lang.title()
        ),
        PatternError::NoContent(_) => "The pattern has no code to match.".into(),
        PatternError::RootMultiMetaVar(_) => {
            "A pattern cannot be only $$$NAME; put it inside a larger pattern.".into()
        }
        PatternError::InvalidKind(_) => format!(
            "`{}` is not a node kind of {}.",
            selector.unwrap_or_default(),
            lang.title()
        ),
        PatternError::NoSelectorInContext { .. } => format!(
            "The pattern contains no `{}` node in {}.",
            selector.unwrap_or_default(),
            lang.title()
        ),
        PatternError::Parse(e) => format!("The pattern could not be parsed as {}: {e}", lang.title()),
    }
}
