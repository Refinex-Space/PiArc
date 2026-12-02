# H06 故障恢复与投递对账

**依赖**　[H05 可复核的验证记录](H05-verification-evidence.md)。先读[总计划](../plan.md)和[逐卡交付约定](../protocol.md)。

**推荐配置**　`gpt-6.2-astra`，推理深度 `max`。关键在于区分“尚未派发”“可能已生效”和“已得到结果”，以及 Host 与 Core 分别退出时谁仍持有执行权。

## 目标与现状

一次工程任务遇到故障后，PiArc 能给出下一项可证明安全的动作。例如只读探测短暂失败可以有界重试，Host 断线时已由 Core 接管的后台测试可按任务 ID 查询。一次可能已写入的操作要先对账。用户取消后应结束此次恢复。

当前 Pi 会话已经处理模型请求重试，Agent Host 分类上下文溢出、限流、认证、网络等失败。AHP 的在途账本在丢连接后报告 `uncertain`，Core 会话展示回合结果未知。属于 Core 的后台命令可跨 Host 崩溃继续，Core 重启则把遗留运行项目记为中断。文件检查点能核对受跟踪的写入。通过 shell 产生的任意副作用超出了文件检查点的证明范围。[现有错误模型](../../../agent-host/src/runtime/turn-errors.ts) · [AHP 在途账本](../../../crates/piarc-host/src/ledger.rs) · [会话未知通知](../../../crates/piarc-core/src/sessions/session.rs) · [后台任务生命周期](../../adr/0049-background-tasks-and-monitor.md) · [检查点范围](../../adr/0044-checkpoints-rewind-changes.md)

## 实施与交付

1. **先界定故障与已有所有者。** 对每一类记录观察来源、是否已派发、是否可能生效、可查询的收据/目标、下一动作、重试归谁计数。至少覆盖模型暂态失败和额度耗尽、网络/代理不可达、所需程序缺失、已得到确定性测试失败、权限被拒、用户取消、AHP 投递未决、Host/Core 重启。已得红测交给模型按错误修复。缺环境交给 H07/H09 能消费的结构化原因。模型服务重试沿 Pi 原有机制，网络决策继续遵从用户路由与沙箱策略。[Host 重启策略](../../../crates/piarc-host/src/supervisor.rs) · [Pi 运行入口](../../../agent-host/src/runtime/session-runtime.ts)
2. **先红后绿打通两个真实恢复动作。** 第一条令夹具中可证明无副作用的探测暂时失败，起始达到一次失败，随后恢复成功。记录每次尝试和输入身份。第二条在实际 Core 操作成功但回执未送达处断开，使用临时工作区内带独立计数的无害测试动作。重新进入会话后先观察 H05 收据、已有 task ID 或目标状态。若不能确定效果，则保留未知及人工核对依据。反复重连、重复通知、两个窗口同时继续时，实际副作用计数至多为一次。不要把未经分类的普通 shell 命令视为只读或可重放。
3. **让自动恢复有终点。** 在拥有本次操作的层限制尝试次数、累计等待和取消。选择可测试的有限上限并说明依据。可重试条件、退避和预算应能通过可控时钟确定性验证。将同一失败条件、相同输入/环境和没有新观察识别为无进展。持续失败时留下最后观测、已尝试的动作、需要改变的条件或可行的另一路径。已拒、被取消或正式移交人工的同一次操作不能因后台提醒、模型复述、改名再问而重新取得执行权限。新用户意图和已改变的条件仍可走原生授权流程。
4. **分别对账 Host 与 Core。** 标明副作用的所有者和生命周期。Host 崩溃后，查询仍由 Core 管理的后台任务和既有终态。Core 退出或重启时区分数据库已有终态、遗留 running 已被标 interrupted、记录缺失/目标不可检查。超时或回执丢失时绝不能凭“调用失败”推断“写入未发生”。直接复用 AHP 的不确定投递与 TaskManager 检索。外部系统无法提供幂等键或查询接口时，承认结果未知。重启、分叉、切回分支和过期会话的历史回复都不能携带先前的临时执行授权。[连接错误分类](../../../crates/piarc-host/src/error.rs) · [Core 任务状态](../../../crates/piarc-core/src/tasks/mod.rs) · [会话中断补全](../../../agent-host/src/harness/interruption.ts)
5. **提供后续准备任务可复用的一次决策。** 让真实工具返回清楚表达“可以重试”“先查询”“需用户核实”或“停止”的结论与理由。通过已有会话、工具结果、提醒或错误投影传递到模型与调用方，沿 H05 记录尝试、因果关系和查询结果。未经证明的任意命令不承诺 exactly-once。不要为恢复功能重建第二个 Agent Loop、数据库任务队列、独立授权系统或每轮模型评审。需要改变已接受的不重放等行为时，提交提议 ADR 并等待维护者决定该部分。

## 验证与通过条件

```text
cargo test -p piarc-host --test resilience
cargo test -p piarc-core --test background_tasks
cargo test -p piarc-testkit --test sessions tasks::
cargo test -p piarc-testkit --test sessions a_restarted_core_lists_resumes_and_shows_the_same_transcript
npx --no-install vitest run agent-host/src/runtime/turn-errors.test.ts agent-host/src/harness/interruption.test.ts
npm run build:agent-host
cargo test -p piarc-testkit --test scenarios -- turn-retry-recoverable-errors --exact
cargo test -p piarc-testkit --test scenarios -- turn-interrupt-pairs-tool-calls --exact
node scripts/harness-eval/run.mjs --self-test
```

- 故障矩阵覆盖派发前、派发后回执前、已持久化后回执前、回执后重复通知、并发恢复。记录每次的真实启动数/副作用计数、观测到的状态、模型请求数、最终停手原因。确定性错误不能无输入变化地自动重放。许可耗尽、已拒/取消和不可判定副作用的重复派发计数为 0。
- 同一操作在 Host 被终止、Core 有序退出和模拟上次异常退出三种情况下的走向要分别证明。已有的[真实后台命令回归](../../../crates/piarc-testkit/tests/sessions/tasks.rs)与[AHP 连接时序用例](../../../crates/piarc-host/tests/resilience.rs)继续通过。恢复 UI 出现“可重试”或能重新打开一段历史不足以证明对账成功。
- 选择一个会暂时无进展、随后因真实新输入而成功的样本，检查没有错误阻断。再选一个永远不改变失败原因的样本，验证在预算内停止。macOS 与 Windows 11 用同一逻辑夹具，进程终止和子进程清理由本机测试分别验证。测试不得依靠真实外部安装、断开机器网络或延长固定 sleep 制造竞态。

## 交接

H09 可据本卡识别已派发、可核验和须人工核实的准备操作。H14 可据此把无进展作为有证据的策略输入。交接故障分类表、真实取消/对账入口、每个故障点的期望计数、观测上限与跨平台未验项。脱敏原始记录存于 `tmp/evidence/harness/H06/`。

## 执行提示词

请在 PiArc 专项 worktree 只执行 `docs/plan/tasks/H06-recovery-and-reconciliation.md`。通读整卡、`docs/plan/plan.md`、`docs/plan/protocol.md`、H05 交接以及 Host/Core 对账约定。先用故障注入写可重复的失败测试，经真实会话入口证明只读探测可以在预算内恢复，未决副作用只能查询或移交。复用现有 Pi 重试、AHP、TaskManager 和 H05 收据，分开核实 Host 与 Core 重启、双窗口并发、拒绝/取消、无进展时的副作用次数，交接实测结果及无法知道的状态。
