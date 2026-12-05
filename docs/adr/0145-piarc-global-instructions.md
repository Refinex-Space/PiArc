# 0145. PiArc 的全局指令只在数据目录

- 状态：已接受（维护者于 2026-12-05 确认：内置 Pi 不再联系外部的 Pi，全局指令只认 PiArc 数据目录，文件名改为 `AGENTS.md`）
- 日期：2026-12-05
- 取代：[ADR-0108](0108-pi-global-instructions.md)
- 修订：[ADR-0033](0033-session-prompt-and-memory.md) 第 3 条的用户级来源
- 相关：ADR-0004、ADR-0021、ADR-0056；架构第 6.6.2、9.1 节

## 背景

ADR-0108 让 Core 在用户级 memory 的最前面读取 `~/.pi/agent` 下第一个存在的候选文件，并让设置“智能体 › 指令”页编辑它。实际使用中出现三个问题：

1. PiArc 内置 Pi，Agent Host 的 agentDir 已经固定在 `<数据目录>/pi`（`PI_CODING_AGENT_DIR`），会话、模型配置与凭据都不碰 `~/.pi`。只有全局指令仍然连到外部 Pi 的家目录，在 PiArc 里保存会改掉独立 Pi CLI 的文件，反过来也一样。
2. T22 起数据目录已有 PiArc 自己的全局指令 `<数据目录>/MEMORY.md`（ADR-0033 第 3 条），但没有任何界面入口，代码里也没有写入方。同时 T47 的自动记忆索引同样叫 `MEMORY.md`（`<数据目录>/auto-memory/<项目键>/MEMORY.md`，由 Core 生成），两个同名文件含义完全不同。
3. 同时使用 Pi CLI 与 Claude Code 的用户常在 `~/.pi/agent/AGENTS.md` 与 `~/.claude/CLAUDE.md` 写同一套规则，PiArc 两份都加载，同一套规则在每个会话里出现两遍。

## 决策

1. **位置**：PiArc 的全局指令是 `<数据目录>/AGENTS.md`（macOS `~/Library/Application Support/PiArc/AGENTS.md`，Windows `%LOCALAPPDATA%\PiArc\AGENTS.md`，带 `--user-data-dir` 时在该目录下）。名字与 Pi、Codex 的全局指令一致，不再与自动记忆的索引同名。
2. **加载**：用户级来源依次为托管的 `CLAUDE.md`（T47）、`~/.claude/CLAUDE.md` 及其 rules（ADR-0005、ADR-0038）、`<数据目录>/AGENTS.md`，之后是文件系统根到 cwd 的各级文件。Core 不再读 `~/.pi/agent` 下的任何文件，也不跟随 `PI_CODING_AGENT_DIR`。文件和其他 memory 文件一样经 `fs/memory` 送达，每回合检查变化，`@` 导入与指向外部的符号链接照旧走审批。路径只在 `piarc_core::global_instructions`（`file`），`memory_reader` 与设置页共用。
3. **编辑**：设置“智能体 › 指令”页显示并编辑这个文件，NAPI `piInstructions`、`savePiInstructions` 与主进程 IPC 沿用原名（指 PiArc 内置 Pi 的指令），保存的规则不变：带读取时的 SHA-256，不符答 `fileModified`；保持编码、BOM 与主要换行；符号链接写到目标；上限 4 MiB。文件不存在时保存才创建。
4. **迁移**：Core 启动建好数据目录后，若 `AGENTS.md` 不存在而 `MEMORY.md` 存在，把 `MEMORY.md` 改名为 `AGENTS.md`（同目录 rename）。两者都存在时不动 `MEMORY.md`，只加载 `AGENTS.md`，并在日志里记一条警告。迁移失败只记日志，不阻止启动。
5. **不导入**：不读取、不复制 `~/.pi/agent` 的内容。需要沿用的用户自己复制到“指令”页。
6. **安全**：数据目录根不在 Agent Host 定稿沙箱配置的可写范围内（可写的是工作区、`<数据目录>/pi` 的部分子目录、`agent-host/`、`sessions/*/tmp`，ADR-0056），所以 Agent Host 与沙箱命令不能改写全局指令。不要把全局指令放进 `<数据目录>/pi/`：那里对 Agent Host 可写，会成为跨会话生效的提示注入入口。

## 备选方案

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| 维持 ADR-0108，继续读写 `~/.pi/agent` | 习惯 Pi CLI 的用户无需迁移 | 内置 Pi 与外部 Pi 互相影响；与 `~/.claude/CLAUDE.md` 重复加载 | 不采用 |
| 读 `~/.pi/agent`（只读展示），编辑数据目录 | 兼顾两边 | 仍与外部 Pi 关联，重复加载照旧；页面有两个来源，增加理解成本 | 不采用 |
| 保留文件名 `<数据目录>/MEMORY.md` | 不需要迁移 | 与自动记忆的 `MEMORY.md` 同名，"memory" 在界面上已指自动记忆 | 不采用 |
| 放在 `<数据目录>/pi/AGENTS.md`（PiArc 的 agentDir） | 与 Pi 的目录约定一致 | Agent Host 在沙箱内可写该目录，形成持久提示注入入口 | 否决 |

## 后果

- 正面：内置 Pi 与外部 Pi 完全隔离；全局指令有了界面入口；同时用 Pi CLI 与 Claude Code 的用户不再重复加载同一套规则；两个 `MEMORY.md` 的歧义消失。
- 负面与代价：只在 `~/.pi/agent` 写过全局指令的用户，升级后这些指令不再生效，需要复制到“指令”页（CHANGELOG 写明）。
- 需要配套做的事：`global_instructions` 模块与迁移、`memory_reader`、设置页文案、Vitest、Rust 单测、L2 `context-memory-hierarchy`、L4 `instructions`、架构第 6.6.2 与 9.1 节、相关 AGENTS.md、两份 CHANGELOG。

## 重新评估的触发条件

出现以下任一情况时复核本决策：

- PiArc 提供与独立 Pi CLI 共享配置的正式功能（例如导入 Pi 的设置与扩展）。
- Pi 改变 agentDir 的全局指令约定，或 PiArc 的 agentDir 布局改变。
- 数据目录根被加入 Agent Host 或沙箱命令的可写范围。
