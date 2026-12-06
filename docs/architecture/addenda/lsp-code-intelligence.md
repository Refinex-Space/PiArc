# 代码智能（LSP）设计增补

决策见 [ADR-0148](../../adr/0148-lsp-code-intelligence.md)。本文写实现结构、各语言的服务器与支持程度、验证方法与已知限制。行为参考来自 `reference/oh-my-pi` 的 LSP 子系统（只参考行为，不复制代码与提示词）。

## 1. 结构

| 位置 | 职责 |
|---|---|
| `crates/piarc-lsp` | 协议层：`rpc`（分帧与消息分类）、`client`（进程、请求、服务器请求应答、文档同步、诊断、进度与就绪、关闭）、`catalog`（内置服务器与用户设置）、`roots`（项目根）、`position`、`locate`（行号加符号名定位）、`edit`（WorkspaceEdit）、`present`（给模型的文本）、`launch`（无 shell 启动）、`sweep`（无监听的变更扫描） |
| `piarc-core::lsp` | 实例池 `LspService`：每个服务器与项目根一个实例，启动、就绪、崩溃退避、空闲回收、工作区关闭与 Core 关闭时停止，状态快照与 `core/lsp` 事件；`launch.rs` 决定每个实例的程序、参数、环境与初始化选项 |
| `piarc-core::tool_io::lsp` | AHP `lsp/status`、`lsp/run`、`lsp/diagnostics`；查询（`query.rs`）与编辑的计划和写入（`edits.rs`）；Core 写入后通知服务器、命令执行后标记需要扫描 |
| `piarc-core::tool_io::policy::lsp` | 编辑涉及的每个文件按 `Edit` 的阶梯裁决，需要时发多文件审批卡，写审计 |
| `agent-host/src/harness/lsp.ts` | 宿主工具 `LSP`（转发给 `lsp/run`）与写入后诊断的扩展；提示文字在 `harness/prompts/lsp.ts` |
| 桌面 | 设置页 `settings/LspPage.tsx`（`#/settings/lsp`）、IPC `src/main/core/lsp-ipc.ts`、审批卡的多文件 diff、transcript 的查找/检查/重构动词与逐文件 diff |

## 2. 服务器与项目根

| 语言 | 服务器（内置 id） | 项目根 | 说明 |
|---|---|---|---|
| Rust | rust-analyzer（`rust-analyzer`） | 从文件所在包向上第一个声明 `[workspace]` 的 `Cargo.toml`，否则包自己；`rust-project.json` 优先 | 就绪看 `experimental/serverStatus` 的 `quiescent`；`checkOnSave` 关闭，诊断只含 rust-analyzer 自己的分析 |
| TypeScript / JavaScript | `typescript` | 工作区内最外层的 `tsconfig.json`、`jsconfig.json`、`package.json` | 项目或全局 TypeScript ≥ 7 用原生 `tsc --lsp --stdio`；否则 `typescript-language-server`，项目没有 TypeScript 时把它旁边的 TypeScript 作为 `tsserver.fallbackPath`；重命名不引入别名 |
| Vue | Vue Language Server（`vue`）加 TypeScript 伴随服务器 | 最外层的 `package.json`、Vite、Nuxt 配置 | 见第 5 节 |
| Python | basedpyright 或 Pyright（`pyright`） | 最外层的 `pyproject.toml`、`pyrightconfig.json`、`setup.py`、`setup.cfg`、`requirements.txt`、`Pipfile` | 根下有 `.venv`、`venv`、`env` 时把其解释器作为 `python.pythonPath` |
| Go | gopls（`gopls`） | 最外层的 `go.work`，否则最近的 `go.mod` | — |
| C / C++ | clangd（`clangd`） | 最近的 `compile_commands.json`、`compile_flags.txt`、`.clangd`、`CMakeLists.txt` | `--background-index` 会在项目里写 `.cache/clangd/` |
| Java | Eclipse JDT LS（`jdtls`） | 最外层的 `settings.gradle(.kts)`、`pom.xml`、`build.gradle(.kts)`、`.project` | 以 Java 直接启动发行包；Java 取版本最高且 ≥ 21 的 JDK（当前快照要求 25）；就绪看 `language/status` 的 `ServiceReady` |

项目根不超过会话的文件根：worktree 会话有自己的实例，同一仓库里互相独立的项目各有实例，多模块构建在顶层一个实例。

用户级 `lsp` 设置（只读用户文件与托管设置）：

```json
{
  "lsp": {
    "enabled": true,
    "servers": {
      "rust-analyzer": { "enabled": false },
      "jdtls": { "command": "D:/tools/jdtls/bin/jdtls.bat", "env": { "JAVA_HOME": "D:/JDK/25" } },
      "zls": { "command": "zls", "extensions": ["zig"], "rootMarkers": ["build.zig"] }
    }
  }
}
```

内置服务器可改 `enabled`、`command`、`args`、`env`、`initializationOptions`、`settings`（后两者逐键合并）；新增服务器另需 `extensions`，可选 `languageId`、`name`、`rootMarkers`。

## 3. 一次调用

1. Agent Host 的 `tool_call` 闸门把 `LSP` 交给 `policy/evaluate`，按宿主工具裁决（`LSP` 的 deny、ask 规则与 PreToolUse hooks 生效），允许后执行工具，工具发 `lsp/run`，Core 消费同一调用、同一输入的授权。
2. Core 解析输入，定位文件（文件根内、会话可读），按扩展名取服务器，按项目根取实例，必要时启动（未信任的项目在这里拒绝）。
3. 与磁盘同步：命令执行后的扫描结果以 `didChangeWatchedFiles` 送出；打开的文档逐个与磁盘比较，变了的发 `didChange`、`didChangeWatchedFiles` 与 `didSave`；目标文件打开或同步到当前内容。
4. 查询：按行号与符号名算出位置（转换到服务器协商的编码，优先 UTF-8），跨文件的操作等服务器就绪（至多 45 秒），请求失败为内容已变时重试一次，空结果且服务器仍在加载时等加载完再问一次。结果去掉会话不可读的位置，文件根内的位置带源码行，按文件分组、排序、截断。
5. 编辑：见 ADR-0148 第 8 条。写入用 `piarc_fs::replace`（计划时的哈希即期望内容，所以不要求会话先读过这些文件），写完会话的文件状态表忘掉这些文件：再用 Edit 改它们之前要重新读。

## 4. 诊断

- 拉取式（服务器声明 `diagnosticProvider`，如 rust-analyzer）：`textDocument/diagnostic`。
- 推送式：取文本最近一次变化之后的发布；带文档版本的发布立即采用，不带版本的（`typescript-language-server`）在 400 ms 没有更新的发布后采用；超时则答"未及时报告"，不当作没有问题。
- `diagnostics` 操作等服务器就绪后最多再等 10 秒；写入后的 `lsp/diagnostics` 最多 3 秒，只用已经运行且空闲的实例。

## 5. Vue 与它的 TypeScript 伴随服务器

Vue Language Server 3（`@vue/language-server`）只做模板与样式，脚本部分的 TypeScript 语义经 `tsserver/request` 通知交给一个加载了 `@vue/typescript-plugin` 的 tsserver。TypeScript 7 的原生服务器不支持 tsserver 插件，所以伴随服务器是 `typescript-language-server` 配 TypeScript ≤ 6。

Core 为 Vue 项目起两个实例，用户看到的仍是一行"Vue Language Server"（状态、根、重启都按这一行，伴随实例没有自己的行）：

- **伴随实例**（内部 id `typescript-vue`）：程序是 `typescript-language-server`（先找项目的 `node_modules/.bin`，再找 Vue 服务器旁边的，最后找 `PATH`），初始化选项里声明插件 `@vue/typescript-plugin`（位置是 `@vue/language-server` 的包目录，tsserver 从那里向上解析）与 `tsserver.path`（项目的、Vue 服务器旁边的或全局的 TypeScript ≤ 6 的 `lib`）。`.vue` 文件和 Vue 项目里的 `.ts`、`.js` 文件都由它应答，所以跨文件的定义、引用、悬停与重命名在两种文件之间互通，而且整个项目只有这一个 TypeScript 服务器。
- **Vue 实例**：仍然启动，带 `--tsdk=<同一份 TypeScript 的 lib>`，负责模板自己的检查。它发出的 `tsserver/request` 由 `bridge_vue` 经 `workspace/executeCommand` 的 `typescript.tsserverRequest` 转给伴随实例，响应的 `body` 以 `tsserver/response` 送回。vscode-jsonrpc 把单个数组参数包一层，请求是 `[[id, command, args]]`，回答必须同样是 `[[id, body]]`，否则 Vue 服务器丢弃它并永远不答复查询。
- `diagnostics` 在 `.vue` 文件上先问伴随实例（脚本与模板里的类型错误），再在 5 秒预算内合并 Vue 服务器自己的结果（未闭合标签这类模板问题）。
- 项目是不是 Vue 项目看根 `package.json` 的依赖里有没有 `vue` 或 `nuxt`（`roots::uses_vue`）；`.vue` 文件无论如何都走这条路。

找不到 TypeScript ≤ 6 或 `typescript-language-server` 时不起伴随实例：Vue 服务器照常启动，`tsserver/request` 得到 `null`（不挂起），退回它自己的推断项目——单文件内的功能可用，跨文件的 TypeScript 信息不可用，原因写在设置页该服务器的状态里。

## 6. 验证

| 层 | 内容 | 命令 |
|---|---|---|
| 协议单测 | 分帧、消息分类、位置编码换算（UTF-8/16/32）、符号定位、WorkspaceEdit 解析与应用（顺序、重叠、同位插入、CRLF）、目录与用户设置、项目根、启动解析（npm 包装脚本、jdtls、`PATH` 跳过工作区）、变更扫描、结果呈现 | `cargo test -p piarc-lsp` |
| 协议夹具 | 进程内脚本化服务器：握手与 UTF-8 协商、服务器请求应答与动态注册、全文同步与版本、诊断按版本或静默采用、超时取消与退出、命令编辑的收集、进度与关闭 | `cargo test -p piarc-lsp --test client` |
| Core 夹具 | 玩具语言服务器（`crate::lsp::mock`，UTF-16 位置）经真实的闸门、裁决、卡片、`replace`、审计：跨文件导航与 `Read` 拒绝过滤、多文件重命名的卡片与写入（CRLF 保持）、Edit 拒绝规则整体拒绝、Accept edits 与 Plan 模式、计划后文件被改则整体放弃、移动文件改 import、代码操作、未信任不启动、崩溃重启与放弃、状态；Vue 的伴随实例（`.vue` 与 `.ts` 同一个服务器、转发的往返、与 Vue 行一起显示和重启）与没有 TypeScript ≤ 6 时的退回 | `cargo test -p piarc-core --lib tool_io::policy::tests::lsp` |
| L2 场景 | 经真实 Core 与真实 Agent Host，语言服务器是一个真进程（`fixtures/lsp/server.mjs.txt` 的玩具服务器，用户级设置里的自定义服务器）：跨文件定义、引用与诊断；重命名的多文件卡、批准后的写入与审计；某个文件被 `Edit` deny 规则命中时整体拒绝；未信任项目不提供工具 | `cargo test -p piarc-testkit --test scenarios -- lsp-` |
| 真实服务器验收 | 每种语言一个多模块工程：跨模块定义、跨文件引用、悬停、外部改动后引用更新、诊断、跨文件重命名并核对磁盘 | `PIARC_LSP_REAL=rust,typescript,python,go,cpp,java,vue cargo test -p piarc-core --lib tool_io::policy::tests::lsp_servers -- --nocapture --test-threads 1`（服务器在 `PATH` 上；jdtls 用 `PIARC_LSP_JDTLS` 与 `PIARC_LSP_JAVA_HOME`，Vue 的模板检查要 `PIARC_LSP_VUE_RUNTIME` 指向一个装了 `vue` 的 `node_modules`） |
| Agent Host | 工具转发与编辑的 diff、投影、结果解析、写入后诊断的扩展 | `npx vitest run agent-host/src/harness/lsp.test.ts` |

2026-12-06 在 Windows 11 上的真实服务器验收结果（服务器装在会话临时目录，不是全局安装）：

| 语言 | 服务器与版本 | 结果 | 首次跨文件查询（含启动与索引） |
|---|---|---|---|
| Rust | rust-analyzer 0.3.3138（独立版） | 全部通过 | 21–72 s（取决于 cargo 缓存） |
| TypeScript | typescript-go 7.0.2（`tsc --lsp`） | 全部通过（修复别名式重命名后） | 约 0.9 s |
| Python | Pyright 1.1.414（npm） | 全部通过 | 约 1.8 s |
| Go | gopls v0.24.0（go 1.27.3，`go.work` 两个模块） | 全部通过 | 约 41 s（首次 `go list`） |
| C++ | clangd 23.1.0（`compile_commands.json`） | 全部通过 | 约 2.2 s |
| Java | JDT LS 1.64.0-SNAPSHOT（Zulu 25，Maven 两个模块） | 全部通过（修复外部改动后的保存通知后） | 约 37 s（Maven 导入） |
| Vue | `@vue/language-server` 3.4.0 加 typescript-language-server 6.1.0（TypeScript 6.0.3） | 全部通过（修好转发的参数包装后）；另核对模板里的类型错误与 Vue 自己的模板诊断同时出现 | 约 2.6 s |

macOS 未在本轮验证；协议层与启动解析的平台分支（`.cmd` 包装脚本只在 Windows）由单测覆盖。

## 7. 已知限制

- 外部改动不实时送达：命令执行后在下一次查询前扫描，打开的文档在查询前对账；编辑器里尚未保存的内容不可见。
- 扫描至多 5 万个文件，跳过 `node_modules`、`target`、`build`、`dist`、`out`、`vendor`、`__pycache__` 与点开头的目录；超过上限时不报告删除。
- 代码操作只执行服务器声明的命令，且只收集它要求的编辑；同时带编辑与命令的操作只应用编辑。
- 编辑只改文件根内的文件，文件根外的路径整体拒绝；删除目录的编辑拒绝。
- 写入后的诊断只在服务器已为该文件运行时出现，不为此启动服务器。
- Vue 的跨文件能力取决于能否找到 TypeScript ≤ 6 与 `typescript-language-server`（第 5 节）；TypeScript 7 不支持 tsserver 插件。
- 插件提供的 `lspServers` 仍不支持（ADR-0058）。
