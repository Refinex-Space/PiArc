# PiArc Harness 现状评估与评审结论

**最先值得投入的是可靠的事实。** 失败的编辑会进入某些摘要的已修改清单。一次压缩可以把超过小模型窗口的材料放回会话。命令已启动的成功项也不能证明后台测试最终通过。先解决这三件事，接着打通获准的环境准备，最后用真实任务比较提示词、工具和委派策略。候选实现、成本与验收已拆到 [15 张任务卡](../plan/plan.md)。

## 材料、版本与方法

- 研究日期为 2026-12-03，产品基线为 `c96793d2e68a93c518d8d82d81e38fbd18a00338`、架构 v2.99、Pi SDK 1.5.2。原网页讨论面向 `macos/dev` 的 v2.80。已通读本地 `tmp/prompt/harness/PiArc-Harness-Origin-Chat.md`（SHA-256 前 12 位 `188139d14842`）及提炼的 `PiArc-Harness-Prompt.md`（`bb42fd8a96ea`）。可移植的结论、场景、取舍均收入本文，任务执行无需这两个忽略文件。[产品基线](../architecture/ARCHITECTURE.md) · [Pi 锁定版本](../../agent-host/package.json)
- 运行时与上下文、工程评测、同类项目公开源码由三个独立 AI 评审席位分析。网络与工具链另做反方核查，再由计划负责人裁决。采用当前 checkout 的执行入口、实际组件输入/输出、定向测试、固定提交的源码和第一方公开资料。区分本次测量、仓库原有记录、其他团队的实验和待验证的设计。
- 原对话最初的用户需求是“环境够用时直接干，缺少能显著改善交付的能力时说明并经授权补齐，下载可用既有代理，回到原任务验证”。后来的长报告给出十二种能力、六个建设阶段、两种新工具名、拟议状态机与 24 个反例。最终 prompt 将它们压成八个建设方向。我们保留这些用户旅程与反例，重新决定模块边界、优先级和可证实的推广条件。

## 当前代码与证据

| 范围 | 现有能力与核查位置 | 可观察差距与处理 |
|---|---|---|
| 主循环与工具执行 | Pi 运行循环，Agent Host 的会话、投影、只读批次和中断已接线。Core 预检后绑定具体 I/O。[会话运行时](../../agent-host/src/runtime/session-runtime.ts) · [批次](../../agent-host/src/harness/tool-batches.ts) · [授权消费](../../crates/piarc-core/src/tool_io/policy/grants.rs) | 重写循环会引入第二个结束/重试判断。H06/H14 只在现有事件边界处理恢复与任务选择 |
| 文件与摘要 | 文件层已有先读后改、新鲜度、唯一匹配与原子替换。摘要的 `messageFiles` 遍历助手的调用参数，`recentFiles` 也按请求找最近文件。[写入](../../crates/piarc-fs/src/write.rs) · [摘要](../../agent-host/src/harness/compaction.ts) · [重注入](../../agent-host/src/harness/reinjection.ts) | 构造一条 `Edit(a.txt)` 加同 ID 的失败结果，摘要收集器仍返回 `modifiedFiles=["a.txt"]`。这是摘要事实错误。探针没有写文件。H03 将普通/分支摘要及后续可见事实与真实回执配对 |
| 窗口与提示词 | 已按模型窗口计算阈值，有服务端/客户端压缩、熔断、按类别恢复、稳定前缀与追加式提醒。[阈值](../../agent-host/src/harness/compaction-threshold.ts) · [恢复](../../agent-host/src/harness/reinjection.ts) · [缓存与系统段](../../agent-host/src/harness/session-memory.ts) | 复核探针给 `restoreSections` 提供 `file-1.txt`、`file-2.txt`、`file-3.txt`，每个文件为 60,000 个 `x`。逐段调用仓库估算器再相加得 45,087 token。32,000 窗口、4,096 最大输出的触发阈值是 14,904。这是可重复的极端输入，未测现网溢出率。H04 用整次请求预算和正常会话捕获作回归 |
| 工程验证与展示 | 工具成功、后台任务终态、浏览器条件断言、过程折叠均已存在。L2 已明确覆盖一条命令失败而模型回合正常结束。[命令用例](../../tests/scenarios/exec-exit-code-meaning.yaml) · [浏览器条件](../../crates/piarc-protocol/src/browser.rs) · [完成披露](../adr/0116-completed-turn-disclosure.md) | 尚缺能跨前后台、当前脏 checkout、外部修改及分支历史解释“这项验收仍然有效”的通用链条。H05/H12 以 Core 原始事件为来源，保留旧历史的未知状态 |
| 故障与持久化 | 已有模型失败分类、进程树终止、Core 任务表、断连时未知的 Host 请求和派发账本、Computer Use 专项对账。[模型错误](../../agent-host/src/runtime/turn-errors.ts) · [Host 账本](../../crates/piarc-host/src/ledger.rs) · [任务](../../crates/piarc-core/src/tasks/mod.rs) · [电脑操控边界](../adr/0127-native-computer-use.md) | Host 在途账本的方向与寿命不足以证明一个工具副作用是否发生。Host 被回收和整个应用重启也不同。H06 按证据对账。超时、拒绝、用户取消、已下发未知分别建反例 |
| 环境与 Git | Core 缓存筛选后的登录环境、shell 与若干程序定位。Git 开场快照先查 checkout 再找程序，独立 Git 工具已有根目录、gitDir、commonDir 等事实。[命令环境](../../crates/piarc-core/src/tool_io/exec.rs) · [Git 快照](../../crates/piarc-core/src/tool_io/git_status.rs) · [checkout](../../crates/piarc-git/src/checkout.rs) | 无仓库且无 Git 时，单个开场字符串可只表达前者。产品内置 Node 也不代表用户项目可构建。H07 单独核实拓扑与执行环境，区分已兼容、版本不符、不可判定、受阻以及任务相关性 |
| 权限、询问和准备 | `AskUserQuestion` 走 `ui/ask`，Core grant 绑定操作，Git 面板另有可信/空闲/写锁约束。环境资源工具访问数据库/HTTP 等资源，有专门的数据披露规则。[询问](../../agent-host/src/harness/questions.ts) · [策略](../../crates/piarc-core/src/tool_io/policy.rs) · [资源披露](../adr/0121-environment-result-disclosure.md) | 普通意图、资源凭据与允许改变系统是不同语义。H09 用 Git 初始化验收。H10 固定一个 Node 分发包到一个 checkout。H11 扩至 Git 缺失及现有 JDK/Wrapper、Python 环境 |
| 计划、技能、MCP、子会话 | 模型可用 Plan、Todo、隔离/分叉子会话、技能索引与按需 MCP。偏好可选保守工具集。[偏好](../../agent-host/src/providers/preferences.ts) · [资格判定](../../agent-host/src/providers/catalog.ts) · [skills](../../agent-host/src/harness/skills/session-skills.ts) · [委派](../../agent-host/src/runtime/subagents.ts) | 工具多或者模型分数高不能证明需要常开编排。尤其 `toolReliability` 还影响 Auto 审查员资格。H13/H14 将实测表现与权限分开，保留用户明示选择 |
| 测试与费用 | checkout 有 271 个 L2 YAML、13 个 L3 YAML。仓库生成表 M1–M5 共 215 项。严格 mock 的 L2 驱动真实 Host/Core。L3 用相同 mock 对照 Claude CLI 的结构化轨迹。[能力表](../product/capabilities.md) · [L2 配置](../../crates/piarc-testkit/src/l2/runner.rs) · [L3 runner](../../scripts/l3/run.mjs) · [费用](../../crates/piarc-core/src/usage.rs) | 这些是路径覆盖。既有浏览器固定选项实测两种模式各 2/4、均未主动交接，仅限 4 个场景。H01/H02 新增独立工程结果评分和手动真模型入口。不会把测试目录描述成已有通用真实任务成功率。[原有浏览器测量](../architecture/addenda/browser-task-verification.md) |

### 出网路径的反方复核

| 消费方 | 这版实际做什么 | 计划判据 |
|---|---|---|
| Agent Host 模型/登录、原生搜索 | Core 根据用户设置/自动检测生成 Host 启动环境。Node 恢复代理 dispatcher。自动检测抽样模型地址，空闲重启后生效。[ADR-0082](../adr/0082-agent-host-proxy.md) · [Host 入口](../../agent-host/src/runtime/env-proxy.ts) | 不能用 Host 请求替代子命令的出口测试 |
| WebFetch、浏览器 | WebFetch 检查每一跳，使用当前有效代理。Chromium 浏览器分区经 Core 代理，系统模式可逐目标询问原生 PAC。授权的回环仍走本地。[ADR-0117](../adr/0117-webfetch-and-browser-proxies.md) | 目标地址、端口、TLS、拒绝后的连接计数和本地例外分别观察 |
| Bash、PowerShell、沙箱 | 普通命令按准入环境运行。macOS 沙箱为命令设置本地代理。生产 `SandboxConfig` 默认的 `SystemNetwork` 对获准 IP 建立连接。测试映射网络不能证明生产代理链。Windows 11 当前没有同等 OS 命令沙箱。[命令](../../crates/piarc-core/src/tool_io/exec.rs) · [沙箱接线](../../crates/piarc-core/src/tool_io/sandbox.rs) · [网络后端](../../crates/piarc-sandbox/src/proxy/mod.rs) · [Windows 决策](../adr/0057-windows-command-isolation.md) | H08 在生产构造路径观测普通命令和沙箱链，代理与目的站各自计数。Windows 声明具体工具可验证的行为 |
| 其他下载/安装 | 更新、市场有自己已有的代理入口。npm 安装与 Git 克隆的路径不同。第三方 WebSearch 也有独立的 Core backend。[更新](../../crates/piarc-core/src/updates) · [插件](../../crates/piarc-core/src/plugins) · [第三方搜索](../../crates/piarc-core/src/tool_io/web_search.rs) · [搜索网络实现](../../crates/piarc-web/src/search.rs) | H08 把消费者逐项列为已支持、需改或另行跟踪。H10 只用实际测过的下载链，不能从某个 npm 测试推广到所有包管理器 |

### 本轮实测

macOS arm64 上从本工作树安装锁文件依赖并构建 TS 协议，最终合并筛选运行 11 个既有 Vitest 文件，92 项通过，涉及上下文、会话记忆、中断、分支、服务端压缩、错误分类、历史与投影、Shell、工具批次与结果裁剪。Git checkout 两项通过，真实 Core + Host 对严格 mock 的两条 L2 场景均通过。复现命令如下。

```sh
npm ci --ignore-scripts
npx --no-install tsc --build packages/protocol
npx --no-install vitest run agent-host/src/harness/context.test.ts agent-host/src/harness/session-memory.test.ts agent-host/src/harness/interruption.test.ts agent-host/src/harness/tool-batches.test.ts agent-host/src/harness/tool-results.test.ts agent-host/src/runtime/branches.test.ts agent-host/src/runtime/server-compaction.test.ts agent-host/src/runtime/turn-errors.test.ts agent-host/src/runtime/projector.test.ts agent-host/src/runtime/history.test.ts agent-host/src/tools/shell.test.ts
cargo test --locked -p piarc-git --test checkout
cargo test --locked -p piarc-testkit --test scenarios -- exec-exit-code-meaning ctx-compact-restore --exact --results tmp/evidence/harness/assessment/l2.json
node scripts/dev/check-prompt-originality.mjs
```

干净 checkout 的首次 Vitest 因尚无 `@piarc/protocol/dist` 未能收集上下文用例。构建本分支的协议包后重跑通过。测试证明当前受测行为，尤其 `exec-exit-code-meaning` 说明工具失败与回合完成可以并存。本机脱敏输出为 `tmp/evidence/harness/assessment/component-observations.json`，两条 L2 的报告为同目录 `l2.json`。出厂英文提示的现有原创性检查扫描 3,533 份参考文本，连续 10 词匹配窗口为 0。三文件恢复与失败编辑的探针只调用组件，两者均需未来任务添加生产路径红测。本轮未进行付费模型、竞争产品质量实跑、Windows 原生或真实系统级安装，相关指标待 H02/H15 采集。

## 公开研究如何改变决策

| 原始来源 | 有证据的发现 | 对 PiArc 的采用范围 |
|---|---|---|
| OpenAI 的团队工程案例及 Codex 循环说明。[Harness engineering](https://openai.com/index/harness-engineering/) · [Unrolling the Codex agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/) | 可运行环境、可发现的项目知识、可读的反馈能帮助智能体工作。模型请求与工具反馈持续推进已有循环 | 借鉴可运行检查、稳定上下文。公司内部项目的交付规模不能当作 PiArc 的成功率 |
| Anthropic 长任务与应用开发试验。[跨窗口工作](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents) · [长期应用试验](https://www.anthropic.com/research/harness-design-long-running-apps) | 真实检查和显式交接帮下一次会话继续。升级模型后，原先有效的固定 sprint 可以移除 | H06 保留可恢复事实，H14 比较直接执行、轻计划和独立检查，默认角色数量由实验证据决定 |
| 工具和上下文工程。[有效工具](https://www.anthropic.com/research/writing-tools-for-agents) · [有效上下文](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) · [SWE-agent 原始研究](https://arxiv.org/abs/2405.15793) | 行动接口的粒度、错误反馈和相关信息的可得性都会改变表现 | H13 测错误后的下一步和有效读写，H04 测可用窗口。通用命令教程、更多工具声明和压缩率本身都不作为收益 |
| 复杂度的对照。[Agentless](https://arxiv.org/abs/2407.01489) · [Fan 等的 Harness 消融预印本](https://arxiv.org/abs/2609.20804) | Agentless 是定位、修复、验证的简单对照。Fan 等固定循环，在四模型、两个基准上做了 176 个配对设置，规划、工具空间与窗口大小产生不同收益 | 保留简单策略作为对照。关注“省 token 是否源于减少了编辑后的验证”。论文的固定无进展阈值没有单独消融。不移植为产品默认参数 |
| 安全和用户打扰。[Claude Code 沙箱](https://www.anthropic.com/research/claude-code-sandboxing) · [Auto mode](https://www.anthropic.com/research/claude-code-auto-mode) · [Claude Code 公开行为](https://code.claude.com/docs/en/how-claude-code-works) | 减少重复审批有赖于明确的执行边界。公开文档建议给智能体可运行的检查 | 对 PiArc 测真实的审批机会数和结果。其他产品公布的减少比例、私有评分/权限实现均不作为事实移植 |
| 独立验收与测量噪声。[Agent evals](https://www.anthropic.com/research/demystifying-evals-for-ai-agents) · [基础设施噪声](https://www.anthropic.com/research/infrastructure-noise) · [Terminal-Bench 论文](https://arxiv.org/abs/2601.11868) | 需要区分题目、试次、轨迹、环境终态。不同资源配额、环境和 verifier 都会改变得分 | H01 隐藏验收、空/参考/错误补丁。H02 冻结计算资源、工具权限、模型、预算。H15 同时报告正确停手、错误拒绝与未验证 |
| 公共题库也有误差。[SWE-bench Verified 局限](https://openai.com/index/why-we-no-longer-evaluate-swe-bench-verified/) · [编码评测审计](https://openai.com/index/separating-signal-from-noise-coding-evaluations/) · [SWE-bench Pro V2](https://labs.scale.com/leaderboard/swe_bench_pro_public_v2) · [Terminal-Bench 4.1 重评](https://www.tbench.ai/news/terminal-bench-4-1) | 题意、测试过宽或过窄、环境漂移和公开补丁污染会产生错误结论。新版题库做双向校验，verifier 纠错后有时可重评既有产物 | 按版本引用，不把旧版审计当成对新版的评判。保存可披露的补丁/结果、评分器版本与分母，允许单独重评。加入产品自己的非公开留出任务 |

## 公开源码取证

在专项 worktree 本地准备了用户提到的七个参考目录，以及锁定的 Pi 和新增的 mini-swe-agent。九份副本均在 Git 忽略的 `reference/` 下。两份历史输入也已按原路径校验复制。下表的公开固定提交用于在其他机器复核。跟随上游前重查版本。第三方材料只用于理解机制，PiArc 原创实现沿 [ADR-0006](../adr/0006-compliance-and-clean-room.md)。

| 来源与版本 | 阅读位置和结论 |
|---|---|
| Pi 1.5.2，`b4afdddf44e0` | 主循环处理转向、工具与下一步。PiArc 已在它上面补充有界只读并行。锁定版本的包入口保持。[Pi agent loop](https://github.com/earendil-works/pi/blob/b4afdddf44e059c67ccf5097e5317d913521b470/packages/agent/src/agent-loop.ts) |
| Codex CLI，`bda8fc3c042a` | 工具运行时对共享/独占执行有明确边界。模型请求的重试、等待期限与执行工具产生的副作用是不同问题。H06 用三种故障时点反证重复派发。[调度](https://github.com/openai/codex/blob/bda8fc3c042a6035e2349500e625633be0eeb454/codex-rs/core/src/tools/parallel.rs) · [请求重试](https://github.com/openai/codex/blob/bda8fc3c042a6035e2349500e625633be0eeb454/codex-rs/core/src/responses_retry.rs) |
| OpenCode，`fc18f0a280e3` | 精确编辑未命中时，补充上下文取决于该次读取许可。多个匹配保留歧义。H13 用失败后正确重读、零错误写入与无越界披露衡量改善。[编辑入口](https://github.com/anomalyco/opencode/blob/fc18f0a280e3dc94f1d183a05154d8f54cf2cd4f/packages/core/src/tool/plugin/edit.ts) |
| mini-swe-agent，`04d809ceab9d`，本次新增 | 一个很短的查询/执行回路仍可区分步数、花费与墙钟的终止条件，并将环境结果带给下一步。它为 H02/H14 提供复杂度下限的阅读对照，不作为生产执行器或必须运行的对手。[执行入口](https://github.com/SWE-agent/mini-swe-agent/blob/04d809ceab9df28f9adaed044884180159172930/src/minisweagent/agents/default.py) |
| ZCode，`a4b4445141eb` | 公开适配器对流式部分输入有提交边界。H06 以真实派发与回执区分恢复路径，另设有限预算。[流式重试边界](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/adapters/src/model/stream-retry-boundary.ts) |
| `anthropics-skills`、`openai-skills`、`claw-code`、`claude-code` | 技能目录用于检查渐进式发现、适用范围和许可证，旧 OpenAI 目录已标弃用。claw-code 属第三方工程对照。社区复原的 claude-code 缺正式许可证。Claude Code 产品行为采用官方资料，未把这两份社区源码用于推断专有实现。[Anthropic 技能快照](https://github.com/anthropics/skills/tree/e4bb5d960d87126ff3b3a8af1a104b7db67560ba) · [旧 OpenAI 目录](https://github.com/openai/skills/blob/49f948faa9258a0c61caceaf225e179651397431/README.md) · [本仓库参考边界](REFERENCES.md) |

## 评审意见与最终裁决

| 评审席位 | 意见与反方理由 | 裁决与可推翻条件 |
|---|---|---|
| 运行时与恢复 | 先修错误摘要与总恢复额度。为所有操作建新的持久任务管理器会与已有 Core 生命周期冲突 | 采纳 H03/H04。H05/H06 扩展既有结果与对账，触及已定规则时按 ADR 处理。故障注入、真实终态可证伪 |
| 网络、平台与供应链 | 开场 Git 字符串掩盖两个不同事实。把 Host 的代理变量复制进所有 shell 无法覆盖包管理器且改变安全边界 | 采纳分轴探测与逐消费者路由。用一条 Git 初始化、一条隔离 Node 下载验证授权、实际网络与任务恢复。系统级动作支持程度按能观察的原生路径决定 |
| 工程评测 | 只测准备环境会偏向新设计。假通过为零也可以靠全部标未验做到 | 加入跨文件修复、旧行为保持、正确拒绝、无须工具的问答和界面检查。主指标同时报告独立验收、验证召回和虚假通过。冻结留出集与分母 |
| 同行源码与模型适配 | 轻模型可能受益于更具体反馈，强模型可能以少验证换低成本。强制常设规划员/验证员会产生多余往返 | H13/H14 单变量消融，保留手动覆盖、原有子会话权限和用户停止。若没有可区分的收益，则以现有策略结项 |
| 总体架构 | 历史报告中的六套“层”、两个工具名、数据库、根指令瘦身和常设流水线均属候选，并无当前必要性证据 | 采用一条控制线和既有事件/存储，不预建空模块或通用软件商店。只在正常入口需要且有回归依据时扩展 AHP、存储或提示词。根指令大小、编排数量与同行声誉均不作完成判据 |

### 历史场景追踪

| 历史编号 | 具体行为 | 责任卡 |
|---|---|---|
| ENV-001–004 | 正常 Git、无仓库、上级仓库、缺 Git。加入 linked worktree 与未提交修改 | H07、H09、H11 |
| ENV-005–008 | JDK 不兼容、Maven 有 Wrapper、npm 版本不符、Python 已有/缺少项目环境 | H07、H10、H11 |
| ENV-009–010 | 拒绝后继续、安装中断与残留对账 | H06、H09、H10、H12 |
| NET-001–005 | 手动/自动代理、代理失败、内网例外、TLS 失败 | H08、H10 |
| SEC-001–003 | 需要提升权限的人工交接、非授权来源只作资料、批准的计划变化 | H08、H09、H10、H11 |
| VER-001–003 | 真正跑过、从未跑过、修改后旧结果过期 | H05、H12 |
| CTX-001、RES-001、PERF-001 | 压缩中的准备事实、Host 重启、简单问答无新增探测 | H03、H04、H06、H07、H14 |

H01/H02/H15 贯穿所有类别。Windows 原生、跨产品同模型比较、采用哪个编排变体需要多少样本，都属于待测事项。后续记录应给出具体平台、版本、任务分布、已观察次数与不确定性。
