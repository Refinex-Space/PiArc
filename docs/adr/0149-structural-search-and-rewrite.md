# 0149. 结构化代码搜索与改写：Core 用 tree-sitter 语法与 ast-grep 匹配，`AstGrep` 查询与预览，`AstEdit` 改写按文件裁决后由 Core 写入

- 状态：已接受（维护者在任务中要求直接落地，2026-12-06）
- 日期：2026-12-06
- 取代：无
- 相关：补充架构第 6.1.4 节（工具清单）、第 7.1 节（crate）、第 7.4 节（AHP）；ADR-0004、ADR-0027、ADR-0031、ADR-0036、ADR-0044、ADR-0148；[设计增补](../architecture/addenda/structural-search.md)

## 背景

智能体做批量重构、API 迁移、改调用形态时只有 Grep、Edit 与 LSP 三种手段。Grep 按文本匹配，分不清代码与注释、字符串，参数跨行、空格不同就漏；逐处 Edit 慢且容易漏改、改错；LSP 的重命名只管一个符号，改不了"所有 `request.get(url, opts)` 换成 `http.get(url, opts)`"这类按形态的变更，而且依赖已安装、已就绪的语言服务器。

oh-my-pi 的 `ast_grep`、`ast_edit`（`reference/oh-my-pi/crates/ast`、`crates/natives/src/ast.rs` 与 `docs/tools/ast-*.md`，只作行为参考，不复制代码与提示词）证明了 ast-grep 的模式语法对模型可用：元变量 `$NAME`、`$$$NAME`，按语言解析文件，编辑先预览再应用。它也有我们要补的缺口：预览与应用之间只比较替换次数；解析出错的文件被静默跳过，改写可能只覆盖一部分文件；改写后的结果不再解析；多目标时一部分写入后失败不回滚；写入绕过审批、diff 与检查点。

PiArc 的约束与 LSP（ADR-0148）相同：Agent Host 不碰文件系统（ADR-0004），文件写入必须经 Core 的新鲜度检查、审批、diff 与检查点（ADR-0027、ADR-0031、ADR-0044），文件工具经获准的目录句柄读写（ADR-0036）。

## 决策

1. **引擎在 Core**。新功能 crate `piarc-ast`（不依赖任何 workspace crate）：语言、模式校验、单文件搜索与改写，只处理解码后的文本。匹配用 ast-grep-core 0.51.3（MIT），它与 Bash 分析共用 tree-sitter 0.27 运行库；语言适配（`Language` 实现、元变量符号替换）是 PiArc 自写的，不用 ast-grep-language（它把二十多种语法一起编进来）。文件的查找与读取在 `piarc-fs::visit_sources`（与 Grep 相同的忽略规则，经遍历的目录句柄读），Core 的 `tool_io::ast` 编排：遍历在一个线程、解析在至多 8 个工作线程，结果按路径排序。
2. **语言**：TypeScript、TSX、JavaScript（含 JSX）、Python、Rust、Go、Java、Kotlin、C#、C、C++、PHP、Ruby、Swift、Bash，加上 Vue 单文件组件的 `<script>` 块（用 HTML 语法找顶层脚本块，按 `lang` 以 TypeScript、TSX 或 JavaScript 解析，模板与样式不搜索）。每个文件按扩展名选语法；`lang` 只保留一种（TypeScript 含 `.tsx` 与 Vue 的 TS 块，C++ 把 `.h` 当 C++）。`$` 不能作标识符开头的语言（Python、Rust、Go、Kotlin、C#、C、C++、PHP、Ruby、Swift、Bash）在解析模式前把元变量的符号换成 `µ`，改写模板一律用 `$`。
3. **模式校验**：模式必须能按该语言无错误地解析（缺分号这类"缺失"节点除外）、是一个节点（或用 `selector` 从更大的代码片段里选出一个节点：注解、类成员、对象属性）、不能只是一个元变量；模板用到的元变量必须是模式捕获的。不合格的模式给出带行列的原因，不搜索、不改写。
4. **`AstGrep`**（只读）：模式、`path`（工作区内的文件或目录）、`glob`、`lang`、`selector`、`offset`、`limit`（默认 50，至多 500）。结果按文件列出行:列、匹配所在的源码行（至多 4 行）与捕获，注明有语法错误的文件（坏掉的部分里可能漏匹配）、模式在哪种语言里不成立、超过 4 MiB 未搜索的文件、被 `Read` 拒绝规则排除的文件数与遍历上限。带 `rewrite` 时是预览：列出每处替换的前后，不写任何文件，并给出 `previewId`：全部改动文件的路径与前后内容的哈希。
5. **`AstEdit`**：同样的范围参数加 `rewrite` 与可选 `previewId`。改写是**全有或全无**：范围没有搜索完（超过 10 万个候选文件、被取消）、任何一个有匹配的文件有语法错误、任何一个改写后的文件不能无错误地解析、文件编码装不下新文本、改动文件超过 500 个、给了 `previewId` 而当前文件算出的改动与它不同，都整体拒绝、不写任何文件，并列出原因与文件。嵌套在另一处匹配里的匹配保留原样（外层被替换），结果说明数量，再运行一次即可。改写结果与原文相同的匹配不算改动。插入的换行跟随文件（主要是 `\r\n` 的文件写 `\r\n`），多行模板的缩进跟随匹配位置。
6. **权限**：`AstGrep`、`AstEdit` 在工具闸门处按宿主工具裁决（它们自己的 deny、ask 规则与 PreToolUse hooks 照常生效），与 `LSP` 一样在只读列表里。读取：文件根外的路径拒绝；`Read(…)` deny 规则覆盖的文件在遍历时排除并计数。写入：计划好的每个文件走与 `Edit` 该文件相同的阶梯（deny、ask、allow 规则、模式、受保护路径），最严的结论生效；任一文件被拒绝或处于计划模式则整体拒绝；需要用户决定时发一张审批卡，列出每个文件的 diff（`ApprovalRequest.files`），只有"仅本次允许"与"拒绝"。这套逻辑由 ADR-0148 的 `policy/lsp.rs` 泛化为 `policy/planned.rs`，LSP 与 AstEdit 共用。
7. **写入、回退与检查点**：计划记下每个文件读到的字节的哈希；获准后先核对全部哈希（任何一个变了就整体放弃），再经 `piarc_fs::replace` 逐个写入，旧内容进本回合的检查点；某个文件写入失败时把已写的文件放回。这段由 ADR-0148 的 `lsp/edits.rs` 移到 `tool_io/planned.rs`，两个工具共用。回退本回合即整体撤销这次改写。审计：卡片的裁决是 `kind: "permission"`（`detail.tool` 为 `AstEdit`），写入后另记一行 `kind: "astEdit"`（模式、模板、替换数与文件清单）。
8. **结果验证**：每个改动文件在写入前已重新解析且没有语法错误；写入后通知已打开这些文件的语言服务器，并向已在运行、空闲的服务器取前 10 个文件的错误（合计至多 5 秒，不为此启动服务器），有错误时附在结果后。
9. **资源**：单个文件至多 4 MiB；候选文件至多 10 万个；搜索收集至多 2 万处匹配（之后计数为下限并说明）；回合中断与连接断开在下一个文件处停止。
10. **桌面**：`AstGrep` 在工具组里的动词是"搜索"，`AstEdit` 是"重构"，对象是模式；多文件改写的审批卡标题与逐文件 diff、transcript 展开后的逐文件 diff 复用 ADR-0148 的 `ApprovalRequest.files` 与 `dynamicToolCall.changes`。

## 备选方案

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| 在 Agent Host 里用 `@ast-grep/napi` | 现成的 Node 绑定 | Agent Host 不能读文件（ADR-0004）；写入仍要回到 Core；再加一份原生模块与它自己的语法包 | 否决 |
| 依赖 `ast-grep-language` | 语言适配现成 | 二十多种语法全部编入，tree-sitter 版本随它走 | 否决：自写约 200 行适配，只编入选定的语法 |
| 用 tree-sitter 查询语言（S-expression）作为模型输入 | 不需要 ast-grep | 模型写查询远不如写代码模式可靠；捕获与改写要自己实现 | 否决 |
| 像 oh-my-pi 那样预览后必须再调用一次 `resolve` | 每次写入前都有预览 | PiArc 由用户在审批卡上看 diff；自动模式下用 `previewId` 由模型自选；强制两步多一次往返 | 否决：预览是 `AstGrep` 的 `rewrite`，`previewId` 可选 |
| 解析出错的文件跳过、其余照改 | 改得多 | 迁移只做了一部分且看不出来 | 否决：全有或全无，列出文件让模型缩小范围或先修复 |
| 改写后不重新解析 | 快 | 模板写错会留下不能编译的代码 | 否决 |
| 为语法体积只收 7 种语言 | 安装包更小 | 维护者要求不以能力换体积 | 否决：收 15 种 |

## 后果

- 新增 crate `piarc-ast`（`crates/deps-rules.json` 的功能层）、`piarc-fs::visit_sources`、AHP 方法 `ast/search`、`ast/edit`（能力 `ast`）与输入类型 `AstGrepInput`、`AstEditInput`；`policy/lsp.rs` 更名为 `policy/planned.rs`，LSP 的写入移到 `tool_io/planned.rs`，行为不变。
- 语法的解析表编入 Core 的 `.node`：发布构建下 15 种语法合计约 20 MB（数据为主，安装包里压缩），安装后体积随之增加；维护者已同意提高预算，第 11 章的数值随下一次 Nightly 测量更新。
- 已知限制：Rust 的宏参数是记号树，`$X` 在宏调用里只匹配一个记号；类型实参、装饰器、注解等是结构的一部分（`parse<T>(x)` 不匹配 `parse($A)`）；语法落后于语言新语法的文件会报语法错误并被改写拒绝；`AstEdit` 按语法改写，不知道名字指向什么（单个符号的重命名用 LSP）；Vue 只搜索脚本块；嵌套匹配要再运行一次。
