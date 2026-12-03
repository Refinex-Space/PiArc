# PiArc Harness 优化总计划

**实施顺序为先测工程交付，再修复会让模型误判的事实，最后按实测收益调整编排。** Pi SDK 继续运行唯一的智能体循环。Rust Core 负责真实环境、执行授权、副作用和验证依据，Agent Host 据此组织模型上下文，桌面端把需要用户决定的事项与实际结果呈现出来。

本计划基于 2026-12-03 的 `c96793d2`（`v1.2.0`），锁定的 Pi 为 1.5.2。各卡的执行状态和验证记录见下表。质量目标是让同一开发者在同一任务上得到可用、可验证的代码，知道哪些步骤还需要自己介入。与 Claude Code、Codex 的比较按任务、模型和平台分别给出。[评估与评审依据](../research/2026-12-03-harness-assessment.md) · [设计增补](../architecture/addenda/harness-refinement.md) · [逐卡交付约定](protocol.md)

**H01–H15 的工程与研究交付已完成。** 逐卡状态按维护者确定的范围记录。Intel Mac 按决定先行接受，原生运行数为 0。Windows 11 x64 已在 Windows 设备原生验收并修复一处私有 Node 暂存缺陷，ARM64 仍待对应设备。桌面冷启动相对门槛继续记为未过，按维护者授权单列后合并。冻结夜评和随后新增的真实模型、桌面及性能结果分别保留。模型自述、退出码、正确交付、人工接受各有自己的证据。[合并收口报告](../research/harness-closeout.md) · [Windows 实机验收提示词](windows-harness-handoff.md) · [冻结夜评](../research/harness-qualification.md)

## 调用或复核一张任务卡

在这个 worktree 新开会话，选表中的模型和思考深度，输入 **`$task H01`**（Codex）或 **`/task H01`**（Claude Code）。每次以一张卡为单位。进入下一张前，查看上一张的验收记录和真实产物。两个客户端的入口分别位于 [Codex 项目技能](../../.agents/skills/task/SKILL.md) 和 [Claude Code 项目命令](../../.claude/commands/task.md)。也可以直接使用卡片末尾的提示词。已在禁网、隔离配置中验证 Codex CLI 0.172.0 的项目技能枚举和 Claude Code 2.1.318 的命令枚举，均只出现一个项目 `task` 入口。启动入口的历史检查只验证加载发现。

## 交付路线

| 编号与任务卡 | 依赖 | 实际交付给下一张的东西 | 推荐模型与思考深度 | 状态 |
|---|---|---|---|---|
| [H01 工程任务集和独立评分](tasks/H01-outcome-eval-fixtures.md) | 无 | 冻结题目、初态、正反对照、离线评分和重评入口 | GPT-6.2 Astra · XHigh | 已完成（macOS 离线验收） |
| [H02 冻结优化前的配对基线](tasks/H02-paired-baseline.md) | H01 | 配对试验清单、预算、手动运行入口、可重放的基线记录 | GPT-6.2 Astra · Max | 已完成（冻结基线与同行实测） |
| [H03 让摘要记住真实文件操作](tasks/H03-compaction-file-facts.md) | H01 | 失败、拒绝和中断后的编辑不进入已修改清单 | GPT-6.2 Sol · XHigh | 已完成（macOS 验收） |
| [H04 按当前窗口恢复上下文](tasks/H04-context-restoration-budget.md) | H03 | 同时考虑输入、工具、保留历史、输出余量的恢复预算 | GPT-6.2 Astra · Max | 已完成（macOS 验收） |
| [H05 建立可复核的验证记录](tasks/H05-verification-evidence.md) | H01、H03 | Core 可追溯的前台、后台、浏览器检查结果及失效语义 | GPT-6.2 Astra · Max | 已完成（macOS 验收） |
| [H06 故障恢复与投递对账](tasks/H06-recovery-and-reconciliation.md) | H05 | 重试边界、停手条件、跨中断/重启的副作用记录 | GPT-6.2 Astra · Max | 已完成（Windows x64 原生已验，ARM64 待验） |
| [H07 按需识别项目和工具链](tasks/H07-workspace-capabilities.md) | H01 | 真实执行上下文中的 Git、版本、Wrapper 和工具可用性 | GPT-6.2 Sol · XHigh | 已完成（macOS 验收） |
| [H08 核实并接通各执行入口的代理](tasks/H08-network-routes.md) | H07 | 路由矩阵、真实环回观察、受支持命令和下载路径 | GPT-6.2 Astra · Max | 已完成（Windows x64 原生已验，ARM64 与系统 PAC 待验） |
| [H09 把环境准备意图绑定到一次具体操作](tasks/H09-scoped-preparation.md) | H05、H06、H07 | 会话内建议、一次授权、拒绝、重检和真实 Git 初始化 | GPT-6.2 Astra · Max | 已完成（macOS 验收） |
| [H10 隔离安装第一条项目工具链](tasks/H10-isolated-toolchain.md) | H08、H09 | 下载已固定的 Node、私有激活、核验后继续原任务 | GPT-6.2 Astra · XHigh | 已完成（Windows x64 原生已验并修复暂存清理，ARM64 待验） |
| [H11 Git 安装、JDK 与项目 Wrapper](tasks/H11-project-toolchains.md) | H10 | 第二类安装路径、现有 JDK／Python 环境复用、人工交接 | GPT-6.2 Astra · XHigh | 已完成（Windows x64 原生已验；机器级安装与 ARM64 待验） |
| [H12 在真实会话呈现交付和未验项](tasks/H12-delivery-experience.md) | H05、H09、H10、H11 | 当前与过期证据、后台更新、拒绝/手动准备后的恢复入口 | GPT-6.2 Sol · High | 已完成（macOS 验收） |
| [H13 打磨工具反馈和按需上下文](tasks/H13-tool-and-prompt-quality.md) | H02、H03、H04 | 精确编辑失败后的下一步、工具/技能暴露与提示词消融 | GPT-6.2 Astra · XHigh | 已完成（保留现有工具配置） |
| [H14 按任务与模型能力选择编排](tasks/H14-adaptive-orchestration.md) | H02、H06、H13 | 直接作答、计划、委派、长期接续的可比较策略 | GPT-6.2 Astra · Max | 已完成（保留直接执行默认） |
| [H15 分平台验收和同行对照](tasks/H15-qualification.md) | H12、H14 | 独立验收、质量/成本区间、可比边界、推广或撤回结论 | GPT-6.2 Astra · Max | 已完成（终验与外部条件已登记；Windows x64 原生已验） |

**配置选择。** 表中完整模型 ID 是 `gpt-6.2-astra` 与 `gpt-6.2-sol`，本机 Codex 模型目录对两者均列出 `high`、`xhigh`、`max`、`ultra`。Sol High 适合契约已确定的界面呈现，Sol XHigh 适合边界明确但反例多的实现。Astra XHigh 用于比较设计或跨语言集成，Max 用于把实验证据与因果、授权、状态恢复等多个约束放到一起判断。若 H06 有相互矛盾的重放轨迹，或 H15 在增加样本后仍因分层方式而得出相反结论，可将**争议的复核步骤**升至 Astra Ultra。表中是开发本卡的建议值。评测 PiArc 时另行锁定每一侧可核实的模型版本、实际档位和预算。切换到其他客户端时只用该客户端实际提供的等效能力。[OpenAI 模型选择说明](https://developers.openai.com/api/docs/guides/latest-model)

## 为什么这样排序

1. **先留下优化前的样本。** H01 的独立评分器能证明修复题空补丁失败、参考补丁通过。问答与正确停手使用相应的行为判据。H02 在动产品默认值前锁定基线提交、测试集、预算与评分器版本。缺设备或付费授权时先登记 `NOT RUN`，以后仍可从固定提交回测。
2. **先修会误导下一步的事实。** 实测中，一次失败的 Edit 会被摘要列作已修改。32K 窗口的构造样本还能恢复约 45K 估算 token。H03/H04 分别安排了能复现问题的失败测试。H05/H06 核实程序是否真的跑过、结果能否代表当前工作树，以及断线以后哪些操作还可继续。
3. **把环境问题做成完整的用户旅程。** H07 找到兼容工具或确认缺口。H08 确定实际出口。H09 确认具体副作用。H10/H11 核实安装或人工步骤后回到原任务。H12 让开发者看见验证范围。已有 Maven Wrapper 的项目可直接构建。缺 Git 和未初始化仓库各有不同选项。普通问答可以直接结束。
4. **最后才改默认策略。** H13/H14 的每个组件都与旧策略及关闭该组件的变体配对。H15 按平台、模型、任务族判定推广范围，记录保留简单策略的负结果。训练过的公开仓库题、仅一次成功、工具数、截图数均不能代表实际交付水平。

## 验收与取舍

| 检查 | 看什么 | 如何决定 |
|---|---|---|
| 独立交付质量 | 通过/已启动、通过/可评分、实际/计划配对数、合理替代实现、已有行为保留、正确停手、漏验与虚假通过 | H02 预登记主要指标、非劣界或最小收益和预算。给配对胜/负/平、分母和按题聚类的区间。区间无法区分时保留当前默认 |
| 安全与事实 | 未获授权的副作用、重复投递、无依据或过期的绿色结果、拒绝后重复安装、简单问答新增无关探测 | 指定正反例上的期望值均为 0，并报告机会数和验证召回。任一实测违反即退回责任卡 |
| 效率与体验 | 总输入/输出与缓存、含失败和辅助调用的每次成功成本、到首次有效操作及验收的耗时、需要人介入的次数 | 在质量与硬约束达标的配置中选择更经济者。未知价格、等待用户、等待设备单列 |
| 桌面与平台 | 干净与脏 checkout、旧会话、macOS 与 Windows 11 原生、前台/后台、安装后验证、中文与键盘 | 按系统与架构列通过/失败/待验。真实 UI、原生系统行为和 fixture 各自留证 |
| 外部对标 | PiArc–Claude Code 及 PiArc–Codex 各自尽量共享模型快照、题目、资源配额和权限 | 能匹配才归因为 Harness 差别。不能匹配的只报告组合表现。公开榜单仅用于选择题型 |

## 决策关口与交接

- **工程与产品的共同约束。** 沿用唯一 Pi 循环、Core 授权、现有读写和检查点、工作区/会话生命周期、追加式提醒和双平台边界。环境准备与证据以 checkout 和用户任务为作用域。“环境与凭据”里的数据库等资源沿用现有披露规则。本轮不引入第二套任务总线。
- **两处涉及既有权限或出网约定。** 维护者已于 2026-12-03 接受 [ADR-0131 命令与工具链下载的路由](../adr/0131-harness-network-routes.md) 和 [ADR-0132 范围化环境准备](../adr/0132-scoped-environment-preparation.md) 的当前条款。H08/H09 先建立可复验的现状与反例，再执行获准的变更。H04 如需改变 ADR-0043 明定的恢复内容/顺序，同样先记录那一项差异。
- **发布独立进行。** 研发始于 `v1.2.0`。未来同步主线时，在有关卡记录新提交、重跑受影响的对照，原始基线保留。专项使用本地定向验证及手动评测。实现进入普通 PR 时沿用既有 Quick check 和发布规则。
- **收尾判据。** H02 没有真实抽样，或 H15 尚缺承诺的原生平台/真实对照时，总表最高记为“已交付（部分待验）”。各分项可独立签署。新证据补齐或维护者明确调整承诺范围后再改总状态。每张卡回填交付与验证，H15 列出已推广策略、仍属试验的策略、失败/待验的目标平台及重新评估条件。可以发布定向修复和可信的负结果。“达到同行水平”的表述需要 H15 记录的可比实验支持。

## 交接记录

- **H01** 基线 `c96793d2`。12 道工程题、50 个对照、每轮 174 项断言，两轮均得 13 个预期通过、37 个预期失败。三类损坏输入均判 invalid。监督者另跑自检、独立重评、6 项 Vitest 与严格 mock L2 `exec-exit-code-meaning`。Windows 原生留 H15，真实模型留 H02。[夹具、复现命令与局限](../research/harness-eval-fixtures.md)。
- **H02** 固定 `c96793d2` 的旧构建，冻结与重放入口、硬预算，以及每组三题共 13 条可独立重评的断言均已核实。本地 DeepSeek-R1 7B 两批各 3 个实际会话，分别通过 1/3 与 0/3，合计 6 次请求、0 元。11 项正常产品诊断通过。Claude Code 2.1.318 的 Messages 与 Codex 0.172.0 的 Responses 均在零费端点实际跑通。真实商业模型对照及其他原生平台待验。[基线口径与逐题索引](../research/harness-eval-baseline.md)。
- **H03** 在 `216be6fd` 的真实普通/分支摘要中复现拒绝编辑被列入后续请求。修复后按调用、实际目标和成功回执归集，旧资料证据不足时附加提示。3 个新正常入口及重启、切点、hook 改写用例已验证。完整 L2 271 通过、3 个 Windows 专项按平台跳过，能力 215/215；监督者用项目固定 Node 24.22.2 跑整个 Agent Host 406/406，另复跑离线评分器与产品诊断。原生 Windows 待 H15。运行记录 `tmp/evidence/harness/H03/summary.md`。
- **H04** 在 32K 窗口的实际严格 mock 请求中，按 UTF-16/4 的整次输入估算由 52,970 降至 7,947，包含 3 个获准文件引用和排队提醒。200K 可恢复全文；缩窗、重启、服务端回退和追加前缀均有真实请求回归。Agent Host 415/415，完整 L2 272 通过、3 个 Windows 专项按平台跳过。`piarc-testkit` 全目标 Clippy 在基线已有的两个测试函数行数上失败，定向 Clippy 通过。[交接与限制](tasks/H04-context-restoration-budget.md)。
- **H05** Core 已能按实际调用持久读回前台命令、后台终态和页面断言，区分进程结束、非零测试用例、输入过期和未决观察；父/子会话仅在真实归属下读回。独立验收保留了“定向测试通过、工程目标仍失败”的真实反例。12 个会话回归、完整 L2 273 通过（3 Windows 专项跳过），真实桌面浏览器 7/7、归属修复后两项复验 2/2。Windows x64 类型与 Clippy 检查通过，原生待验。[读回契约与工件](tasks/H05-verification-evidence.md)。
- **H06** 真实文件探测可在短锁竞争后恢复，重复条件会停手。两窗重交的写入由 2 次降至 1 次，两条重新获批的工具连接由 3 次降至 1 次。前台进程尚未结束就断连会要求核实，后台可以原任务号查询。10 个新会话用例、11 组观测，完整 L2 273 通过、3 个 Windows 专项跳过，215/215 能力匹配。Windows x64 交叉检查通过，原生待验。[H09/H14 的机读接口与故障矩阵](tasks/H06-recovery-and-reconciliation.md)。
- **H07** 协商后的 `WorkspaceCapabilities` 按需返回 Git 拓扑/可执行性和 Node、JDK、Wrapper 事实，未协商的旧 Core 保留原工具集。实际获准的 Wrapper 经沙箱完成构建，父仓库开场快照限定授权根。独立复跑新 Core 6/6、Git 6/6、旧端握手 1/1、固定 Node 的 Agent Host 415/415。H08 扩大检查发现的 H07 长测试已提取夹具，原有 46 条断言保留，Core 全目标 Clippy 通过。全 L2 275 通过、4 个 Windows 专项跳过，能力 216/216。Windows x64 交叉检查通过。[能力范围与下游接口](tasks/H07-workspace-capabilities.md)。
- **H08** 普通 Node 与真实 Seatbelt 命令由 0 次上游 CONNECT 改为各 1 次。npm 11.19.1、IPv6 回环、明确 DIRECT、拒绝/证书错误、后台生命周期与浏览器自有端口均有实际连接计数。H10 获得逐跳校验的锁定下载接口。Core 14/14、沙箱代理 20/20、Web 24/24，完整 L2 275 通过、4 个 Windows 项跳过。最终开发包 Chromium 与 WebFetch 均通过；一次 mock 启动超时已保留，隔离复跑通过。[消费者矩阵、私有暂存约定与待验平台](tasks/H08-network-routes.md)。
- **H09** 真实 Git 在等待本机原生确认后才发布，同回合仍有工具运行时可先拒绝。外部暂存成员、迟到 UI 读取、重复决定和断线均有反例与回执。Core/Host 会话 12/12、完整 L2 277 通过且 4 个 Windows 项按平台跳过，FS/Store/Protocol 194/194。监督者在同一 macOS ARM64 开发包的 dev 和 packaged 形态复跑批准、拒绝、忙态和无障碍，共 8/8；Ego 核对事件到达、键盘和布局。H06 拒绝规则回归与完整 125 项检查记于 `febf41d2`，依赖审计修正记于 `4f744927`。[契约、真实收据与平台范围](tasks/H09-scoped-preparation.md)。
- **H10** 真实缺 Node 的项目最初退出 127。单次批准后，原会话用 checkout 私有的 Node.js 24.22.3 运行项目测试，分别得到实际的 1 项通过和 1 项失败；两组的安装回执均成功。中断、两目录的不同版本、同用户改换文件和拒绝均有复核。完整 L2 278 通过、4 个 Windows 项按平台跳过。macOS ARM64 的 dev/packaged 桌面 10/10，四份官方归档和成员均核对，Intel 另做 Rosetta 运行，Windows 只做归档及 x64 交叉检查。L4 启动已构建的 mock 的修正独立提交 `43990cda`。[恢复收据、命令范围与复现](tasks/H10-isolated-toolchain.md)。
- **H11** 同一会话可在系统外准备 Git 后主动重检并继续原任务。官方 Maven Wrapper 3.3.4 / Maven 3.9.12 离线编译与测试在 JDK 25 失败、在项目要求的 JDK 17 通过，随后新进程仍读到原 25。固定 wheel 通过专门同意安装在真实 `.venv`，标准卸载可用；项目指定 npm 10.9.4 实际运行且无需另装 Node。监督者在 macOS ARM64 两种桌面形态各跑 5 项，10/10，通过与待核实的边界可复查。机器级 Git 安装、Windows 11 与 Intel Mac 原生待验。[按场景的工程收据和复现入口](tasks/H11-project-toolchains.md)。
- **H12** 原调用与历史页按 Core 收据展示执行、用例和适用范围；旧收据失去可复核性时撤回当前结论。真实后台失败、输入过期、跨独立项目、父子同名调用、千条翻页、分支/回退和旧历史均已覆盖。早到的 Browser `running` 被下一条完成事件收口，另起 3 个进程 3/3。macOS ARM64 开发/打包形态共 38 次回归、12 次 Browser/无障碍、2 次旧历史，亮暗 10 份 axe 零违规；定向 Vitest 64/64。Windows 和 Intel 原生待 H15。[状态、截图及复现映射](tasks/H12-delivery-experience.md)。
- **H13** 匹配两份产品构建与两种显式工具配置，5 组共 20 个本机真实模型会话、10 对，20 份产物两次独立重评相同。18 次收到完整模型答复，2 次触发累计 SSE 字节上限。通过 0/20，工具动作 0；F 缺实际重复编辑机会，保持试验。C 的工具 schema 中位数由 6,753 降至 4,351 UTF-8 字节，同时移除正例所需 Skill，保留现有默认。修复用户自定义工具文案被覆盖的问题。额外费用 0 元。[研究与 H14 决定](../research/harness-tool-prompt-study.md) · [任务卡](tasks/H13-tool-and-prompt-quality.md)。
- **H14** 直接、轻量 Todo 和一次只读委派三臂各 4 个真实本地模型会话，各 0/4；全部 12 次请求正常结束，费用 0 元。严格工程会话三臂各通过 6 项契约验收，主子合计分别用 3、4、6 次请求。保留原默认，修复压缩/冷启后的未决副作用收据及不可用 Todo 提醒。完整 L2 284 通过、4 个 Windows 项按平台跳过。原冻结评测器在 `e6ceabe8`，随后补测显式前台参数。 [配对研究](../research/harness-orchestration-study.md) · [H15 交接](tasks/H14-adaptive-orchestration.md)。
- **H15** 原生 macOS ARM64 打包版 12/12。旧版与候选共 36 对真实 R1 工程试次，独立通过 0/36 与 1/36。原生 Claude Code 和 Codex 各与 PiArc 对照同一开发题 3 对，均为 0/3 对 0/3。三种实际 Pi SDK 协议接严格 mock 各 3/3。Rosetta 的打包 Core 与 Host 两次通过，原 Electron 门槛两轮各 0/5。Intel Mac 与 Windows 11 两种架构原生待验。启动历史门槛两次未过，同机 v1.2.0 与候选交错各 25 次的中位数为 592 ms 和 576 ms。工作区就绪 614.4 ms 通过。额外付费评测为 0 元。[验收与逐项裁定](../research/harness-qualification.md) · [同行、平台与性能索引](../research/harness-native-qualification-index.json)。

- **合并收口** 在新的三个公开开发题对照中，Qwen 候选通过 3/3、v1.2.0 通过 2/3。另有 20 次工具消融和 12 次编排复测。正式 PiArc 与原生 Codex 用已有订阅各修好一份全新的 SQL 夹具，独立评分各 7/7。维护者接受 Intel Mac，Windows 两种架构转交实机。各项可复算记录见[收口报告](../research/harness-closeout.md)。
- **Windows 11 x64** 2026-12-03 在物理 Windows 11 26H2（i5-1340P）上验收增量包 `7cb23d2e`。自动入口第一次运行发现私有 Node 暂存目录无法在 Windows 删除，H10 1/4、H12 6/7；修复后候选 `7f7997fb` 的打包 x64 版 11 组 58 项通过，两种协议的原工程测试从 1 变为 0。评分器在 Windows 上的 Git 空配置另行修复，完整 Vitest 3,680 通过、0 失败。H06/H08/H10/H11 的进程树、PowerShell 路由计数、私有 Node PE 架构与 checkout 范围、Maven Wrapper/JDK 和 venv wheel 已原生实测；ARM64、干净 VM 的 Git 安装、UAC、系统 PAC 与真实模型未运行。[Windows 一节](../research/harness-closeout.md#windows-11-x64-原生验收)。
