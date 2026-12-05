# piarc-edit

`Edit` 的行锚点与补丁格式的编辑引擎（ADR-0146，[设计增补](../../docs/architecture/addenda/adaptive-edit.md)）：解析输入、按行标签与本会话版本历史定位锚点、按上下文定位补丁 hunk、按整行拼接并保留未触及行的字节与换行，给出拒绝的原因、给模型的说明与要展示的行。纯文本处理，不依赖任何 workspace crate。不负责文件读写、编码、新鲜度与审批（Core：`piarc-fs` 的 `rewrite` 与 `tool_io::edits`），不负责替换格式（Pi 的 edit），不负责为模型选格式（Agent Host 的 `tools/edit-format.ts`）。

## 命令

| 命令 | 用途 |
|---|---|
| `cargo test -p piarc-edit` | 单元测试（拼接与换行、行映射、版本历史、行锚点的各种拒绝与移行、补丁的四级比较与缩进调整）与 `tests/tag_vectors.rs` |
| `PIARC_UPDATE_EDIT_VECTORS=1 cargo test -p piarc-edit --test tag_vectors` | 重写 `tests/edit/tag-vectors.json`；改了标签算法才需要，审阅后提交，并同步 `agent-host/src/tools/anchors.ts` |
| `cargo clippy -p piarc-edit --all-targets -- -D warnings` | lint |
| `node scripts/harness-eval/edit-bench.mjs --mode offline` | 编辑基准（离线）：构建 `examples/edit-bridge.rs`，在 `tests/edit-bench/` 的任务上比较三种格式与常见错误；`--mode live` 调用真实模型，先征得用户同意（`docs/engineering/testing.md` 第 8 节） |

## 不变量

- 标签算法（`tag.rs`）与 Agent Host 的 `anchors.ts` 逐字节一致：忽略行尾 ASCII 空白、FNV-1a 32 位、`h ^ h >> 16`、模 676、两个小写字母。两边都跑共享向量。
- 只在精确可证时写入：锚点的标签必须等于所指行的标签；较早版本的落点经行映射移动，穿过之后被改过的行即拒绝；两种解读落点不同即拒绝。不要加入"在附近找同标签的行"之类的自动修正。
- 行的切分与 Read 的编号一致：行以 `\n` 结束（前面的 `\r` 属于换行），末尾换行之后的空余不是一行，单独的 `\r` 留在行内。
- 拼接保留未触及行的原字节与各自的换行；新行用被替换的第一行（插入时前一行）的换行；原文件末行没有换行的，结果末行也没有。
- 拒绝信息写给模型：发生了什么、看哪些行、下一步做什么（`outcome.rs` 的 `Rejection`）。

## 易错点

- `body_lines` 忽略文本末尾的一个换行：要以空行结尾的新内容需要两个换行。评测的 oracle 与提示词都按这个规则写。
- `History::transition` 要求写入前的内容就是最新版本，否则从头开始；调用方给的摘要（Core 用文件字节的 SHA-256）必须与 `apply` 收到的 `current` 同一口径。
- 补丁比较的级别按顺序尝试，第一个有匹配的级别决定结果；同级多处匹配时只用 unified 头的起始行在 20 行内唯一最近的一处消歧。
