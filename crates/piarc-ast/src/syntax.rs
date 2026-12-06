//! Syntax errors in a tree: tree-sitter recovers from them with `ERROR` nodes (text it could
//! not place) and missing nodes (a token it had to assume, like a `;`).

use tree_sitter::Node;

/// The byte offset of the first syntax error under `root`, in document order. Missing nodes
/// count only with `missing`: a pattern such as `call($A)` in Java lacks its `;` and is still
/// one complete node.
pub(crate) fn first_error(root: Node<'_>, missing: bool) -> Option<usize> {
    if !root.has_error() {
        return None;
    }
    let mut cursor = root.walk();
    loop {
        let node = cursor.node();
        if node.is_error() || (missing && node.is_missing()) {
            return Some(node.start_byte());
        }
        if node.has_error() && cursor.goto_first_child() {
            continue;
        }
        loop {
            if cursor.goto_next_sibling() {
                break;
            }
            if !cursor.goto_parent() {
                return None;
            }
        }
    }
}

/// Whether `node` is inside a syntax error or contains one.
pub(crate) fn touches_error(node: Node<'_>) -> bool {
    if node.has_error() {
        return true;
    }
    let mut parent = node.parent();
    while let Some(p) = parent {
        if p.is_error() {
            return true;
        }
        parent = p.parent();
    }
    false
}
