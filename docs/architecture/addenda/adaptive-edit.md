# 设计增补：自适应编辑引擎

- 状态：已实现（ADR-0146）
- 日期：2026-12-05
- 相关：架构第 6.1.1、6.1.2、7.4 节；ADR-0027、0031、0036、0044；[调研](../../research/2026-12-adaptive-edit.md)

`Edit` 有三种输入格式，按会话的模型选一种。三种格式共用同一组文件不变量，区别只在模型怎样指明要改的位置。

## 1. 格式

| 格式 | 参数 | 模型怎样指明位置 | 执行 |
|---|---|---|---|
| `replace`（默认） | `path`、`edits: [{ oldText, newText }]`、`replaceAll?` | 逐字复写旧文本 | Pi 的 edit（Agent Host），Core 用 `tool_io::policy::edit` 核对结果 |
| `anchored` | `path`、`edits: [{ op, start, end?, text? }]` | Read 显示的锚点 `行号:标签` | `piarc-edit`（Core，`fs/edit`） |
| `patch` | `path`、`patch` | 上下文行与被删行 | `piarc-edit`（Core，`fs/edit`） |

`op` 的含义：`replace` 把 `start`..`end`（含两端，`end` 缺省为 `start`）换成 `text`；`delete` 删掉这些行；`insert_after`、`insert_before` 把 `text` 插在 `start` 行之后或之前，`insert_after` 的 `start: "0"` 表示文件开头。`text` 是新行的完整内容，任何换行风格都可以，末尾一个换行被忽略（所以末尾留空行要写两个换行）。一次调用的全部条目指同一版本的文件，不能重叠。

补丁的 hunk 以 `@@` 开头，`@@` 之后可以写 `-起始行,行数 +…`（unified 头）或要改处上方某一行的文字（定位行）。行首空格为上下文，`-` 为删除，`+` 为新增；空行视为空的上下文行，缺少前缀的行按上下文读并给出提示。接受 `*** Begin Patch` / `*** Update File:` / `*** End Patch` 信封与 `---`/`+++` 头，信封里的文件必须就是 `path`；`*** End of File` 把 hunk 固定在文件末尾；新建、删除、移动文件被拒绝（改用 Write 与 shell）。

## 2. 行锚点

Read 在行锚点格式下把每行显示为 `12:kq<TAB>文本`。标签是行文本去掉末尾 ASCII 空格、制表、回车、垂直制表、换页后的 UTF-8 字节的 FNV-1a（32 位），`h ^ h >> 16` 后取模 676，写成两个小写字母。两份实现（`piarc_edit::tag`、`agent-host/src/tools/anchors.ts`）跑同一份 `tests/edit/tag-vectors.json`；改算法要同时改两边并重写向量（`PIARC_UPDATE_EDIT_VECTORS=1 cargo test -p piarc-edit --test tag_vectors`），已发出的锚点会随之失效。

标签只表示内容：相同的行共用一个标签。一个锚点的行号指错而标签恰好吻合的概率约 0.15%。

## 3. 定位

### 3.1 行锚点

`piarc_edit::History` 记录本会话对一个文件产生的版本（当前版本之外至多 7 个），每个版本存行标签与到下一版本的行映射（hunk 列表），不存文本。Core 在每次写入后登记：`fs/edit` 用引擎给出的映射，`fs/write`（Write、替换格式的 Edit、NotebookEdit）用 `piarc-diff` 的 hunk 推出映射（降级的 diff 没有 hunk，历史清空）。写入前的内容不是历史里最新的版本时（中间被外部改过），历史重新开始。

一次调用的锚点按以下顺序解读：

1. 当前文本：每个锚点的标签等于它所指行的标签，则这种解读成立；
2. 较早的每个版本：锚点对该版本的行标签成立时，经各版本的映射把位置移到当前文本；替换或删除的范围内有任何一行被之后的编辑改过，或范围中间插入过行，这种解读失败（记为"过期"）；插入只要求锚点那一行未变。

成立且能落到当前文本的解读按落点去重：恰好一种时应用（来自较早版本时附提示）；多种不同落点时拒绝（`ambiguous`），要求重新 Read；没有能落地的解读但有过期解读时拒绝（`stale`），给出该处当前的行；什么都不成立时拒绝（`mismatch`），逐个说明锚点所指行现在的内容与标签，以及附近 40 行内带该标签的行号。引擎从不把锚点移到附近同标签的行上。

完整 Read 一次文件后清空该文件的历史：模型手里已经是当前的锚点，较早版本只会增加歧义。

### 3.2 补丁

每个 hunk 取上下文行与被删行作为要找的连续行，从上一个 hunk 结束处之后查找（有定位行时从该行开始）。比较依次放宽：精确、忽略行尾空白、忽略首尾空白、再按 NFKC 并把弯引号、各种破折号与不换行空格折叠成 ASCII；第一个有匹配的级别决定结果。同级多处匹配时，只有 unified 头的起始行附近 20 行内唯一最近的一处才采用，否则拒绝（`ambiguousMatch`，列出行号）。找不到时说明最长的部分匹配在哪一行断开（`noMatch`）；只在前一个 hunk 之上能找到时说明 hunk 要自上而下排列。

上下文行保留文件原文，只改 `-`、`+` 行。忽略缩进匹配成功时，若文件的缩进与 hunk 的缩进有一致关系（统一多一段前缀、统一少一段前缀、制表与空格的固定换算，或逐级一一对应），新增行按同样的关系调整。

### 3.3 拼接与换行

两种格式都化为整行替换（`Splice`）。没有触及的行按字节保留，自带的换行不变；新行使用被替换的第一行的换行，插入时用前一行的；原文件末行没有换行的，结果末行也没有。结果与原文相同时拒绝（`noChange`）。

## 4. Core 与 Agent Host 的分工

| 步骤 | 位置 |
|---|---|
| 选格式、给出工具定义与描述、Read 的前缀 | Agent Host（`tools/edit-format.ts`、`tools/edit-presentations.ts`、`tools/anchors.ts`） |
| 权限预检、审批卡预览 | Core（`tool_io::policy`，预览调用 `tool_io::edits::preview`） |
| 应用编辑 | Core（`fs/edit` → `tool_io::edits::edit` → `piarc_fs::rewrite` → `piarc_edit::apply`） |
| 结果文本 | Agent Host（`tools/edit.ts` 的 `engineText`），说明文字由引擎写好 |

`fs/edit` 的参数只有会话、路径、调用来源与回合；Core 用该调用的授权里的输入（含 PreToolUse hook 改写后的），授权在这一次请求中被消费。`piarc_fs::rewrite` 与 `fs/write` 共用 `write_inner`：路径锁内检查新鲜度，解码旧文本（去掉 BOM 交给引擎），由引擎推导新文本，按旧编码与 BOM 编码，写入前把旧字节存进检查点，原子替换，登记写入。推导拒绝时返回 `Error::Declined`，文件不动，Core 用引擎的说明组装结果。

文件被外部改过（`Modified`）时，Core 用会话自己的 scope 读一次当前内容，用引擎（不带历史）判断编辑是否仍能应用，取改动处附近的行作为摘录，并把摘录范围登记为一次 Read；结果说明编辑没有应用、这些行现在算作已读，若编辑仍然适用则说明重发即可。读不到（例如需要审批的路径）时只要求重新 Read。

成功的行锚点编辑在结果里附上改动处前后各一行的新锚点（至多 40 行）；补丁按内容定位，不附摘录。

## 5. 格式的选择与切换

`ModelPreferencesStore.editFormat(model, reliability)`：Core 没有 `editEngine` 能力时为 `replace`；否则用户的 `ModelOverride.editFormat`；再否则保守 Tool Profile 的模型为 `replace`；再否则 `providers/harness-policy.ts` 中第一条按模型身份命中的 `editFormat` 规则（ADR-0147 起取代按 `provider/id` 正则的 `EDIT_FORMAT_DEFAULTS`，见[模型 Harness](model-harness.md)第 3 节）；最后 `replace`。默认表内化 oh-my-pi 的路由（调研第 6.1 节）：它退回替换格式的模型族（Codex Spark、Kimi、MiMo、MiniMax、DeepSeek、StepFun、GLM-5.3-Flash、Qwen 3.8）在前，用 `replace`；它默认用锚点格式的 Claude、GPT-5 与 Codex、Gemini、Grok、GLM-4/5、Qwen 3.6/3.7 用 `anchored`；表外的模型用 `replace`。`models/list` 的 `CatalogModel.editFormat` 给出生效值，设置页的"自动"选项显示它。

会话打开时按模型确定 Tool Profile 与格式（`ToolChoice`），两者任一变化都重开会话（与 T29 的 Profile 相同：空闲立即，运行中标 `profileStale`）。每次运行开始前 `noteEditFormat` 比较分支条目 `piarc.editFormat` 与当前格式：没有记录且分支里没有 Edit 调用时只记录；不同则记录并排一条 `editFormat` 提醒，说明现在的参数形状、旧调用用的形状已不可用、需要新前缀时重新 Read。没有记录但分支里有 Edit 调用的旧会话视为 `replace`。

## 6. 评测

`node scripts/harness-eval/edit-bench.mjs` 构建 `piarc-edit` 的 `edit-bridge` 示例（按行 JSON 驱动引擎，语义同 `fs/edit`），打包 `agent-host/src/bench/edit/` 后运行。语料在 `tests/edit-bench/`：6 个自写的源码文件（TypeScript、Python、Rust、Tab 缩进的 Go、CRLF 的 C#、Markdown），30 个任务，按类别覆盖单行、重复上下文、块重写、插入、删除、多处修改、CRLF、无末尾换行与外部并发修改。

- `--mode offline`：为每个任务和格式生成"仔细的模型"会发的载荷，以及常见错误的变体（行尾空白与缩进写错、弯引号、抄进行号前缀、行号多一、范围少一行、最少上下文、拆成多次调用且不重读），经真实工具执行，结果分为精确、拒绝、带提示的错误、静默错误。确定性，秒级完成。
- `--mode live`：真实模型拿到与 PiArc 相同的 Read/Edit 描述、schema、提示行与结果文本，完成任务或达到 10 次请求为止；记录成功（文件与期望逐字节相同）、请求数、读写次数、被拒的编辑与原因、服务商报告的 token。报告给出 Wilson 95% 区间、对替换格式的配对比较（McNemar 精确检验）与平均输出 token 差。密钥只从 `--key-env` 指定的环境变量读取；按测试规范第 8 节，运行前征得用户同意。

按测量改动默认表的条件见调研第 6.2 节。
