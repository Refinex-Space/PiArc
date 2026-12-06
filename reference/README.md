# reference/

本目录放只读参考仓库的本地副本。Git 跟踪这份清单，各仓库副本由根目录 `.gitignore` 忽略。行为与交互可参考；代码、提示词与界面组件不复制（[ADR-0006](../docs/adr/0006-compliance-and-clean-room.md)）。项目基线参考源的固定版本与使用边界见 [docs/research/REFERENCES.md](../docs/research/REFERENCES.md)，Goal Mode 专项所用提交见下表。

## 清单

| 相对路径 | 地址 | 作用 |
|---|---|---|
| `reference/FlexLayout` | https://github.com/caplin/FlexLayout | React 多标签布局管理器；停靠、边栏与弹出面板对照 |
| `reference/OpenClaudeDesktop` | https://github.com/oleyyu/OpenClaudeDesktop | Claude Desktop Code 界面复刻；桌面前端视觉与交互基准（ADR-0073） |
| `reference/PI-Desktop` | https://github.com/vastsa/PI-Desktop | Pi 桌面壳；WebContentsView 后台宿主与 CDP 白名单机制 |
| `reference/UFO` | https://github.com/microsoft/UFO | Microsoft 多设备 UI 自动化智能体；电脑操控对照 |
| `reference/ZCode` | https://github.com/zai-org/ZCode | AI 编程工作台；内置浏览器设计与踩坑记录 |
| `reference/ZCode-CE` | https://github.com/Zcode-CE/Zcode-CE | ZCode 社区版；同源桌面 / 浏览器 / Agent 实现对照 |
| `reference/anthropics-skills` | https://github.com/anthropics/skills | Anthropic Skills 示例与 Agent Skills 形态 |
| `reference/bippy` | https://github.com/aidenybai/bippy | React fiber 与 source map 符号化 |
| `reference/chrome-devtools-mcp` | https://github.com/ChromeDevTools/chrome-devtools-mcp | CDP 上的智能体调试 MCP |
| `reference/claude-code` | https://github.com/claude-code-best/claude-code | 社区复原的 Claude Code；Harness 行为与设计思路 |
| `reference/claude-quickstarts` | https://github.com/anthropics/claude-quickstarts | Claude API 快速入门，含 Computer Use demo |
| `reference/claw-code` | https://github.com/ultraworkers/claw-code | Claude Code Harness 的 Rust 复刻；crate 划分与对齐测试 |
| `reference/codex` | https://github.com/openai/codex | OpenAI Codex CLI；Goal 研究另核对上游 `592e0c28f25a` 的 `codex-rs/ext/goal/` 与 thread goal 持久化，原 checkout 仍供既有研究引用 |
| `reference/cua` | https://github.com/trycua/cua | Cua Driver 桌面操控；PiArc Computer Use 上游 |
| `reference/dockview` | https://github.com/dockview/dockview | Web 停靠布局引擎（标签、分组、网格与分栏） |
| `reference/ego-lite` | https://github.com/citrolabs/ego-lite | 智能体浏览器 SDK；内置浏览器移植来源（ADR-0091） |
| `reference/mini-swe-agent` | https://github.com/SWE-agent/mini-swe-agent | 简单编码智能体和试验预算；Harness 专项的复杂度对照 |
| `reference/oh-my-pi` | https://github.com/can1357/oh-my-pi | Pi 的 fork（omp），MIT；内置工具、LSP / DAP 集成与多服务商扩展对照 |
| `reference/oh-my-ralph` | https://github.com/team-attention/oh-my-ralph | `4516b7b9ca38`，MIT；工程目标细化与外部进程时间上限，对照 `.ralph/run.sh` |
| `reference/open-claude-ui` | https://github.com/Caho1/open-claude-ui | Claude 设计系统与交互物理（令牌、动效、滚动、IME） |
| `reference/open-claudex-computer-use` | https://github.com/OpenCodexLabs/open-codex-computer-use | macOS 后台电脑操控（Swift MCP、虚拟光标） |
| `reference/openai-skills` | https://github.com/openai/skills | OpenAI / Codex Skills 目录（上游已弃用） |
| `reference/opencode` | https://github.com/anomalyco/opencode | 开源 AI 编码智能体；产品与架构对照 |
| `reference/opencode-rune` | https://github.com/anomalyco/opencode-rune | OpenCode Desktop 的 Rust 重写（Rune）；原生 GPU 界面与桌面工作台对照 |
| `reference/pastaui` | https://github.com/syeddhasnainn/pastaui | `1f6de38bf4dc`，MIT；公开组件的任务披露、工具时间线、来源查看、审批范围及额度反馈，供 Goal Mode 交互对照 |
| `reference/pi` | https://github.com/earendil-works/pi | Agent 底座（SDK、RPC、会话、多服务商）；与 npm 锁定版本对照 |
| `reference/pi-agent-computer-use` | https://github.com/alexshpunt/pi-agent-computer-use | Pi 智能体的 Windows 应用与浏览器操控包 |
| `reference/pi-goal-moonland` | https://github.com/huahuadeliaoliao/pi-goal-moonland | `740b3fde2cce`，MIT；单会话目标、settle 续跑与分支恢复，入口为 `index.ts` |
| `reference/pi-goal-x` | https://github.com/turnercore/pi-goal-x | `46536016f866`，MIT；目标草稿、续跑策略与独立审阅，见 `extensions/goal-{draft,policy,auditor}.ts` |
| `reference/playwright` | https://github.com/microsoft/playwright | ARIA 快照、可操作性检查与浏览器工具设计 |
| `reference/react-grab` | https://github.com/aidenybai/react-grab | 页面元素到 React 组件与源码位置 |
| `reference/rebased` | https://github.com/DetachHead/rebased | 基于 IntelliJ 的独立 Git 客户端；Git 工具界面对照 |
| `reference/vscode` | https://github.com/microsoft/vscode | Code - OSS；内置浏览器宿主、CDP 代理与分区 |
| `reference/zed` | https://github.com/zed-industries/zed | 高性能多人或代码编辑器；面板与工作区布局对照 |

## 检索

每个副本各自是 git 根目录。在仓库根做全局搜索默认扫不到这里；查参考源时把路径写到 `reference/<name>/...`。
