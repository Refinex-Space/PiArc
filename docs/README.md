# 文档

PiArc 的设计与决策文档都在这里。动手写代码前先读架构设计；要改动它，走 ADR。

| 目录 | 内容 | 什么时候读 |
|---|---|---|
| [architecture/](architecture/ARCHITECTURE.md) | 架构设计，项目唯一的架构基线；`addenda/` 放设计增补 | 开工前必读；实现任何模块前读对应章节 |
| [product/](product/REQUIREMENTS.md) | 需求规格：场景、功能与非功能需求、待决事项；[侧边浏览器验证](product/browser-verification.md)、[电脑操控与系统权限](product/computer-use.md)、[hooks 使用说明](product/hooks.md)（与 Claude Code 的差异） | 判断做什么、做到什么程度时；写或排查 hooks 时 |
| [adr/](adr/README.md) | 架构决策记录：流程、模板与全部决策 | 要改动架构基线时；想知道"为什么这样"时 |
| [spikes/](spikes/README.md) | M0 技术验证的跟踪表与报告 | M0 期间；评审验证结论时 |
| [perf/](perf/M3-memory.md) | 里程碑的性能测量报告（[M3 内存](perf/M3-memory.md)） | 复测性能预算时；评审里程碑退出标准时 |
| [research/](research/README.md) | 调研快照与参考源清单 | 需要原始依据时（注意时效） |
| [plan/](plan/plan.md) | Harness 优化总计划、逐卡执行约定与 H01–H15 | 查阅各卡交付、模型选择、[合并收口](research/harness-closeout.md)和 [Windows 验收提示词](plan/windows-harness-handoff.md) |
| [engineering/](engineering/coding-standards.md) | [编码规范](engineering/coding-standards.md)、[测试规范](engineering/testing.md)、[提示词原创性检查](engineering/prompt-originality.md)、[CLAUDE.md 规范](engineering/claude-md.md)、[无障碍与本地化](engineering/accessibility.md)、[视觉规范](engineering/visual-design.md)、[发布规范](engineering/release.md) | 写任何代码前；发版前读发布规范 |

## 文档约定

- 设计文档用中文；代码、命令、配置、标识符保持原文。
- 架构设计与其他文档冲突时，以架构设计和已接受的 ADR 为准；发现冲突就提 ADR 修正。
- 改动架构基线的流程：提 ADR → 通过 → 修改 `architecture/ARCHITECTURE.md` 并递增版本号 → 再改代码。

[原生图像、视频与语音生成](product/media-generation.md) · [能力调查与验证证据](research/native-media-generation.md) · [订阅认证与媒体路由调查](research/subscription-media-routing.md)

[目标模式](product/goal-mode.md) · [持久状态和执行准入](architecture/addenda/persistent-goals.md) · [公开实现对照](research/persistent-goals.md)

[定时任务使用指南](product/scheduled-tasks.md) · [授权与恢复](security/automations.md) · [模型与验收记录](research/scheduled-tasks.md)

[自适应编辑引擎的设计](architecture/addenda/adaptive-edit.md) · [ADR-0146](adr/0146-adaptive-edit-formats.md) · [参考实现调研与离线基准](research/2026-12-adaptive-edit.md)

[代码智能（LSP）的设计与验收](architecture/addenda/lsp-code-intelligence.md) · [ADR-0148](adr/0148-lsp-code-intelligence.md) · [参考实现的行为调研](research/2026-12-lsp-reference.md)

[结构化搜索与改写的设计与验收](architecture/addenda/structural-search.md) · [ADR-0149](adr/0149-structural-search-and-rewrite.md)
