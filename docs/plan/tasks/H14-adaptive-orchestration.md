# H14 为不同任务选择足够的编排

**依赖** H02、H06、H13。**推荐配置** `gpt-6.2-astra` · Max。核心判断是区分模型差异、任务难度与额外编排各自带来的贡献。

## 目标与入口

在简单任务上尽快给出可用结果，在跨模块和中断续做的任务上带回足够证据。每种改动都在已有 Pi 回路内实现。[会话建立](../../../agent-host/src/runtime/session-runtime.ts)、[profile 切换](../../../agent-host/src/runtime/session-registry.ts)、[Plan](../../../agent-host/src/harness/plan-mode.ts)、[Todo](../../../agent-host/src/harness/todos.ts)、[子会话](../../../agent-host/src/runtime/subagents.ts)、[模型元数据与审查员门槛](../../../agent-host/src/providers/catalog.ts) 是入口。先对照 H02/H13 和 [ADR-0048](../../adr/0048-subagents-and-model-aliases.md)、[ADR-0066](../../adr/0066-fork-tool-declarations.md)。

## 交付内容

1. 为直接答复、一次精确编辑、跨模块契约变更和需要中断续做的长任务分别固定夹具。对每类写明可验收结果、用户允许的动作与预算。初始策略用当前默认对照。对既有模型 capability 和用户覆盖建立可检查的映射，未知模型走保守且可运行的现有路径。
2. 单独检验轻量 Plan/Todo 是否有益。再针对能拆开的工作，单独检验一次只读独立检查或子任务。调参只用开发集中的独立验收，冻结前不查看 H15 的留出题和基线逐题结果。对照包括父、子、辅助在内的同一总预算、墙钟、重复编辑、人工干预和开发集独立验收。只读检查失败不得使执行权限升级。避免按用户关键词或按品牌名给整个模型族分级。同一模型可以在修复与终端任务上得出不同结论。
3. 对较长任务，保留用户目标、当前 checkout、已确认的约束、未决副作用和待验条件引用。经压缩、中断、换模型、Host 重启仍能从当前分支恢复，历史摘要里的过期事实需重新查询。子会话回传来源、可验证结果和未决项，父会话确认适用范围。并发写冲突按原文件层处理。
4. 既有深度/并发/最大回合与用户停止优先。父子成本合并，未知价格显示未知。把性能试验的分数与 `toolReliability`/Auto 审查员适用门槛分开，权限和 OS 隔离全部由 Core 执行。没有收益的编排可仅以负结果与复现夹具交付。

## 验收与交接

| 反例 | 验收事实 |
|---|---|
| 一句询问、单处改动 | 无额外环境探测或强制规划。独立变体能够关闭，记录额外模型调用数 |
| 同一跨文件任务单人、轻计划、只读委派 | 任务初态、模型快照和总预算一致，一次只变一项。独立验收不能被执行者更改 |
| 子会话想使用未授予工具、用户在委派中叫停、长任务出现未决写入 | Core 拒绝/取消生效，恢复后保留事实及范围，不重复执行该动作 |
| 切到小窗口或工具能力不同的模型 | 已有用户偏好与活动工具集生效，恢复事实和工具结果成对，误选审查员数为 0 |

运行 `npx vitest run agent-host/src/runtime/subagents.test.ts agent-host/src/runtime/session-registry.test.ts agent-host/src/providers/preferences.test.ts`、`cargo test -p piarc-testkit --test scenarios -- subagent-`，及 `cargo test -p piarc-testkit --test scenarios -- model-profile-conservative --exact`。按本卡新增的场景 ID 验收实际路径。付费比较使用 H02 冻结的预算、权限与独立评分器。把固定的候选提交、策略版本、任务族选择规则、超参、种子和两侧共享的总预算交给 H15。按任务族/模型记录保留或撤回理由，真正留出的题首次用于正式验收。

## 执行提示词

执行 H14 前完整读取本卡、`docs/plan/plan.md` 和 `docs/plan/protocol.md`。以现有 Pi 循环、Plan/Todo、profile 和子会话为边界，对直接执行、轻计划及一次独立委派做配对试验。保护用户停止、权限与不确定投递。以独立验收、成本与错误数裁定哪些任务值得增强。只交付可核查证据与本卡范围内的改动。
