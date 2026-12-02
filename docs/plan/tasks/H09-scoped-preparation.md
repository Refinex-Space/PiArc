# H09 一次具体的环境准备与 Git 初始化

**依赖** H05、H06、H07。**推荐配置** `gpt-6.2-astra` · Max。涉及调用身份、并发、断线和用户授权，先确定哪个进程有权写入。

## 目标与入口

开发者希望在一个新目录里开始可追踪的改动。Git 已可用时，可以在对话中查看并批准在该目录初始化仓库，完成后继续原任务。若已经属于上级仓库或用户拒绝，则仍可做独立的文件工作。

沿 [Git checkout 识别](../../../crates/piarc-git/src/checkout.rs)、[用户询问](../../../agent-host/src/harness/questions.ts)、[Core 策略](../../../crates/piarc-core/src/tool_io/policy.rs)、[调用绑定](../../../crates/piarc-core/src/tool_io/policy/grants.rs) 和 [Git 写入入口](../../../crates/piarc-core/src/git/write.rs) 跟踪。Git 面板先打开已存在的仓库，Writer 要求信任并按 common dir 取锁，改写工作文件的操作另有忙闲检查。空目录没有可供此路径加锁的 common dir。正在运行的模型回合不能假扮成面板用户来调用它。根据 [ADR-0132](../../adr/0132-scoped-environment-preparation.md) 决定模型工具的正常执行接线，保留原有门禁。

## 交付内容

1. 以 Git 初始化为唯一真实写动作，验证 H07 的两个事实轴。没有 Git、位置未确定、裸仓库、上级仓库、子模块、linked worktree、已有脏文件时，建议与预期效果分别可解释。与当前任务无关时保持安静。
2. 让会话展示明确动作、目录、影响、替代方案和验证方法。Core 准备与批准时保存可比较的规范化计划及身份。普通表单答复只能选择意图。消耗真正的策略许可时同时核对会话、调用、checkout、参数、用户确认版本、有效期与连接。若同一交互同时收集意图与授权，必须由可信的操作入口提交完整、绑定的答复。
3. 本卡对初始化采用空闲目标，macOS 命令沙箱原有的 Git 元数据保护继续生效。发起工具先返回“待准备”，让当前回合结束并释放占用，此时仍只是提议。待目标空闲后启用卡上的执行确认，Core 处理这次真实用户动作时先锁定规范化目标的预期 `.git` 位置。与已有仓库的 canonical common-dir 锁使用相同协调机制。锁内复核信任、忙闲、父级拓扑、目标身份与指纹，再当场消费新授权。外部进程已创建或替换目标时停止或报告已存在。初始化后的第一笔面板写入应按同一实体串行。模型回合的旧 grant 随回合结束失效。另一会话仍在写、准备期间状态已变或提议到期时报告原因。已有仓库则报告现状，仍符合计划才执行，再把结果交给原会话继续。两个会话并发、点两次、取消和进程崩溃均应留下确定结果或“待核查”。相同任务和计划复用拒绝记录，用户改意愿后可重新发起。
4. 初始化完毕，在原 checkout 查询工作树和顶层目录，保留原有文件、未跟踪内容及用户配置。返回 H05 可关联的准备结果和原任务的实际下一步。回滚只涉及本次动作确知归属的内容。出现并发写入时留给用户决定。跨 AHP 的新增契约附兼容默认、正反样本与 schema。

## 验收

- 先用真实临时目录写失败用例，断言用户只在问题表单选“需要 Git”时目录仍无新元数据。通过策略后首次执行成功，再发相同答复没有第二次写。用户拒绝后可以完成普通文件编辑。
- 确认前目录被加入父仓库、另一活跃会话持有目标、等待自己的回合结束、从另一个 worktree 发答复、超时、切换分支会话、批准后断开分别有独立断言。观察文件、Git 查询、策略审计与 UI。同一任务能越过回合边界继续，原有配置和用户文件事前事后相同。
- 现有基线运行 `cargo test -p piarc-git --test checkout`、`cargo test -p piarc-core --lib tool_io::policy`。新增 L2 在明确的场景 ID 上用 `--exact`，更动契约同时运行 `npm run gen:protocol` 和 `cargo test -p piarc-protocol`。新卡片走真实桌面输入，先打开发包，在 macOS 与 Windows 11 分列结果。
- 交接给 H10 一份真实成功、真实拒绝和未知结果样例，使下一张可以换入下载操作。H09 就要为新增控件交付中英文目录、键盘/焦点操作、a11y 状态登记和本地交互实测。H12 接手完整交付旅程与历史呈现。实施时保留已跑的反例和对应结果。

## 执行提示词

在当前专项 checkout 只执行 H09。读 `docs/plan/plan.md`、`docs/plan/protocol.md` 和本卡，核对 ADR-0132 的状态及 H05/H06/H07 的产物。用临时真实仓库覆盖确认、拒绝、目标变化和重复投递，先红后绿，沿 Core 正常许可与执行入口完成 Git 初始化的纵向交付，报告平台、真实副作用和下一卡所需契约。

## 交付与复现（2026-12-03）

已接通临时真实 checkout 上的 Git 初始化。用户可以在会话中看到具体目录、可信 Git 程序和版本、初始分支、影响及核验方法。只有当前任务调用 `PrepareWorkspace` 时才检查准备条件。普通问答不触发 Git 初始化。实现基于 `ce004ce2`，依赖锁同日同步了发布分支修正 `4f744927`，共享权限恢复的兼容修正独立记录在 `febf41d2`。

### 用户旅程与归属

1. 具备 `workspacePreparation` 的双方协商 `workspace/prepare`。工具只接受 `action: gitInit` 和简短用途，Core 从会话取根目录，复用 H07，分别报告 Git 的可执行性、拓扑和已观察到的仓库范围。已有仓库、上级仓库、裸库、子模块、linked worktree 或不确定的元数据均不会得到新仓库的执行提议。没有 Git 时可继续独立工作。
2. Pi 收到待准备的工具结果后结束该工具批次可结束的回合。同批独立工具仍按原语义完成。会话输入区显示 Core 保存的计划。其他会话仍在工作时可以拒绝，执行按钮等目标空闲。主进程检查该窗口近期真实输入，重新向 Core 取同一计划，用原生对话框展示目录、Git 和固定动作。取消原生对话框会保留待定计划。
3. Core 以规范根下预期的 `.git` 取现有 Git common-dir 写锁，在锁内复核信任、权限、目录实体、可执行文件身份、版本、指纹、原会话与回合、连接及有效期。提议十分钟后失效。回退或切换会话分支会使旧计划失效。同一物理 checkout 的子 agent 可以提议，原父会话持有卡。Core 在真正发布前复查父、子两套策略。其他会话和兄弟 worktree 无法凭原标识消费计划。
4. 真实 Git 在 Core 私有暂存目录执行 `init --template= --initial-branch=main`。隔离配置关闭全局/系统 Git 配置、模板和网络，项目工作文件不被暂存或提交。Core 核对 Git 生成的 HEAD、config、objects、refs 及其固定子目录，复制经过核验的成员，再以操作系统的独占改名发布。已有的空目录、普通文件、外部仓库均不能被替换。暂存发生外部改动时保留相关内容待核查。完成后由 H07 的受限查询重读顶层目录、仓库元数据、未出生分支和工作树脏状态。
5. H05 收据关联实际派发、原调用与分支。成功、拒绝或未决结果通过 `session/remind` 的 `preparationResult` 送回原会话，让 Pi 继续任务。相同指纹和不同工具调用号复用待定或拒绝结果。重新考虑只请求一份新计划，新卡需要自己的人工决定。实际 Git 发布与会话开始、同仓库的面板写入使用同步门，重复点击读回同一收据。冷启动可保留终态或对账事实，旧连接不能恢复执行权。恢复时即使外部已经建仓，实际拓扑也只证明现状，不能追认为 PiArc 的成功操作。

### H10 的入口

- 从 [准备契约](../../../crates/piarc-protocol/src/preparation.rs)、[Core 派发与唤醒](../../../crates/piarc-core/src/tool_io/preparation.rs) 和 [持久记录](../../../crates/piarc-store/src/preparation.rs) 扩充受支持操作。保留原动作的具体输入、规范指纹、有效期、用户决定、派发占用和终态核验，另接 H08 固定下载及 H10 自己的校验器。Git 的 `succeeded` 只证明该目录的新仓库及工作树结果。
- 成功样例中，真实用户文件仍为未跟踪文件，`status=succeeded`、`dirty=true`、顶层目录等于原 checkout，且有 H05 `attemptId`。拒绝样例为 `status=declined`、无执行尝试、无 `.git`，原会话仍成功写成独立文件。已登记派发后杀原 Host 的样例为 `status=unknown`、有尝试；重交同一决定只返回该尝试。三份脱敏的真实结果为专项证据目录中的 `receipt-success.json`、`receipt-decline.json` 和 `receipt-unknown.json`。设置 `PIARC_H09_EVIDENCE` 为已存在的临时目录后，运行下列会话测试即可重新生成。
- macOS/Linux 使用锁内已有的 rustix 1.1.6，以已绑定目录句柄传给 `renameat_with(NOREPLACE)`。Rust 1.99.1 与 cap-std 4.0.3 的普通改名允许替换目标。Windows 继续使用无删除共享的路径句柄锁定祖先目录，新增 Windows 专用的 renamore 0.3.2（MIT 或 Apache-2.0），使用其安全的 `rename_exclusive` 调用 `MoveFileExW`、flags 为 0。文件系统不能完成独占改名会返回失败。跨卷发布先在目标卷的唯一暂存位置复制固定成员。

### 验证入口

| 检查 | 可复现结果 |
|---|---|
| `cargo test -p piarc-testkit --test sessions git::preparation:: -- --nocapture` | macOS ARM64 12 项，含真实并发点击、占用者、独立 worktree、分支回退、期限、权限/信任变化、外部仓库和目录替换、冷启动对账、派发时杀 Host、外部暂存成员、拒绝后独立编辑及主动改愿 |
| `cargo test -p piarc-testkit --test scenarios -- harness-scoped-preparation --exact` 和 `harness-scoped-preparation-child --exact` | 各 1 项，严格本地 mock 经真实 Core 与 Host。问答与待定阶段均无 `.git`。桌面等价决定后查到真实 HEAD，原文件原样保留。另一项由共享 checkout 的真实子 agent 发起 |
| `cargo test -p piarc-testkit --test agent_host -- tools::`、`cargo test -p piarc-git --test checkout` | 5 项 Host 工具/兼容性测试（包括带 H07 但不带 H09 的握手）和 2 项 Git checkout 测试 |
| `npm run gen:protocol`、`cargo test -p piarc-protocol`、`node scripts/ci/check-contract-samples.mjs`、`node scripts/ci/check-protocol-drift.mjs` | 成对的 AHP 合法/反例与生成物已校验，245 项契约有样本。老端协商时保持原工具集；旧 transcript 没有准备条目时可照常读取 |
| `cargo test --locked -p piarc-fs -p piarc-store -p piarc-protocol` | 194/194。空库与已迁移库的结构及完整台账一致，重复打开版本 24 不再变动；包含版本 25 的数据库仍被旧构建拒绝。首次运行的两个旧模式快照曾按版本 23 失败，已更新到包含 workspace_preparations 的完整期望 |
| 同一开发包的 Electron `dev`、`packaged`，运行 `h09-preparation.e2e.ts` 和 T43 的 scoped Git preparation | macOS ARM64 8/8。每种形态均完成实际批准、拒绝、原回合仍在问答时拒绝、`approval:preparation` 的 axe 检查。原生取消保持无写入，批准后独立查询工作树，三条会话旅程均继续原任务。工件为 `supervisor-final-electron.log` |
| 组件和 ego-browser 交互 | 首先在真实组件复现审批成功后迟到的旧查询将卡还原为 pending。修复后同一顺序保持 succeeded，取消会重新读取。实测中文键盘 Tab/Enter、英文 420 px 暗色忙态、连续点击、拒绝后重新考虑；1000 px 宽的中文待确认卡由 413 px 调至 273 px，420 px 英文长路径忙态无横向溢出、可拒绝且禁用批准 |
| `cargo test -p piarc-testkit --test scenarios -- --results <报告>`、`node scripts/ci/check-capabilities.mjs --results <报告> --doc check` | 完整 L2 277 通过、4 个 Windows 专项按平台跳过，无失败；217/217 项能力已映射。初次全量唯一差异是旧子 agent 精确工具清单缺少新增声明，补齐同一规范工具后重跑通过 |
| `cargo test -p piarc-core --lib tool_io::policy` | 独立复核在 `febf41d2` 后 125/125，通过既有全部断言；自动裁决 P95 1.65025 ms，预算 2 ms |
| 当前回合内提议抵达 | 生产 SessionTranscript 和卡片在首次进入时读取 1 次，普通工具完成仍为 1 次，准备工具完成后为 2 次。此时仍在执行独立工作，卡片可拒绝、不能批准；实际点击仅发送 decline。工件为 `ego-busy-arrival.json` 与 `ego-busy-in-flight.png` |
| 原创性、平台与审计 | 3,533 份本地参考文本，连续十词匹配为 0。macOS ARM64 原生 Git、Electron 和临时文件系统已实测。Windows x64 有交叉检查，Windows 11 x64/ARM64 与 Intel macOS 原生试验待 H15。Windows x64 交叉 Clippy 与 macOS 的 Core、FS、Store、Protocol 全目标 Clippy 均通过。额外的 testkit 整个 sessions 测试目标 Clippy 仍报告 H04 已登记的两份旧超长用例（environments.rs、input.rs）。依赖审计三段通过，npm 现有低/中级提示另行保留，369 个分发包的许可证通过 |

原始红绿日志、截图、严格 mock 和收据在 `tmp/evidence/harness/H09/`。最早的真实反例分别为无法提出准备、旧快照覆盖刚刚收到的成功决定、同一批重复提议得到不同 ID，以及外部新增的普通文本文件被移入目标仓库。修复后分别核验提议无权限、终态保持、拒绝不可由模型刷新及发布内容归属。
