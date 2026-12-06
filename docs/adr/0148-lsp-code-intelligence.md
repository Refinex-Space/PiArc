# 0148. 代码智能：Core 运行语言服务器，`LSP` 工具查询与重构，编辑按文件裁决后由 Core 写入

- 状态：已接受（维护者在任务中要求直接落地，2026-12-06）
- 日期：2026-12-06
- 取代：无
- 相关：补充架构第 6.1.4 节（工具清单）、第 6.10 节（LSP 在沙箱外）、第 7.1 节（crate）、第 7.4 节（AHP）；ADR-0004、ADR-0031、ADR-0035、ADR-0044；[设计增补](../architecture/addenda/lsp-code-intelligence.md)

## 背景

智能体在大型工程里靠 Grep 与 Read 定位代码：同名符号分不清，跨模块的引用要逐个文件核对，重命名与移动文件要手工改每个引用，类型错误要等构建才看到。Claude Code 的 `LSP` 工具与 oh-my-pi 的 LSP 子系统都表明，语言服务器能直接回答定义、引用、类型、符号、调用层级与诊断，并能给出跨文件的重构编辑。

PiArc 的约束与这两个参考不同：Agent Host 不碰文件系统与子进程（ADR-0004），文件写入必须经 Core 的新鲜度检查、审批、diff 与检查点（ADR-0027、ADR-0031、ADR-0044），项目提供的可执行内容受项目信任约束（ADR-0025、ADR-0029），命令环境只传准入的变量（ADR-0035）。语言服务器会加载项目的构建脚本（rust-analyzer 的 build.rs 与过程宏、jdtls 的 Gradle/Maven 导入、gopls 的 `go list`、tsserver 插件），本身就是运行项目代码。

参考实现的行为调研（`reference/oh-my-pi/packages/coding-agent/src/lsp/`，只作行为参考，不复制代码与提示词）给出了几条值得采纳的做法：模型用"行号 + 符号名"定位比列号可靠；查询前把打开的文档与磁盘对账；推送式诊断按版本回显或静默窗口取最新；WorkspaceEdit 在写任何文件之前整体校验，`willRenameFiles` 硬失败时中止。它也有我们要补的缺口：没有位置编码协商、没有崩溃自动重启、没有按文件的写入裁决、编辑不核对版本、没有 Vue 与 jdtls 的专门处理。

## 决策

1. **语言服务器在 Core 运行**。新功能 crate `piarc-lsp`（只依赖 `piarc-ports`）实现协议层：`Content-Length` 分帧、客户端（请求超时与 `$/cancelRequest`、服务器请求的应答、全文同步、推送与拉取诊断、进度与就绪信号、优雅关闭）、服务器目录、项目根识别、位置换算、WorkspaceEdit 解析与应用、结果呈现、无 shell 的启动解析与无监听的变更扫描。`piarc-core::lsp` 管实例池（每个服务器与项目根一个实例，首次查询时启动，空闲 15 分钟、工作区关闭、Core 关闭时停止，意外退出后下次使用时重启，10 分钟内超过 3 次即保持失败直到用户重启）与状态事件 `core/lsp`；`tool_io::lsp` 应答 AHP。进程经 `ProcessTreeSpawner` 启动，在 Bash 沙箱之外（与架构第 6.10 节一致）。
2. **只为受信任的项目启动**。服务器会运行项目的构建脚本与工作区内的 `node_modules` 程序，项目未受信任时不启动任何实例，工具与状态说明原因。`PATH` 上位于工作区内的条目不用于查找服务器程序。
3. **服务器配置只在用户级**。用户级 `lsp` 设置关闭全部或单个服务器、改命令、参数、环境、初始化选项与设置，或为其他语言添加服务器；项目层的 `lsp` 在合并前移除并在配置诊断中标为 `projectLsp`。首批内置服务器：rust-analyzer、TypeScript（项目或全局 TypeScript ≥ 7 时用原生 `tsc --lsp --stdio`，否则 `typescript-language-server`）、Vue Language Server、basedpyright/Pyright、gopls、clangd、jdtls。
4. **启动不经 shell**。npm 在 Windows 上安装的 `.cmd` 包装脚本解析出 JS 入口后用 Node 运行（包装脚本旁的、`PATH` 上的或内置的 Node）；其他批处理文件不运行，提示设置可执行文件。jdtls 的发行包直接以 Java 启动 OSGi 启动器，Java 取 `lsp.servers.jdtls.env.JAVA_HOME`、`JAVA_HOME` 与系统 JDK 目录中版本最高且不低于 21 的那个，数据目录在 `<数据目录>/lsp/jdtls/<根哈希>`。
5. **环境**：命令环境（ADR-0035）之外只再取登录环境里的 `VIRTUAL_ENV`、`CONDA_PREFIX`、`GOFLAGS`、`GOPROXY`、`GOPRIVATE`、`GONOPROXY`、`GONOSUMDB`、`GOWORK`、`GOTOOLCHAIN`、`RUSTUP_TOOLCHAIN`、`GRADLE_USER_HOME`，它们决定服务器用哪个解释器与模块配置，和用户自己的构建一致；另加生效代理。不传凭据。
6. **工具 `LSP`**（规范名与 Claude Code 相同，`LSP` 规则与 hooks matcher 生效）：操作 `definition`、`typeDefinition`、`implementation`、`references`、`hover`、`documentSymbols`、`workspaceSymbols`、`incomingCalls`、`outgoingCalls`、`diagnostics`、`codeActions`、`applyCodeAction`、`rename`、`moveFile`、`status`。位置用 1 起的 `line` 加该行的 `symbol`（`name#2` 为第二处），`character` 作为替代。会话打开时按 `lsp/status` 决定是否提供：代码智能开启、项目受信任、工作区的语言至少有一个已安装的服务器。子 agent 同样按此提供。
7. **查询的边界**：查询的文件必须在会话文件根内且会话可读（`Read` deny 规则与 Grep、Glob 一样适用）；结果里会话不可读的位置删去并注明条数；只给文件根内的文件显示源码行，文件根外（标准库、依赖源码）只给路径与行列。
8. **编辑按文件裁决**。`LSP` 在工具闸门处按宿主工具裁决（它自己的 deny、ask 规则与 PreToolUse hooks 照常生效）。`rename`、`applyCodeAction`、`moveFile` 在 Core 里先向服务器取 WorkspaceEdit，在文件当前内容上按服务器顺序计划全部文本编辑、创建、改名与删除，保持各文件的编码、BOM 与换行，并记下读到的每个文件的哈希；然后对每个要改的路径走与 `Edit` 该路径相同的阶梯（deny、ask、allow 规则、模式、受保护路径），最严的结论生效，文件根外的路径整体拒绝；需要用户决定时发一张审批卡，列出每个文件的 diff（`ApprovalRequest.files`），只提供"仅本次允许"与"拒绝"。获准后先核对每个文件仍是计划时的哈希（任何一个变了就整体放弃），再经 `piarc_fs::replace` 逐个写入、旧内容进本回合的检查点，某个文件写入失败时把已写的文件放回；写一行 `kind: "permission"` 审计（`detail.tool` 为 `LSP`，带本次调用、结论、阶梯步骤、摘要与文件清单）：它和其他审批一样是一次权限决定，在设置页的权限审计里一起看。代码操作只有服务器命令没有编辑时，执行该命令并把它要求客户端应用的编辑（`workspace/applyEdit`）收集进同一份计划，不直接应用；编辑器侧的命令不执行。`willRenameFiles` 返回方法不存在时照常移动并提示引用未更新，其他失败在写任何文件之前中止。
9. **与磁盘同步**：Core 自己的写入（Write、Edit、NotebookEdit、LSP 编辑）把新文本同步给已打开该文件的服务器，其余服务器收到 `didChangeWatchedFiles`；会话中执行过命令后，下一次查询前对项目做一次有界（至多 5 万个文件）的大小与修改时间扫描并通知变化；每次查询前，打开的文档按磁盘内容对账。不用文件系统监听（macOS 的 FSEvents 在负载下启动阻塞，T41 已改用轮询）。
10. **写入后的错误**：Write、Edit、NotebookEdit 成功后，Agent Host 经 `lsp/diagnostics` 向已经为该文件运行的服务器取诊断（不为此启动服务器，等待至多 3 秒，服务器忙于索引时跳过），有错误时把至多 20 条错误与警告数附在工具结果后。
11. **Vue**：Vue Language Server 3 只做模板与样式，脚本的 TypeScript 语义经 `tsserver/request` 通知交给加载了 `@vue/typescript-plugin` 的 tsserver。Core 为 Vue 项目再起一个伴随实例（`typescript-language-server` 配 TypeScript ≤ 6，TypeScript 7 不支持 tsserver 插件），`.vue` 与该项目的 `.ts`、`.js` 都由它应答，Vue 服务器的请求转发给它；两个实例在设置页是同一行。找不到合适的 TypeScript 或服务器时伴随实例不启动，请求答 `null`，Vue 服务器退回推断项目，只剩单文件功能，原因写进状态。
12. **桌面**：设置页"代码智能"按工作区列出服务器、状态、版本、项目根与缺失时的安装命令，可重启、开关单个服务器或全部（NAPI `lspStatus`、`lspRestart`、`lspSetEnabled`）；transcript 里 LSP 调用并入工具组（查找、检查、重构三个动词），编辑展开后逐文件显示 diff（`dynamicToolCall.changes`）。

## 备选方案

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| 服务器在 Agent Host 运行（像 MCP 池） | 复用 Node 生态的客户端 | Agent Host 不能起子进程、在 macOS 定稿 Seatbelt 下运行（服务器要写 `target/`、jdtls 数据目录）；编辑仍要回到 Core 写入，版本同步要跨进程 | 否决 |
| 工具闸门处就计算编辑并发审批卡 | 审批在执行前，与其他工具一致 | 裁决是同步的预检，算 WorkspaceEdit 要等服务器（可能数十秒的导入）；预览与写入之间还要再核对 | 否决：编辑在执行时计划、裁决、写入，与技能发布的确认同一模式 |
| 用 `lsp-types` crate | 类型齐全 | 大量用不到的类型，URI 类型与现有代码不一致；协议只用到一小部分 | 否决：手写所需子集 |
| 文件系统监听把变化推给服务器 | 实时 | `piarc_fs::watch` 只支持非递归，macOS FSEvents 启动阻塞 | 否决：Core 写入时通知、命令后扫描、查询前对账 |
| 允许项目层配置服务器 | 团队可共享配置 | 服务器命令是可执行内容，项目文件不能决定 PiArc 运行什么 | 否决（与 `git`、`webSearch` 一致） |
| 运行代码操作里的任意命令 | 覆盖更多操作 | 编辑器侧命令在 PiArc 没有实现；服务器命令的副作用不只是编辑 | 只执行服务器声明的命令，且只收集它要求的编辑 |

## 后果

- 新增 crate `piarc-lsp`（`crates/deps-rules.json` 的功能层）、AHP 方法 `lsp/status`、`lsp/run`、`lsp/diagnostics`（能力 `lsp`）、Core API 类型 `LspWorkspaceStatus` 与路由 `core/lsp`、`ApprovalRequest.files`、`dynamicToolCall.changes`、用户设置键 `lsp`、配置诊断原因 `projectLsp`。
- 写入后诊断给每次文件写入增加至多 3 秒的等待（只在服务器已经为该文件运行且空闲时）。
- 已知限制：外部改动只在下一次查询前（命令执行后的扫描、打开文档的对账）送达服务器，编辑器里正在改的未保存内容不可见；Vue 的跨文件能力要求装有 TypeScript ≤ 6 与 `typescript-language-server`，否则只剩单文件功能；jdtls 需要用户安装合适的 Java；rust-analyzer 的诊断只含它自己的分析（`checkOnSave` 关闭，不运行 `cargo check`）；插件提供的 `lspServers` 仍不支持（ADR-0058）。
