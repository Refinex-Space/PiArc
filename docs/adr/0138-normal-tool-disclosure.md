# 0138. 普通视图按需展开工具过程

- 状态：已接受（2026-12-04，维护者确认仅修改普通档）
- 修订 [ADR-0079](0079-turn-work-grouping.md) 第 2 条在普通档的行为。完成回合的合并时机沿用 ADR-0116。

普通档里，Skill 在返回正文时自动展开，下一条工具或回复又将其收起。长脚本还会在命令行、实时输出和验证摘要中反复出现。用户希望跟随智能体的动作，并自行决定何时阅读执行细节。

1. 普通档从调用开始到结束都用同一行摘要。技能调用显示名称，命令摘要显示程序名或工具名；脚本、参数和标准输出在手动展开后可读。思考档保留实时尾部展开，详细档保留逐步检查。
2. 连续步骤在用户展开时使用同一个有细分隔线的列表。普通成功命令的执行记录集中在摘要行尾的独立入口。失败、输入变更、后台状态和结构化测试结果仍可直接发现；依据和来源定位保持可用。
3. 状态变化更新原位文字，手动展开使用短淡入，减少动效偏好生效。工具执行、权限与审批、会话内容和验证证据的存储沿用已有契约。

Claude Code Desktop 的普通档用摘要呈现工具，详细档列出中间步骤。Pasta UI 的 Tool Group 把动作与可展开的输出放在两个层次。ChatGPT 的深度研究保留可回看的活动历史。PiArc 使用本地事件生成摘要，保留已有的工具组和原始记录。[Claude Code Desktop](https://code.claude.com/docs/en/desktop#switch-view-modes) · [Pasta UI Tool Group](https://pastaui.com/docs/component/tool-group) · [ChatGPT 深度研究](https://help.openai.com/en/articles/10500283-deep-research-in-chatgpt)
