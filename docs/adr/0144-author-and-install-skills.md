# 0144. 创建与安装 Agent Skills

- 状态：已接受。维护者于 2026-12-05 确认 Claude 技能目录的写入范围，以及 hooks、预授权和替换的写前确认。
- 关联：[ADR-0005](0005-claude-code-config-compatibility.md)、[ADR-0038](0038-claude-code-config-compat.md)、[ADR-0054](0054-skills-commands-and-output-styles.md)、[设计增补](../architecture/addenda/skill-management.md)。

PiArc 以第一方技能提供 skill-creator 与 skill-installer。两者使用现有技能目录、输入器和工具权限。默认目标是应用数据目录的 `skills/<name>/`，它是 Core 原生用户来源，跟随当前应用配置目录。调用者可以明确选择其他目录。Core 判断当前会话是否会发现目标，显示实际目的地。对 PiArc 发现范围外的目录，用户仍可确认写入。

Claude 配置兼容层继续只读。明确指定给 Claude 发布技能时，允许写入 `.claude/skills/` 下的技能目录。这项例外只覆盖经过核对的技能树，不扩展到 Claude 设置、插件、hooks 配置或会话。安装含 hooks、预授权工具的技能，或替换既有技能，均须展示实际影响并取得一次用户决定。安装完成后运行技能仍依其来源走原有权限规则。

将仓库作为插件安装还涉及启动代码和注册工具，独立 skill 的安装只复制所选目录。选择用户目录会影响之后使用该目录的所有工作区。改变外部客户端的目标、扩大 Claude 可写范围或添加自动更新时复核本决策。
