# Agent Skills 创建、安装与运行时兼容

核对日期为 2026-12-05。下文区分发行格式、客户端加载和创建／安装体验，三个层面的规则不同。

| 依据 | 实际行为 | PiArc 的取舍 |
|---|---|---|
| [Agent Skills 规范](https://agentskills.io/specification)、[客户端集成指南](https://agentskills.io/client-implementation/adding-skills-support) | 标准包以技能目录和 YAML + Markdown 的 `SKILL.md` 为基础；定义可选字段与资源组织方式。安装目录、发现优先级和 GitHub 搜索属于宿主行为 | 创建使用跨客户端可移植的名字，校验必需字段及长度；安装保留整个资源树和宿主扩展。已有目录的宽容读取规则继续工作 |
| [Anthropic creator](https://github.com/anthropics/skills/tree/e4bb5d9/skills/skill-creator) | 从真实请求提取意图，形成样例与验收点；可以比较有无技能时的输出，用反馈迭代正文及触发描述 | 轻量技能用代表性样例，复杂技能做对照。报告真实验证范围，避免把某一种客户端、外部模型服务或评测工具变成创建依赖 |
| [OpenAI creator](https://github.com/openai/skills/tree/49f948f/skills/.system/skill-creator) | 初始化目录、按需组织资源、校验、维护客户端元数据。该版本的 quick_validate.py 可选字段白名单缺 compatibility | 以官方规范校验，允许合法 compatibility 并保留 agents/openai.yaml。给 PiArc 创建技能无需生成 Codex 元数据 |
| [OpenAI installer](https://github.com/openai/skills/tree/49f948f/skills/.system/skill-installer) | 名称对应精选目录，支持 GitHub 的 repo/ref/path 与多目录、下载或 sparse checkout、自定目的地；脚本遇到已有目标退出。参考脚本没有全网搜索同名技能的语义 | 提供具名目录核验，展示真实仓库、提交和路径；不确定时询问。用户可提供另一个仓库或本地目录，安装与更新分别展示影响 |
| [Pi 1.5.2](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/docs/skills.md) | 可递归查找目录式技能，也支持部分顶层 Markdown。缺描述不加载，其他若干格式差异产生警告，允许文件夹和名称不同；索引先展示元数据，正文随后读取 | 用目录式产物保证互通。Pi 的 /skill:name 不是 PiArc 输入器契约。PiArc 会话启动时关闭 Pi 的自动资源加载，由 Core 映射目录、信任、hooks 和权限 |

规范中的 name 和 description 为必填。前者与父目录同名，最多 64 个字符，连字符不能连续或位于两端。官方参考校验器按 NFKC 比较名称与目录，支持 Unicode 字母和数字；Pi 1.5.2 对 ASCII 集以外的名字会发警告。创作优先使用各方都接受的 ASCII，允许明确选择 Unicode 名。[官方名称校验实现](https://github.com/agentskills/agentskills/blob/main/skills-ref/src/skills_ref/validator.py)

description 长度为 1–1024，说明适用场景。license、compatibility（1–500 字符）、metadata（字符串映射）和实验性 allowed-tools 是可选字段。scripts、references、assets 按使用需要添加。相对路径从技能目录解析。安装完整保留说明字段的字节。原有发现诊断仍把 license 等未用于运行决策的字段列为忽略，保留这些字段不会授予权限。没有统一的跨客户端安装、依赖执行或权限授予协议。

PiArc 的 [目录解析](../../crates/piarc-config/src/skills.rs) 和 [权限与内置技能](../../crates/piarc-core/src/tool_io/skills.rs) 是实际运行入口。已有解析器接受旧技能的别名和更多 frontmatter；用户来源的 hooks 与 allowed-tools 可以在调用时产生效果，向全局目录发布需要让用户知道这些变化。插件安装另有包登记和可执行项确认。Claude 配置只读约定与这次限定例外见 [ADR-0144](../adr/0144-author-and-install-skills.md)。


指定其他智能体时，个人位置可参考 Claude Code 的 `~/.claude/skills/`、Codex 的 `~/.agents/skills/` 和 OpenCode 的 `~/.config/opencode/skills/`。用户明确选择的目录优先。前两项也在 PiArc 的发现范围内，因此其他智能体目标与 PiArc 能否同时发现是两个独立条件。[Claude Code](https://code.claude.com/docs/en/skills) · [Codex](https://learn.chatgpt.com/docs/build-skills) · [OpenCode](https://opencode.ai/docs/skills/)

## 验证记录

2026-12-05 匿名查询 skill-creator 在 OpenAI 与 Anthropic 两个目录中分别命中，固定提交后取回包含 PNG 的完整技能。公开仓库搜索 obsidian-markdown 得到多个真实目录。创作样例在本地 Pi 1.5.2 加载并运行。测试所用个人目录均为临时目录。

设置代理的集成用例通过真实 Core 启动随包 Node。普通命令与 macOS 沙箱分别完成 10 次 HTTPS GET。手动代理下，按名称查找 2 次、搜索仓库并核验候选 3 次。切为系统 PAC 后，解析 GitHub 链接 2 次、下载并核验技能 3 次。两种执行环境各模拟一次上游返回 407，PAC 列表即使还列有 DIRECT，源站新增 TCP 连接和 HTTPS 请求均为零。[集成用例](../../crates/piarc-core/tests/harness_network_routes/skill_installer.rs)

macOS Apple Silicon 开发包的 Electron 测试覆盖输入器的两个入口、同名项目技能与内置入口共存、命令参数送达模型，以及一次从用户批准到新技能立即可选的完整安装。安装前验证目标不存在，安装后逐字节核对正文与资源。ego-browser 在本地生产 Composer 组件和真实 Core 目录上操作了两种选择方式。Windows x64 完成跨目标 Clippy；此处未记录 Windows 原生桌面或第三方智能体客户端的实机安装证据。[桌面用例](../../apps/desktop/e2e/t37-commands.e2e.ts)
