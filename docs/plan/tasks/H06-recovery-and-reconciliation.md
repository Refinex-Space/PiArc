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

## 实施交接 · 2026-12-03

基线 `5173f327`，macOS ARM64，Node 24.22.2，本机严格 mock，模型费用为 0。工具运行者在原权限检查后决定是否派发。正常输入的幂等归打开的 Host 会话。Core 只保留已开始副作用的输入关联和 HostLedger 已报告的未决输入。正常回合收尾删除临时关联，Core 冷启动把上次没收尾的关联转为未决。重复提交未决的原 `requestId` 返回 `uncertain` 和可用的原 `turnId`；用户可以从原会话查收据、核实目标或发起新请求。见 [ADR-0030 第 6 条](../../adr/0030-transcript-and-composer.md)。

### 故障与下一动作

| 观察与归属 | 派发证据和下一动作 |
|---|---|
| 模型服务暂态、额度、认证 | Pi 按既有参数重试。Host 以 `turn/retrying`、`turn/completed.errorKind`、`retryable` 报结果。`rateLimit` 可重试表示暂态，额度耗尽为不可重试，StopFailure 报 `billing_error`。认证需更新凭据。恢复层追加的模型重试数为 0 |
| DNS、连接、代理、TLS | WebFetch 的 Core 错误带 `details.reason`（`resolve`、`connect`、`proxy`、`tls`），服务商接入故障沿用 `network`。沿用户配置的路由复核，恢复过程不另选出口 |
| 程序不可用 | Core 确知所需 shell 不存在时给 `notDispatched/programUnavailable/changeInput`。实际 shell 进程退出 127 时给 `resultKnown/programLookupRequired/changeInput`。H07 在真实执行环境核实缺项，H09 据后续用户意图处理 |
| 只读文件探测暂态故障 | Core 只对 `Read` 的首次本地 `fs/stat` 观察处理 `EBUSY`、`EAGAIN`、`EINTR`。最多 3 次，等待为 25、50 ms，重试总窗口 250 ms，足以容纳短锁竞争。等待支持取消。单次已经进入内核的文件 I/O 由操作系统收尾。成功、耗尽和最后 OS 代码随本次工具结果返回 |
| 同一条件下继续失败 | `noProgress/stop` 的 Read 保留范围、文件大小和修改时间的指纹以及次数。相同文件条件和同一用户意图下换调用号不会重开预算；条件变化或新的用户输入可继续。对同一负面观察，模型第一次能读到原因，再次要求相同动作时当前 Pi 回合停止。其他文件与不同操作仍能处理 |
| 定向测试失败 | 已登记的 Node 用例返回 `testFailed/changeInput`；当模型明确列了 `verification_inputs`，再次要求运行同一命令时检查上次真实用例结果、目录、checkout、沙箱、被测文件与工具指纹。输入未变即交给模型检查错误；实际输入改变后在同回合重新运行。检查范围以 H05 的 `inputPaths` 为准，用户可在新回合主动重跑 |
| 用户拒绝、取消及过期审批 | 对明确拒绝或失效的操作留负面记录。相同意图内的重复调用继承停止原因。真正送达的用户消息结束先前意图，重新执行经过原审批阶梯。ADR-0056 强制沙箱外审批保留专门的人工卡：原调用重放仍受已拒记录约束，新的调用号须取得用户对该次操作的实际同意。取消 Read 回合会终止 Host 等待并撤回 Core 恢复。旧审批和 JSONL 分支历史不给执行权限 |
| AHP 写队列满、未发、超时、断连 | HostLedger 区分未写入的请求及写出后没有最终回复的请求。前者的下一动作可为 `retryDelivery`，后者须核对。`CoreBridge` 对预先关闭的连接、编码失败、发送后断连和取消也带投递分类。重开时 `policy/recover` 只查拥有方、分支回合、调用号、操作种类和目标摘要一致的记录 |
| 前台、后台与终端 | 对获准的 Bash、PowerShell、终端 Bash 和 Browser，Core 在实际派发前原子占用 H05 尝试。同一已登记调用再次送来时查询原尝试。已知终态给 `useResult` 或 `changeInput`，运行中的已登记后台任务给 `queryTask` 和已有任务 ID。终端的任务生命周期和已登记测试用例各自报告 |
| Host 重启、Core 退出或上次异常终止 | Host 单独重启时从还在的 TaskManager 查任务。有序退出由 Core 停进程树。冷启动保留终态，把遗留 running 标为 interrupted。只有预留记录而无启动或终态证据、目标不可查或历史输入不匹配时，答复为未知并交给用户。正在派发与未决输入的最小关系随会话删除 |

### H09 与 H14 的入口

- 机读契约在 `crates/piarc-protocol/src/recovery.rs`。读取 `delivery`、`reason`、`action`，再按需读取 `inputId`、`attempts`、`waitedMs`、`lastCode`、`attemptId`、`taskId`、`status`、`exitCode`。`waitedMs` 来自单调时钟实际经过的退避时间；操作输入只保存摘要。传输错误的旧 `retryable` 字段仍然兼容，恢复副作用时必须读投递证据。
- H09 可复用 `ToolIo` 的实际派发占用和负面观察模式。H05 的 Core 收据与当前 TaskManager 是查询入口，`policy/recover` 和 `transcriptWindow` 负责模型、客户端读回。H09 的具体准备动作仍须绑定原始用户意图、checkout、版本和一次授权，并有自己的实际目标核验。
- H14 可从真实工具结果的 `noProgress`、输入指纹、原尝试号和已试次数判断停手。宿主只对已核实的内置工具负面结果或原生拒绝收口。通用 shell 命令、第三方工具和外部服务的文本无法证明幂等。相同 shell 文本可识别，任意重写后语义相等的程序通常无法判定。
- 当前追加式会话和历史格式兼容旧记录。缺少原调用绑定或历史出现歧义时保持未知。文件写入仍按既有读后改、路径许可和检查点归属复核；普通 shell 写入的外部效果需要实际目标或该系统自己的查询接口。

### 红绿证据

| 故障点 | 实际动作及次数 |
|---|---|
| 首次只读探测遇到 EBUSY | 基线只探测 1 次并失败。修复后探测 2 次，文件内容到达模型，共 2 个模型请求 |
| 相同输入反复处于忙碌 | 累计 3 次探测后停手，改调用名不增加探测；第一次任务 2 个模型请求。新用户输入和文件变化后第 4 次探测成功 |
| 退避时取消或超过 250 ms | 两种场景均只探测 1 次。取消时 1 个模型请求，回合 interrupted。时钟到期时 2 个请求，模型能报告最后观测 |
| 上层双窗口重复投递 | 基线实际文件追加 2 次。修复后写入已完成、回复尚未送出时杀 Host，两个窗口重交及 Core 冷启后重交均报告原回合未决，写入总数 1，模型请求 1。原进程退出码 0 可从 H05 读回 |
| 文件已追加、进程尚未退出 | 从真实前台命令的 stdout 得知无害写入已发生，此时杀 Host。Core 历史为 interrupted，模型收到 verifyWithUser，文件计数为 1，共 2 个模型请求 |
| 下层两连接重新 preflight | 基线普通工具自身多启动 2 个进程，总写入 3。修复后同一回合与调用号在 `exec/run` 派发前被收口，独立计数 1；重开库、无新用户输入的自动唤醒与改工具调用号保持 1。新的用户回合可执行第 2 次 |
| 后台已经开始、工具回复丢失 | 真实后台进程经历 Host 重启；模型拿到已有任务 ID 的 `queryTask`，同一尝试从 running 到 succeeded，共 2 个模型请求、1 次副作用 |
| 真实用例失败、同一检查重述、修复输入 | 同一回合 5 个模型请求，独立文件计数显示只启动 2 个测试进程，Core 的两次用例观测依次为 failed、passed |
| 人工拒绝后改调用名 | 原回合真实副作用 0；新用户回合重新弹出原生审批，经同意产生 1 次副作用，两回合共 4 个模型请求 |
| 项目程序缺失、终端任务打开 | 两个独立场景各 1 次派发、2 个模型请求。前者得到退出码 127 和环境查询建议；后者绑定运行中的真实终端任务，测试用例数留空 |

复现入口为 `cargo test -p piarc-testkit --test sessions recovery:: -- --nocapture`（10 项正常会话、11 组观测）和 `cargo test -p piarc-core --lib dispatch_reconciles_across_connections`（同时绕开上层输入去重验证下层计数）。上述夹具仅使用本机临时工作区、严格 mock、测试输入、可控时钟和既有 ToolIo 观察器。原始日志、独立监督者复测和机器可读观测在 `tmp/evidence/harness/H06/`。本机原生验证覆盖 macOS ARM64；Windows x64 交叉类型检查已通过，Windows 11 实际进程终止、文件共享锁，以及 Intel macOS 的结果留 H15。


### 最终验证

| 定向命令 | macOS ARM64 结果 |
|---|---|
| `cargo test -p piarc-testkit --test sessions recovery:: -- --nocapture` | 10/10，通过后生成 11 组实际计数 |
| `cargo test -p piarc-core --lib -- dispatch_reconciles_across_connections tool_io::verification::` | 3/3，覆盖同一工具调用的两条真实授权连接、冷开库、缺回执、分支归属 |
| `cargo test -p piarc-host --test resilience`，`cargo test -p piarc-core --test background_tasks` | 23/23，4/4；另有 exec_commands 10/10、terminal 7/7 |
| `cargo test -p piarc-testkit --test sessions -- tasks:: permissions:: verification:: a_restarted_core_lists_resumes_and_shows_the_same_transcript` | 17/17，通过后台进程所有者、权限过期、H05 收据和原历史冷启动回归 |
| `node scripts/ci/run-l2.mjs` | 273 通过、3 个 Windows 专项按平台跳过，215/215 能力匹配。原有 `sandbox-unsandboxed-retry` 在首轮暴露硬性人工裁决冲突，修复保留原断言，单跑与完整复跑均通过 |
| `cargo test -p piarc-protocol --test contracts`，`node scripts/ci/check-contract-samples.mjs`，`cargo test -p piarc-store --test migrations` | 契约正反例两组通过，241 项有正反样本，迁移 4/4 |
| `npm run build:agent-host`，`npm run typecheck`，`npx --no-install vitest run agent-host` | 构建、类型检查通过，63 文件 415/415。单跑 turn-errors 与 interruption 为 26/26 |
| `cargo clippy -p piarc-core -p piarc-store -p piarc-host -p piarc-protocol -p piarc-fs --all-targets -- -D warnings`、变更 TS 的 ESLint、`node scripts/harness-eval/run.mjs --self-test` | 通过。原创性检查 3,533 份参考文本，连续 10 词匹配窗口为 0 |
| `cargo check --target x86_64-pc-windows-msvc -p piarc-core -p piarc-host -p piarc-store -p piarc-fs -p piarc-testkit --tests` | 经仓库的 Windows 交叉检查配置通过 |

额外运行的 `cargo clippy -p piarc-testkit --test sessions -- -D warnings` 被基线已有的两个测试函数行数拦住：`sessions/environments.rs:60` 为 130 行，`sessions/input.rs:142` 为 88 行，标准为 80 行。对照 `5173f327` 两个文件没有差异。H06 的生产 crate Clippy 与正常会话测试均通过。

### H09 集成时的权限回归复核

同一操作已经被用户拒绝，随后管理员或用户增加明确的拒绝规则时，Core 原先把这次裁决的审计步骤也写成 `recoveryStop`。修复后当前生效的拒绝规则提供具体原因和 `denyRule` 审计。移除规则、模型改换调用号后，已记录的拒绝仍有效。真实用户提出新请求后仍需依原权限流程重新获批。原先用同一无回合夹具模拟多次互相独立的人工答复的测试，现显式经过会话收到用户输入的边界，保留了原有规则、审查和技能授权断言。

在 macOS ARM64，完整 Core 权限组 `cargo test --locked -p piarc-core --lib -- tool_io::policy --test-threads=1 --nocapture` 通过 125/125。自动裁决 1,000 次的 P95 为 1.65 ms，预算 2 ms。并行构建时的首轮 P95 7.34 ms 保留作负载对照。严格 mock 通过正常会话重放同次拒绝、改调用名和再次真实批准，独立复跑 1/1。原始结果在 `tmp/evidence/harness/H09/supervisor-policy-complete.log` 与 `supervisor-recovery-real-session.log`。

## 本轮收口

macOS 的拒绝、断连、真实副作用计数与后台任务读回已有可重评证据。Windows 普通用户进程与进程树的原生验证按维护者决定移交 Windows 端。[收口报告](../../research/harness-closeout.md) · [Windows 设备提示词](../windows-harness-handoff.md)

## Windows 11 x64 原生验收（2026-12-03）

候选 `7f7997fb`，临时目录路径含空格和中文。`cargo test -p piarc-testkit --test sessions recovery::` 10/10、`verification::` 9/9。首轮旧会话夹具把 `\\?\` 路径写入 Pi 会话头，导致 1 项失败，已修正夹具。进程树部分：Core `background_tasks` 4/4，KillShell 结束子进程与孙进程并保留输出；`terminal_windows` 2/2；`exec_commands` 12/12；`piarc-exec` 54/54；会话 `tasks::` 2/2；打包版 `agent-host-kill` 1/1。前台取消与停止 Monitor 后私有监听全部关闭。Windows 11 ARM64 为 `NOT RUN`。[Windows 一节](../../research/harness-closeout.md#windows-11-x64-原生验收) · [机读摘要](../../research/harness-windows-qualification-index.json)
