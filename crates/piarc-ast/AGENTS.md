# piarc-ast

结构化代码搜索与改写的引擎（ADR-0149，[设计增补](../../docs/architecture/addenda/structural-search.md)）：语言与语法（`lang`：15 种语言的 tree-sitter 语法、扩展名、`lang` 选项、元变量符号在 `$` 不能作标识符的语言里换成 `µ`）、Vue 单文件组件的脚本块（`vue`，HTML 语法找顶层 `<script>`）、模式（`query`：按语言编译一次，校验能解析、是一个节点或带 `selector`、不是单独的元变量，模板只用模式捕获的元变量）、单文件搜索（`search`）与改写（`rewrite`：外层匹配替换、嵌套计数、有匹配的部分有语法错误时拒绝、结果重新解析、换行跟随文件）。匹配由 ast-grep-core 完成。不依赖任何 workspace crate；不负责文件的查找、读写、编码、权限、审批与检查点（`piarc-fs` 的 `visit_sources` 与 `piarc-core::tool_io::ast`）。

## 命令

| 命令 | 用途 |
|---|---|
| `cargo test -p piarc-ast` | 单元测试与 `tests/engine.rs`：15 种语言的匹配、注释与字符串不匹配、元变量与重复名、`selector`、模式与模板的校验、改写与格式、嵌套、语法错误、CRLF、Vue 脚本块、字符列 |
| `cargo clippy -p piarc-ast --all-targets -- -D warnings` | lint |
| `cargo run --release -p piarc-ast --example ast-probe -- <目录> [模式] [模板]` | 开发用：在真实源码树上按语言统计文件、有语法错误的文件（语法对这份代码的覆盖）与耗时；给模式时列出匹配，给模板时统计会改的文件与会被拒绝的文件；不写文件 |

## 不变量

- 新增语言：`Lang` 加一项（`ALL`、`COUNT`、名称、扩展名、`expando`、语法），`ALIASES` 按需加别名，`tests/engine.rs` 的语言表加一行真实写法；语法 crate 在根 `Cargo.toml` 精确锁定，必须依赖 `tree-sitter-language` 0.1（与 tree-sitter 0.27 兼容），许可证在 `deny.toml` 白名单内。每种语法的解析表都编进 Core，安装后体积会随之增加。
- 模式里的 `$` 只在元变量处（`$` 后接大写字母或 `_`，或 `$$$`）换成 `µ`；字符串里的 `$x`、`$5` 不动。模板是纯文本，一律用 `$`。
- 位置：行从 1 起，列按 Unicode 字符从 1 起（`text::LineIndex`），与其他文件工具一致。
- 改写的拒绝只有两种：有匹配的区域有语法错误（`SourceSyntax`），或改写后的区域不能无错误地解析（`ResultSyntax`）。没有匹配的区域里的语法错误只记在 `Rewritten.syntax`。

## 易错点

- `StrDoc::new`、`Root::str`、`Pattern::new` 在 ast-grep-core 里会 panic：一律用 `try_new`；`Node::after`、`before` 是 `todo!()`，不要用。
- `find_all` 按先序返回全部匹配，包括嵌套在另一处匹配里的；改写时按 `range.start < last_end` 跳过并计数。
- PHP 用 `LANGUAGE_PHP_ONLY`（文件开头的 `<?php` 照样能解析）：完整的 PHP 语法把不带 `<?php` 的模式当作 HTML 文本。
- Rust 的宏参数是记号树：`assert_eq!($A, $B)` 里的 `$A` 只匹配一个记号。
