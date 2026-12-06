//! The script blocks of a Vue single-file component.
//!
//! The file is read with the HTML grammar; each top-level `<script>` element's text is a
//! region parsed on its own in the block's language (`lang="ts"` TypeScript, `lang="tsx"`
//! TSX, otherwise JavaScript, which includes JSX). The template and styles are not searched.

use tree_sitter::{Node, Parser};

use crate::lang::Lang;

/// A part of a file parsed in one language.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Region {
    pub start: usize,
    pub end: usize,
    pub lang: Lang,
}

/// What reading a component found.
pub(crate) struct Blocks {
    pub regions: Vec<Region>,
    /// Script blocks in a language without a grammar here (`lang="coffee"`).
    pub skipped: Vec<String>,
}

/// The script blocks of `text`.
pub(crate) fn script_blocks(text: &str) -> Blocks {
    let mut blocks = Blocks {
        regions: Vec::new(),
        skipped: Vec::new(),
    };
    let mut parser = Parser::new();
    if parser.set_language(&tree_sitter_html::LANGUAGE.into()).is_err() {
        return blocks;
    }
    let Some(tree) = parser.parse(text, None) else {
        return blocks;
    };
    let root = tree.root_node();
    let mut cursor = root.walk();
    for element in root.named_children(&mut cursor) {
        if element.kind() != "script_element" {
            continue;
        }
        let mut inner = element.walk();
        let children: Vec<Node<'_>> = element.named_children(&mut inner).collect();
        let Some(body) = children.iter().find(|c| c.kind() == "raw_text") else {
            continue;
        };
        let declared = children
            .iter()
            .find(|c| c.kind() == "start_tag")
            .and_then(|tag| attribute(*tag, text, "lang"));
        let lang = match declared.as_deref().map(str::to_ascii_lowercase).as_deref() {
            None | Some("js" | "javascript" | "jsx" | "") => Lang::JavaScript,
            Some("ts" | "typescript") => Lang::TypeScript,
            Some("tsx") => Lang::Tsx,
            Some(other) => {
                blocks.skipped.push(other.to_owned());
                continue;
            }
        };
        blocks.regions.push(Region {
            start: body.start_byte(),
            end: body.end_byte(),
            lang,
        });
    }
    blocks
}

/// The value of attribute `name` on a start tag.
fn attribute(tag: Node<'_>, text: &str, name: &str) -> Option<String> {
    let mut cursor = tag.walk();
    for attr in tag.named_children(&mut cursor) {
        if attr.kind() != "attribute" {
            continue;
        }
        let mut inner = attr.walk();
        let parts: Vec<Node<'_>> = attr.named_children(&mut inner).collect();
        let named = parts
            .iter()
            .find(|p| p.kind() == "attribute_name")
            .and_then(|n| text.get(n.byte_range()))
            .is_some_and(|n| n.eq_ignore_ascii_case(name));
        if !named {
            continue;
        }
        let value = parts.iter().find_map(|p| match p.kind() {
            "attribute_value" => text.get(p.byte_range()),
            "quoted_attribute_value" => text
                .get(p.byte_range())
                .map(|v| v.trim_matches(|c| c == '"' || c == '\'')),
            _ => None,
        });
        return Some(value.unwrap_or("").to_owned());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_top_level_script_blocks_with_their_languages() {
        let text = r#"<template>
  <div @click="go(1)" :title="msg">{{ msg }}</div>
  <MyWidget v-slot:header />
</template>

<script setup lang="ts">
const msg: string = 'hi'
</script>

<script>
export default { name: 'X' }
</script>

<script lang="coffee">
x = 1
</script>

<style scoped>
.a { color: red }
</style>
"#;
        let blocks = script_blocks(text);
        let langs: Vec<Lang> = blocks.regions.iter().map(|r| r.lang).collect();
        assert_eq!(langs, [Lang::TypeScript, Lang::JavaScript]);
        assert_eq!(
            &text[blocks.regions[0].start..blocks.regions[0].end],
            "\nconst msg: string = 'hi'\n"
        );
        assert_eq!(blocks.skipped, ["coffee"]);
    }
}
