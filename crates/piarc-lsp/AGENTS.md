# piarc-lsp

代码智能的协议层（ADR-0148，[设计增补](../../docs/architecture/addenda/lsp-code-intelligence.md)）：`Content-Length` 分帧与消息分类（`rpc`）、一个运行中的语言服务器（`client`：经注入的 `ProcessSpawner` 启动、`initialize` 握手与 UTF-8 位置协商、请求超时与 `$/cancelRequest`、服务器请求的应答、全文同步、推送与拉取诊断、进度与就绪信号、优雅关闭）、服务器目录与用户设置（`catalog`）、项目根（`roots`）、位置换算与符号定位（`position`、`locate`）、WorkspaceEdit（`edit`）、给模型的文本（`present`）、无 shell 的启动解析（`launch`）、无监听的变更扫描（`sweep`）。只依赖 `piarc-ports`。不负责哪些服务器为哪个工作区运行、信任、状态事件与重启（`piarc-core::lsp`），不读写文件、不做权限与审批（`piarc-core::tool_io::lsp`）。

## 命令

| 命令 | 用途 |
|---|---|
| `cargo test -p piarc-lsp` | 单元测试与 `tests/client.rs`（进程内脚本化服务器的协议夹具） |
| `cargo clippy -p piarc-lsp --all-targets -- -D warnings` | lint |
| `cargo run -p piarc-lsp --example lsp-probe -- <程序> <根> <文件> <行> <符号> [参数…]` | 开发用：对一个真实服务器跑握手、定义、引用、悬停与诊断，打印结果与耗时（`PROBE_WAIT` 秒等就绪，默认 90）；npm 包装脚本照 Core 的方式经 Node 运行 |

## 不变量

- 服务器的编辑只被收集，从不在这里应用：`workspace/applyEdit` 平时答 `applied: false`，只有 `execute_capturing` 期间收集并答 `applied: true`（Core 审批后再写入）。
- 位置只经 `position::LineIndex` 换算：协议的字符单位按协商编码（UTF-8、UTF-16、UTF-32），模型的列按 Unicode 字符、从 1 起；行以 `\n`、`\r\n` 或单独的 `\r` 结束；超出行尾的字符取行尾，超出末行的行拒绝。
- 文本编辑按位置排序，同一位置的插入保持服务器给的顺序，重叠的编辑整体拒绝，完全相同的重复编辑合并；snippet 编辑拒绝。
- 项目根不超过边界目录（会话的文件根）。Cargo 的根按 Cargo 自己的规则：从包向上第一个声明 `[workspace]` 的清单。
- 程序只在命令环境的 `PATH` 上找，跳过相对条目与工作区内的条目；`.cmd`、`.bat`、`.ps1` 不直接运行（npm 的包装脚本解析出入口交给 Node）。
- 就绪：`Ready::ServerStatus`（rust-analyzer）等 `quiescent: true`，`Ready::LanguageStatus`（jdtls）等 `ServiceReady`，其他服务器在没有进行中的进度且距启动、打开文档或进度变化满一个静默窗口时算就绪。

## 易错点

- 服务器请求的 id 可能与客户端的请求 id 相同：带 `method` 的消息一律按服务器请求处理（`rpc::classify`）。
- 推送式诊断以"文本最近一次变化时的发布计数"判断新鲜（`OpenDocument.changed_seq`）：不要拿打开之前的发布当结果。
- rust-analyzer 在加载工作区之前就会回答请求（空结果）；不要去掉 `Ready::ServerStatus`。
- gopls 的 `serverInfo.version` 是整段构建信息 JSON，显示时由 Core 截出版本号。
- 当前 jdtls 快照要求 Java 25（OSGi 能力 `JavaSE 25`）；Java 版本不够时以退出码 13 结束，日志在其 `-configuration` 目录。
