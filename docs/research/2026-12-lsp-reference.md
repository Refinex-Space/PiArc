# oh-my-pi 的 LSP 子系统：行为调研（2026-12-05 快照）

对象：`reference/oh-my-pi`，提交 `142a6b685f27`，目录 `packages/coding-agent/src/lsp/`（约 1.27 万行）与 `test/lsp/`、`test/tools/lsp-regressions.test.ts`。只记录行为与设计取舍，供 [ADR-0148](../adr/0148-lsp-code-intelligence.md) 参考；PiArc 不复制其代码与提示词（ADR-0006）。引用前回到原始文件核对。

## 1. 目录与发现

- `defaults.json` 内置 57 个服务器，每项有命令、参数、文件类型、根标记，部分有初始化选项与设置；用户、插件、项目、cwd 下的 `lsp.json`/`.yaml` 按优先级浅合并，运维设置可禁用项目配置与项目内的程序。
- 程序先在项目内的 bin 目录找（`node_modules/.bin`、`.venv/bin|Scripts`、`vendor/bundle/bin`，要求对应标记存在），再在 `PATH` 上找；Windows 补 `.exe`、`.cmd`、`.bat`。没有工具链管理器集成。
- TypeScript：TypeScript 7 用原生 `tsc --lsp --stdio`，否则 `typescript-language-server`，别名安装时给 `tsserver.fallbackPath`。
- 缺失的服务器在文件查询时说明原因（命令不在 `PATH`，或文件之上没有标记）。

## 2. 根与多服务器

- 客户端根总是会话 cwd；标记只决定是否启用。嵌套项目在首次查询时激活；cwd 之外的文件只用 `PATH` 上的程序。
- 一个文件可对应多个服务器：单一请求按能力挑第一个，诊断问全部（含 CLI linter）。
- 另一个 checkout 的文件经 `didChangeWorkspaceFolders` 加入，按解析后的路径打开，不支持文件夹变更的服务器在结果里加提示。

## 3. 生命周期

- `initialize` 声明的能力较全，但**不协商位置编码**（默认 UTF-16），`initialized` 后立即发配置。
- 服务器请求：配置按顶层键查、注册记录、`applyEdit` 直接应用、进度创建与刷新类请求答空。带 `method` 的消息总按服务器请求处理（id 可能与客户端的冲突）。
- 就绪：`$/progress` 结束后静默 500 ms，或从不发进度的服务器在打开后 2 s，或 15 s 兜底；rust-analyzer 另轮询 `analyzerStatus`。
- 超时可配置，放弃时发 `$/cancelRequest`；`ContentModified` 在加入 checkout 后重试一次。
- **崩溃不自动重启**，下次调用冷启动；启动失败负缓存 3 分钟。空闲 15 分钟关闭（有在途请求的不算空闲），关闭顺序 `shutdown` → `exit` → kill。
- 可选的 lspmux 与进程内共享代理按命令、参数、cwd、环境、初始化选项的哈希复用服务器。

## 4. 文档同步

- 总是全文同步；`didSave` 按 `includeText` 带文本。
- 查询前把打开的文档与磁盘对账（哈希加 stat）；跨文件操作前对账全部打开的文档（修过一个"旧内容导致编辑落错行"的缺陷）。
- 智能体写文件时先同步内容、再写盘、再发 watched-files 与 `didSave`，写入中的文件不被对账回退；新建文件后让 TypeScript 重载项目。
- 客户端接受服务器的 watched-files 注册并自己监听（Windows 原生、Linux inotify、其他递归 `fs.watch`），50 ms 合并、忽略自己的写入。

## 5. 工具

- 操作：诊断、定义、引用、悬停、符号、重命名、移动文件、代码操作、类型定义、实现、状态、重载、能力、原始请求。没有调用层级与格式化操作。
- **位置用 1 起的行号加该行的符号名**（`name#N` 为第 N 处），不让模型给列号；没有符号时取行首非空白字符，但定义、引用、重命名对此报错。
- 输出 `path:line:col` 加上下一行上下文；引用前 50 个带上下文；引用、定义结果附一次 grep 交叉核对（列出可能遗漏的文本出现处）。

## 6. 诊断

- 拉取与推送都支持，双模式服务器合并；工作区诊断改为运行项目检查命令（`cargo check`、`tsc --noEmit`、`go build`、`pyright`）。
- 等待：拉取式直接问；推送式在发布计数越过基线后，版本相同立即采用，不带版本的在 250 ms 内没有更新则采用；刚启动或刚重开时的空发布视为暂定。什么都没收到时报告"未验证"，从不当作没问题。
- 写入后的诊断内联只等 500 ms，慢的转到后台、迟到的结果作为消息送达；按"去掉位置后的消息"记账，只报告新出现的问题。

## 7. 编辑

- WorkspaceEdit 在写任何文件之前整体校验（重叠、snippet）；`documentChanges` 优先；**不核对版本**。文本编辑按 UTF-16 下标从后往前应用，同位插入保持顺序。
- 重命名直接发 `textDocument/rename`（不发 `prepareRename`），默认应用，`apply:false` 只预览。
- 代码操作：并行请求不带过滤与只要 `source` 的两份结果合并；按序号或标题子串选择；没有编辑时先 resolve，再应用编辑、执行命令。
- 移动文件：`willRenameFiles` 方法不存在时照常移动并提示，其他错误在任何改动之前中止；先应用引用编辑再移动，失败时从快照恢复。
- 除了写入级工具的审批，没有逐文件的确认。

## 8. 对 PiArc 的启示

采纳：行号加符号名的定位、查询前对账、推送诊断的版本与静默判断、"未报告"不等于"没问题"、编辑整体校验与 `willRenameFiles` 失败即中止、代码操作额外请求 `source`。

补足：位置编码协商（PiArc 优先 UTF-8）、崩溃后有限次自动重启、按文件走权限阶梯的写入裁决与多文件审批卡、按计划时哈希核对的写入与失败回滚、检查点、jdtls 以 Java 直接启动、Vue 的 `tsserver/request` 不挂起、Windows 上 npm 包装脚本不经 shell。

不采纳：客户端自己做文件监听（PiArc 改为 Core 写入时通知、命令后扫描、查询前对账）、项目级服务器配置与项目内程序优先（PiArc 只读用户级配置，只为受信任的项目启动）、自动应用服务器发来的 `applyEdit`。
