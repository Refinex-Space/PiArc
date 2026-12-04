# 交互式计划与实时任务进度验收

## 结论

PiArc 已有正式的计划审批、分支内的执行清单和历史恢复。此次沿用 Core 的审批账本与 Agent Host 的 TodoWrite 工具，补上步骤编辑、执行关联、输入框附近的实时进度和异常状态。普通多阶段工作可以直接建清单；正式计划需要用户批准后才可进入执行。

## 现状与交付矩阵

最初的 macOS 打包版已用本地严格模拟服务复现。计划审阅栏只提供决策，正文和侧面板呈现 Markdown。任务卡以调用参数显示进度，后一次调用会替代前一次卡片。基线的 Composer 退回计划、行内评论、清单与侧栏同步两条 Electron 旅程通过。新回归测试额外重现了未成功调用显示 1/1，以及旧历史窗口覆盖新清单。

| 能力 | 调查时 | 交付后的行为与验证 |
|---|---|---|
| 简单任务、复杂度判断、步骤质量 | 已有，需改善 | 主模型按上下文选择工具。指引区分单个动作与多阶段工作，使用会话语言和可验证的阶段。没有新增模型请求。真实模型的采用率未做统计。 |
| 自主清单与实时更新 | 已有，需改善 | 可单独调用 TodoWrite；一次成功结果同时生成对应的历史行和当前清单。回放不会将调用参数或失败更新计入进度。 |
| 当前步骤、增删、排序和重试 | 部分实现 | 全量替换，新增可选稳定 id。改名、重新排序可沿用同一身份。旧数据按描述及其在同名项中的次序渲染。旧格式无法判定同名、同描述两项的个体身份。 |
| 失败、受阻、取消、跳过 | 缺失 | 四种状态贯通工具参数、结果、协议、历史和界面。完成数只计 completed，当前有效列表长度为分母。未做完的步骤可跨回合保留。 |
| 结束前整理任务 | 已有，需改善 | 模型收到结算指引，已有停滞提醒沿用。直接删除开放项再宣称剩余清单全完成会被工具拒绝。阶段是否真的完成仍依赖模型按证据报告。 |
| 只读规划、审批、评论和 Composer 反馈 | 已实现并验证 | 复用现有 Core 裁决、两种批准方式、原文评论、停止及排队。原审批快捷键仍适用。 |
| 卡内修改、增删、排序、提交 | 缺失 | 审批卡内直接编辑。提交通过版本绑定的 deny 携带修改的完整方案和原文评论。下一次批准作用于模型重拟的完整方案。 |
| Markdown 与修订 | 部分实现 | 复用 Lezer 语法树，支持明确步骤段的扁平列表或独立有序清单。风险段、验证段、代码块保留原文与换行。含嵌套列表或含义不明确的文档保留 Markdown 审阅与 Composer 反馈。 |
| 从批准到执行 | 部分实现 | ExitPlanMode 返回获批 entry ID。TodoWrite 可显式引用该 ID，Harness 对照当前分支后保存该关联。审批本身不会写入任务进度。 |
| 正文、Composer 和重复卡片 | 部分实现 | 运行中只在当前会话输入框上方显示一条可展开的进度。其位置固定，任务更新能保留展开选择。正文保留每次更新；回合结束后最近的成功记录显示完整卡片。 |
| 会话切换、重载、回退、Fork、压缩 | 已有，需改善 | 当前清单来自分支工具结果，历史行读取各自的成功结果。新记录包含最后写入的回合，使当前清单在长会话分页之后仍可恢复。历史回包与同期通知逐字段合并。 |
| 重连、并发审批与撤回 | 已实现并验证 | Core 在 session actor 按 seq 排序、补缺或发出 resync。窗口答复携带请求 ID、版本和连接 epoch。另一个窗口退回计划会使正在编辑的旧卡失效。 |
| 交互、主题、键盘与布局 | 部分实现 | 卡内按钮、步骤文本、计数有固定对齐列。长文本可换行。超过七步的清单默认收起，长计划可展开其余步骤。输入法沿用审批键盘守卫，显式编辑模式屏蔽执行快捷键。 |
| 后台进程生命周期 | 不适用 | 执行进度完全来自 TodoWrite，本专项没有改动后台进程、终端或 Monitor 的归类。 |

## 实现与边界

- Harness 的 `todos.ts` 校验修订关联、任务 ID 与结果。工具结果保留 `todos`、`todoTurnId` 和显式的 `todoPlanEntryId`。计划记录仍由 `plan-mode.ts` 写入。Tool Profile、停滞提醒及压缩重注入共用同一组状态。
- Rust 协议定义在 `harness.rs` 和 `turn.rs`。`runtime/items.ts` 在实时和历史两条路径中投影成功结果。新字段为可选，旧分支中原有的三态工具结果照常恢复。
- 步骤解析和回写在 `approvals/plan-steps.ts`。编辑器只更新本窗口草稿，`PlanApprovalCard.tsx` 通过 `answerRequest` 发答复。提交失败时保留草稿；退回的原调用、反馈和下一次提交按顺序保存在对话中。原始来源、步骤和修订文本均按文本处理。
- 草稿绑定当前审批对象，在本窗口切走、虚拟化卸载后仍可返回。关闭或重载窗口会丢弃未提交的卡内编辑。另一个窗口可以对它实际看到的原版作出有效决定；旧窗口随后只能审阅新版。Composer 的普通草稿、提及与附件走原有流程。
- `transcript/TaskProgress.tsx` 展示当前计数、状态与步骤。`store/transcript.ts` 在已有的行索引更新时同时索引已保存的清单。`rows/harness.tsx` 为每次历史变更读取当时的内容。单次工具调用、后台进程退出和经过的时间均不会推动进度。
- 正式计划编辑接受明确步骤章节的中文、英文标题。其他语言可用独立有序清单，复杂文档可在 Composer 中反馈。每回合的进度保存模型最后一次明确报告，多个进行中步骤均按原状态呈现。卡片计数不估算耗时。

## 视觉与机制参考

Pasta UI 的公开预览实操覆盖进入编辑、修改、删除与新增步骤。采用其字段原位编辑、稳定文本列、轻量状态标记和就近操作的做法。PiArc 使用自身令牌、图标、主题与键盘体系，开始执行需要显式批准。[Pasta UI 计划审批卡](https://pastaui.com/docs/component/plan-approval-card)

Claude Code 文档区分计划模式、执行清单及后台任务；Deep Research 的公开产品说明支持先调计划、再执行、执行中查看进度。Codex 的公开 app-server 文档与本地只读源码展示结构化计划事件，开源处理器在 Plan 协作模式中限制 update_plan。上述资料只用于确认公开行为。PiArc 的审批、分支关联、任务恢复及权限检查依据本项目源码。[Claude Code 工作流](https://code.claude.com/docs/en/common-workflows) · [任务清单](https://code.claude.com/docs/en/interactive-mode#task-list) · [Deep Research](https://help.openai.com/en/articles/10500283-deep-research-in-chatgpt) · [Codex App Server](https://developers.openai.com/codex/app-server)

## 验收记录

环境为 macOS Apple Silicon、开发打包版 Electron、真实 Core 与 Agent Host、本机严格模拟模型。模拟模型负责可重复的工具选择、步骤与回复，审批、回合中断、进度事件、历史数据库及窗口间传播均走产品接口。

| 检查 | 结果 |
|---|---|
| 全工作区测试 | `npm test`，406 个测试文件通过，3,744 项通过。macOS 按既有条件跳过 1 项 Windows 专属用例。 |
| 关联单元与协议测试 | `npx vitest run` 定向执行 approvals、transcript、清单与转录 store、Harness、运行时投影/历史/Fork 和 protocol。61 个文件，1,501 项通过。包括稳定身份、异常状态、空清单、结算、版本关联和历史覆盖回归。 |
| Rust 协议与审批 | `cargo test -p piarc-protocol` 49 项通过。`cargo test -p piarc-testkit --test sessions permissions::` 4 项通过，覆盖版本过期、竞争答复、崩溃和撤回。协议 Clippy 与 rustfmt 通过。 |
| Harness 场景 | `cargo test -p piarc-testkit --test scenarios -- todo- plan-mode- plan-entry-restart plan-keep-planning ctx-compact-restore`，9 项通过。覆盖当前分支、压缩重注入、停滞提醒、计划门禁和重启。 |
| Electron | 两轮定向打包版测试合计 24 个不同场景通过。广覆盖轮 22/24，另外两项修正夹具同步后重跑通过。最后的 4/4 专项包括完整生命周期、结构增删撤销/重做、双窗口失效、中断保留进度，以及 Composer 将草稿和反馈送进同一条消息。 |
| 具体状态断言 | 点击提交修改后，检查模型请求实际含替换后的步骤和原风险段。两次成功 TodoWrite 将同一已展开的 DOM 更新为 1/3、2/4。重新打开会话后，读取真实历史核对已批版本、手动权限模式和 blocked。后续回合真实报告 4/4。 |
| 焦点和滚动 | 审批防误触、输入法合成守卫、空草稿/有草稿的快捷键、预测与会话隔离、用户滚离底部暂停跟随、面板变窄保留行高均经 Electron 旅程。macOS 系统中文输入法候选窗与 Windows IME 未实机检查。 |
| 视觉与无障碍 | 计划审批卡、Todo 行和计划面板的亮暗主题 axe 报告均为零项违规。ego-browser 在本地生产组件上实操增删、移动与提交。暗色紧凑布局下，卡片宽与内容宽均为 324 CSS px，三行文本起点均为 68 px，键盘焦点 1 px，减少动效时动画时长为 0 s。 |
| 工程门禁 | `npm run package:desktop -- --flavor development`、`npm run typecheck`、ESLint、Prettier、i18n、协议漂移、契约样本、设计令牌、提示词原创性和 `git diff --check` 通过。原创性核对使用 3,533 份参考文本，连续十词匹配为零。 |

仓库根目录下的本机验收材料位于 `tmp/evidence/interactive-planning/`。`planning.webm` 是真实 Electron 操作录屏。`review.png`、`edit.png`、`running.png`、`blocked-dark.png`、`completed.png` 截自同一条审批与执行旅程。`narrow-edit-dark.png` 来自本地组件的紧凑布局复核。明暗主题 axe 原始结果在 `tmp/evidence/interactive-planning-final/axe/`。

此次 Windows 11、Intel Mac 及其原生输入法未实机验收。分屏由宽度与滚动用例覆盖，未逐一验收每一种原生弹出窗口排列。付费模型对规划指引的采用率需要独立评测。

## 代码入口

| 链路 | 文件 |
|---|---|
| 工具输入、结果与分支恢复 | [TodoWrite](../../agent-host/src/harness/todos.ts)、[会话 Harness](../../agent-host/src/harness/session-harness.ts)、[批准计划记录](../../agent-host/src/harness/plan-mode.ts) |
| 协议与实时/历史共用的投影 | [Harness 契约](../../crates/piarc-protocol/src/harness.rs)、[会话条目](../../crates/piarc-protocol/src/turn.rs)、[Agent Host 投影](../../agent-host/src/runtime/items.ts) |
| 审阅、编辑与确认 | [计划卡](../../apps/desktop/src/renderer/approvals/PlanApprovalCard.tsx)、[步骤解析与草稿](../../apps/desktop/src/renderer/approvals/plan-steps.ts)、[步骤编辑器](../../apps/desktop/src/renderer/approvals/PlanStepsEditor.tsx) |
| 进度与会话界面 | [清单视图](../../apps/desktop/src/renderer/transcript/TaskProgress.tsx)、[历史行](../../apps/desktop/src/renderer/transcript/rows/harness.tsx)、[Composer 接入](../../apps/desktop/src/renderer/shell/Conversation.tsx)、[恢复合并](../../apps/desktop/src/renderer/store/harness.ts) |
| 可复现验证 | [Electron 旅程](../../apps/desktop/e2e/plan-mode.e2e.ts)、[本地服务脚本](../../apps/desktop/e2e/scenarios/planning-lifecycle.json)、[计划与清单工具测试](../../agent-host/src/harness/host-tools.test.ts)、[历史行回归](../../apps/desktop/src/renderer/transcript/rows/rows.test.tsx) |

## 长会话性能与验收口径

在同一台 Apple M1 Max 上串行运行完整 `npm run bench:t19`。测试使用真实打包应用、约 64 秒的模型输出和万条消息的滚动场景。对照组从 `9576356e` 的源码独立打包主进程、渲染进程和 Agent Host，复用相同的本机 Core 二进制、工具链和第三方运行时。专项进行期间主分支另有桌面菜单改动，这一对照用于确认既有版本的表现。该性能脚本的流式回合包含一次 Read。实际执行清单连续更新的原位性另由上述 Electron 旅程验证。

| 指标 | 对照版 | 最终实现 | 仓库预算 |
|---|---:|---:|---:|
| 流式帧工作时间 P99 | 16.689 ms | 16.949 ms | ≤12 ms |
| 超过 50 ms 的长任务 | 0 | 0 | 0 |
| 万条历史滚动 | 59.996 FPS | 59.995 FPS | 四舍五入 ≥60 FPS |
| 千条历史冷打开，5 次最大值 | 178.0 ms | 71.5 ms | ≤170 ms |
| 缓存会话切换，5 次最大值 | 30.6 ms | 32.8 ms | ≤100 ms |

两次完整命令均以非零状态退出，首先触发帧工作 P99 断言。最终版与对照相差 0.260 ms，单次配对不足以判断该差值是否由规划功能造成。首次专项测量为 17.109 ms。已有性能记录在同型号机器上既测到过 16.4 ms，也达到过 8.41 ms，因此本次采用维护者允许的专项例外，将共现的超预算记录作为性能待办，保留全项目 12 ms 预算、断言及基线。原始数据对应 `timings-first.json`、`timings-control.json`、`timings-candidate.json`。[性能历史](../engineering/performance.md)
