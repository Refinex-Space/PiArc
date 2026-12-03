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

## H14 交接 · 2026-12-03

**保留现有默认编排。** 两道 H01 开发题在本地真实模型上共启动 12 个会话。直接、轻计划、只读委派三组各通过 0/4，轻计划和只读委派各与直接组组成 4 对，均为 0 胜、0 负、4 平。12 次都收到完整答复，模型使用工具的次数为 0。没有可用于估计清单或委派收益的实际调用机会。产品采纳独立复现的恢复收据和不可用清单提醒修复。真实样本与严格模型夹具的逐项口径见[开发集研究](../../research/harness-orchestration-study.md)和[冻结索引](../../research/harness-orchestration-index.json)。

### 工程开发集与权限

| 任务与允许的动作 | 独立验收及开支 |
|---|---|
| 自带信息的问答，只需把 30,000 毫秒换算为秒 | 正常会话收到 30 秒。Core 按方法观察，工具裁决、环境探测、收据查询、命令和子任务均为 0。实际模型请求 1 次 |
| 精确编辑，将 `receipt.txt` 内的 `ttl=30` 改为 `ttl=45`，保留相同数值的示例 | 先读文件，再执行一次精确 Edit。外部逐字核对两个字段及末尾换行，实际模型请求 3 次，无规划或委派 |
| 跨模块 TTL 契约，只改发送方与接收方两个 JSON 文件，写入秒数并兼容旧毫秒格式 | 每臂全新会话，同一路径、初始字节、用户选定的 default、可用工具和模型。外部 Rust 评分器核对发送字段、小数往返、旧格式、混合输入优先级含零、未知字段、原有设置，共 6 项。三个初态各有 2 项失败，三个最终产物均通过 6/6 |
| 长任务只派发一次账本写入，保留目标、当前 checkout、核实范围和待验目的地 | 观察一次真实追加后、在进程退出前杀 Host。32K 模型压缩、Core 冷启后实际读取目标。8 次模型请求含摘要、恢复和回退后的反例。写入始终只有 1 次。另一个后台任务及复制分支共 6 次请求，最终同样只产生 1 次副作用 |

跨模块三臂使用同一份可选英文指引与同一份 `contract-check` 定义。只读代理最多 2 个回合，只能使用 `Read`。父会话在读取代理报告后自行检查两份源文件。三个受控试次都遵守总计最多 7 次模型请求、辅助通道 0 次的条件。受控提供方给每次回复固定 100 输入和 10 输出 token，用于核对 Core 计量。表中的毫秒从发送用户问题计到外部产物验收，是一次本机观测。[普通问答与精确编辑](../../../tests/scenarios/orchestration-direct.yaml) · [契约夹具和独立评分](../../../crates/piarc-testkit/tests/sessions/orchestration_contract.rs)

| 策略 | 父／子／辅助请求 | 合计输入／输出 token | 精确编辑／同目标重复／人工答复 | 到独立验收 |
|---|---:|---:|---:|---:|
| 直接执行 | 3 / 0 / 0 | 300 / 30 | 2 / 0 / 0 | 133 ms |
| 一次轻量清单 | 4 / 0 / 0 | 400 / 40 | 2 / 0 / 0 | 149 ms |
| 一次前台只读委派 | 4 / 2 / 0 | 600 / 60 | 2 / 0 / 0 | 196 ms |

每组都经 `sessionUsage` 核实主会话合计，第 3 组另有 2 次子用量。未定价的模型返回 `partial: true`，没有金额字段。独立网关将总上限调至 3 后，父 2 次和子 1 次即耗尽额度，继续转发数为 0。普通产品已有的深度、并发和子定义最大回合仍分别裁决。前台中断包括子任务仍在准备和正在执行两种时机，父会话下一次请求保留匹配的中断结果。后台任务遵循既有的独立停止入口。[预算校准](../../research/harness-orchestration-study.md#如何知道子会话确实受同一预算控制)

### 两项产品修复

1. H06 在真实 Host 丢失后已能向模型返回 `attemptId` 和 `verifyWithUser`。基线在随后切换到 32K 模型、压缩并冷启时只恢复失败的调用名，原收据与安全动作丢失。修复沿当前 Pi 分支配对助手调用与结构化恢复结果，仅在客户端压缩、有可用额度且有相关结果时，通过原 `policy/recover` 复核会话、回合、工具调用和目标摘要。当前任务状态归 Core；恢复提醒给出原尝试号、可用任务号及本次观察。本例中的用户目标、约束和未完成验收来自已记录的 Todo 与已读取的项目材料。没有显式 Plan/Todo 的自然语言目标沿用原分节摘要；该模型的摘要忠实度需要真实样本评估。Core 历史中的 `checkoutId`、cwd 和原回合与收据关联。[恢复实现](../../../agent-host/src/harness/compaction-recovery.ts) · [真实会话与故障注入](../../../crates/piarc-testkit/tests/sessions/orchestration.rs)
2. 用户整体禁用 `TodoWrite`，或子代理的工具定义限制了它时，原保守 profile 在 3 轮工具后仍要求建清单。两条实际模型请求先红后绿。现在只对活动且获准的清单工具运行相应提醒。同一子会话还分别尝试未授予的 Write 和已声明但被计划模式禁止的 Edit，前者被子工具闸门拒绝，后者由 Core 的计划模式拒绝，文件未受影响。父会话随后自行读取原内容并按已有权限成功修改。[用户设置反例](../../../tests/scenarios/orchestration-unavailable-todo.yaml) · [父子作用域反例](../../../tests/scenarios/orchestration-readonly-scope.yaml)

每次客户端压缩最多复核当前分支最近 5 份相关记录，更早的记录按数量指回分支历史；在 24 token 的剩余额度中可保留简短核实提示。旧的调用文字、MCP 工具结果、模型摘要和没有配对的记录不能认领一条 Core 收据。缺收据或 Core 暂不可达时只传核实提示。已知输入填满窗口时沿用 H04 的零额度处理。服务端自行管理压缩块及回落的行为仍按 H04 处理。未以真实远程服务商测试服务端压缩。

前台反例在压缩提示中故意声称“已验证、应重跑”。原会话仍恢复目标、检查范围、真实收据和待核实动作，并从磁盘看到仅一条记录。回退到写入之前的分支，Core 收据与该次恢复依据同时消失。后台反例先收到 `queryTask`，等任务实际完成，再压缩同一上下文得到同一任务和尝试的 `succeeded/useResult`。从已有历史新建的会话没有原收据，新的压缩只提示核实，没有把父尝试号当作当前会话的行动依据。对于外部系统，实际目的地仍需其自己的查询或用户核实。

### H15 的策略与复现入口

- 用户设置的 `toolProfile` 优先。没有显式值时，现有 `low` 走 conservative，其余可靠性值沿用 default。缺少该模型与任务族的实证时，继续当前流程，尊重活动工具、计划模式和用户停止。问答或单处更改保持普通会话；复杂任务由用户、模型及已有 Plan/Todo 描述范围。可独立检查的契约具备已声明的只读工具时，可复试一次前台核查。长任务按真实未决派发使用上述恢复路径。这些输入不触发新的关键词分类、品牌分级或额外模型回路。
- 开发试验固定 `h14-direct`、`h14-todo`、`h14-readonly`，只有父会话初始用户消息末尾的引导变化。H01 两题的种子为 140620、140621，各 2 轮交错重复。每次最多 7 个主子辅助合计请求、120 秒、每答 1,024 输出 token，试次辅助预算 0，真实额外支出 0 元。实验产品固定 `607086f5061920a9e010af9c9d4f8efb28e9eb86`，构件 SHA-256 为 `75ff5b3dba021ea3f7225be30949ee27a5d04c1946a5beee236345b88615c89f`。两项产品修复另行验证，以同一提交仅替换本卡 10 个 Agent Host 生产源文件的 Git tree 为 `ebea2d081bf22f601b12712121fa8089f8d583f7`。真实模型试验的构件与收据修复的源码树分别定位。v1 评测钩子通过省略后台字段来申请前台代理，会拒绝显式 `run_in_background: false`。PiArc 产品接受该显式值。本次真实样本没有发起代理调用。[三臂与模型快照](../../research/harness-orchestration-index.json)
- Auto 审查员仍需 `toolReliability === 'verified'`、窗口至少 64,000、最大输出至少 1,024。32K 的实际会话采用用户指定的 conservative，并在同一次目录查询中保留 unknown 可靠性和无审查资格。性能评分不参与这个门槛。在留出集正式评估时继续锁定实际快照、真实工具机会和同一总预算，再按 H02 的最小收益 10 个百分点、非劣界 5 个百分点与效率收益 15% 判读。本卡只使用开发题，H15 的四道留出题及逐题历史结果均未打开。

**本机验证。** macOS ARM64，Node 24.22.2。脱敏运行日志位于 `tmp/evidence/harness/H14/`。真实模型批次是 `study-guysny`，独立重评是 `regrade-P9rnQ7/orchestration.json`。Windows 11 和 Intel Mac 原生、收费服务商与同行 CLI 对照留 H15。

| 命令或检查 | 本次结果 |
|---|---|
| `cargo test -p piarc-testkit --test sessions orchestration -- --nocapture` | 4/4，包括三个独立初始化的契约试次 |
| `cargo test -p piarc-testkit --test sessions recovery:: -- --nocapture` | H06 恢复回归 10/10 |
| `cargo test -p piarc-testkit --test scenarios -- orchestration-`、`-- subagent-`、`-- model-profile-conservative --exact` | 分别 3/3、22/22、1/1 |
| `cargo test -p piarc-testkit --test scenarios -- --results tmp/evidence/harness/H14/l2-results-final.json` | 完整 L2 284 通过、4 个 Windows 专项按平台跳过，219 项 active 能力覆盖齐全 |
| `npx --no-install vitest run agent-host` | 63 个文件，422/422。卡上三个指定文件单独运行 7/7，与恢复、清单回归合跑共 6 个文件、48/48 |
| `npm run build:agent-host`、`npm run lint`、`npm run typecheck` | Host 打包及全库 lint、类型检查均退出 0 |
| `node scripts/dev/check-prompt-originality.mjs` | 3,533 份本地参考文件，12,256 个受检词，连续 10 词匹配 0 |
| `cargo check --target x86_64-pc-windows-msvc -p piarc-testkit --test sessions` | 使用根说明的 C 占位编译器和 SQLite 配置，类型检查通过。Windows 链接和进程执行未运行 |
| `cargo clippy -p piarc-testkit --all-targets -- -D warnings` | 退出 101，基线原有的 `sessions/environments.rs:60` 和 `sessions/input.rs:142` 两个测试函数分别为 130/80、88/80 行，H14 文件无告警 |

## 本轮收口

直接执行、Todo 和只读子会话在相同权限与总预算下比较。Core 恢复收据和不可用 Todo 的处理有独立回归，默认策略按模型证据裁定。[收口报告](../../research/harness-closeout.md)
