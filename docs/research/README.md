# 调研资料

设计阶段的调研快照（2026-11-14）。这些是带日期的资料，引用时注意时效；用于设计或实现的事实，请回到原始来源重新核对。

| 文件 | 内容 |
|---|---|
| [自适应编辑](2026-12-adaptive-edit.md) | oh-my-pi 的编辑格式、过期锚点处理、按模型路由的来历与评测体系；三种格式的失败模式；PiArc 编辑引擎的离线基准结果与默认表 |
| [技能创建与安装](skill-management.md) | Agent Skills 规范、上游创建与安装流程、Pi 1.5.2 和 PiArc 的实际兼容范围 |
| [Harness 合并收口](harness-closeout.md) | 工具调用模型与真实订阅复核、已接受和移交的目标平台、原生验收入口及主线整合。 |
| [Harness 工程交付终验](harness-qualification.md) | v1.2.0 与专项候选的 36 对真实模型试次、逐构件决定、原生 CLI 对照、平台与性能结果。逐次数据见[新旧版本索引](harness-qualification-index.json)和[同行与平台索引](harness-native-qualification-index.json)。 |
| [2026-12-03-harness-assessment.md](2026-12-03-harness-assessment.md) | Harness 运行时反例、真实出网链、第一方研究、固定源码、专家评审取舍与历史场景追踪 |
| [2026-12-02-browser-agent-audit.md](2026-12-02-browser-agent-audit.md) | 内置浏览器的并行 Space、人工交接、元素选取与 Agent 自验证实测 |
| [computer-use.md](computer-use.md) | Cua Driver 0.68.0 实机验证、打包与许可证清单、平台与验收限制 |
| [REFERENCES.md](REFERENCES.md) | 参考仓库清单、固定版本、使用边界、在新机器上复现 `reference/` 的方法 |
| [claude-official-capabilities.md](claude-official-capabilities.md) | Claude Code / Claude Desktop / Claude API 的官方能力全集（工具、权限、hooks、子 agent、skills、MCP、Desktop UX、API 约束），每条附官方来源 |
| [pi-v1.4.0-baseline.md](pi-v1.4.0-baseline.md) | Pi v1.4.0 源码分析：分层、agent 循环、扩展 API、会话、RPC、构建分发、能力缺口、发布节奏，带文件:行号证据 |
| [harness-reference-notes.md](harness-reference-notes.md) | 从 Claude Code 复原工程与 claw-code 提炼的 Harness 设计要点与反面教训 |
| [ui-reference-notes.md](ui-reference-notes.md) | 从 Claude Desktop 界面复刻与设计系统还原中提炼的信息架构、交互阈值、协议语义与品牌边界 |
| [session-pane-fidelity.md](session-pane-fidelity.md) | 会话主块与 OpenClaudeDesktop next-4.16336.0 的逐项规格、差异与处理（2026-11-25，ADR-0078） |
| [native-stack.md](native-stack.md) | 原生技术选型：macOS UI、Rust ⇄ Swift/C#、Windows UI、文本与终端组件、Node sidecar、沙箱、分发。原生 UI 部分已被 ADR-0013 取代，其余仍有效 |
| [electron-stack.md](electron-stack.md) | Electron 技术栈：版本与支持周期、utilityProcess 与 fuses、安全清单、NAPI-RS、打包与更新、Windows 签名与隔离、前端长列表 |
| [terminal-libghostty.md](terminal-libghostty.md) | 内置终端：libghostty-vt、ghostty-web、xterm.js、PTY 方案对比 |
| [scripts/](scripts/) | 调研中使用的测量脚本（Pi RPC 冷启动与内存、CHANGELOG 不兼容变更统计） |
