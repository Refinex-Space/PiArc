# 持久目标实现对照

2026-12-04 阅读 OpenAI Codex 默认分支固定提交 `592e0c28f25ad311d957f64cfcbec4a6ee73d44f` 的 Goal runtime、accounting、tool、app-server 和后台测试。本地原参考 checkout 保留原位置；以提交对象读取目标实现。

- `continue_if_idle` 用目标状态许可保护读取到启动的窗口，检查 deferral，再通过 thread 的原子空闲准入提交工作。PiArc 对应会话 actor 的状态检查和 Host 接收时的队列检查。[Codex runtime](https://github.com/openai/codex/blob/592e0c28f25ad311d957f64cfcbec4a6ee73d44f/codex-rs/ext/goal/src/runtime.rs)
- 上游 `goal_token_delta_for_usage` 从输入扣除 cached input 再加输出，子孙用量按增量归集，并对连续空自动回合做有界处理。PiArc 根据 Pi 的互斥输入、输出、缓存读写字段记账，另行记录事前预留、事后回执与费用不确定性。不同产品的 Token 数不能直接作为同价费用比较。[Codex accounting](https://github.com/openai/codex/blob/592e0c28f25ad311d957f64cfcbec4a6ee73d44f/codex-rs/ext/goal/src/accounting.rs)
- Claude 公开说明评估器只看已经出现的材料。PiArc 从 Core receipt 建立独立请求，模型只获得有界观察，Core 校验条件、版本和引用。[Claude Goal 文档](https://code.claude.com/docs/en/goal)
- ChatGPT 文档说明目标行位于 Composer 上方；PiArc 采用已有环境托盘的几何、轻焦点和滚动条。Pasta UI 的公开 Connection State、Tool Timeline、Quota Banner 作为状态摘要与按需披露的对照。重试、结案和收费依据来自 PiArc 本地数据流。[Desktop 长任务指南](https://learn.chatgpt.com/docs/long-running-work) · [Connection State](https://pastaui.com/docs/component/connection-state) · [Tool Timeline](https://pastaui.com/docs/component/tool-timeline)

## 工程验收与受控对照

测试以实际 Core、Agent Host、SQLite 和本地严格模型服务商为执行链。执行器发送一次“已经通过”的回复时，独立评分只查当前分支上指定 Node 测试的 runner 回执：有已注册的用例，退出成功，无失败、跳过或取消，输入仍匹配。四种运行方式复用同一测试文件与模型脚本，排除最初用于选择测试场景的准备请求。

| 方式 | 独立评分 | 模型请求（含评估） | 脚本回报 Token | 人工补发继续 |
|---|---|---:|---:|---:|
| 普通单轮 | 没有运行证据 | 1 | 98 | 0 |
| 普通回合加一次手动继续 | 有效 | 3 | 364 | 1 |
| 持久目标、语义条件与独立审阅 | 有效 | 4 | 441 | 0 |
| 持久目标、确定性条件与独立审阅 | 有效 | 4 | 441 | 0 |

该夹具只回答“模型先声称完成后，谁触发下一次检查、谁承担额外请求、最终能否找到真实回执”。语义组与混合组都保留运行时安全边界，不能据此估算防空转对真实模型的单独收益。Token 来自固定 mock 回执，费用与商业模型平均成功率没有取样。[对照实验](../../crates/piarc-testkit/tests/sessions/goals.rs)

| 能力 | 对应证据 |
|---|---|
| 状态转换、同窗口命令重放、跨版本拒绝、回执迟到、未决用量与工具上限 | 单元测试含 11 种状态 × 10 种控制的 110 项组合，另行检查冒用 ticket、未知单价、预算及媒体网关拒绝。[Core 测试](../../crates/piarc-core/src/goals/tests.rs) |
| 真实继续、独立评估、父子归属 | 先回复、再执行真实 Node runner；独立评估使用不同消息与真实收据引用。子 agent 的 4 次主/子请求共 400 个脚本 Token 计入同一目标，父目标以当前授权回读子任务观察。[会话集成](../../crates/piarc-testkit/tests/sessions/goals.rs) |
| 新建会话与重启 | 只有目标草稿且没有发送任何模型请求时，也可关闭 Core、重启并恢复原 ID、契约和真实用户输入。[冷恢复测试](../../crates/piarc-testkit/tests/sessions/goals.rs) |
| 对话创建与查询 | 两种线格式均检查声明、工具执行回执、持久草稿与确认状态。[Anthropic 场景](../../tests/scenarios/goal-conversation-draft.yaml) · [OpenAI 兼容场景](../../tests/scenarios/goal-openai-draft.yaml) |
| Electron、连接与额度 | 真实输入路径验证严格预算发送前拒绝、修订后再运行、流式执行时暂停、上游额度耗尽与会话重载。复跑既有错误、重试和不确定投递测试。[Goal L4](../../apps/desktop/e2e/goals.e2e.ts) · [既有错误旅程](../../apps/desktop/e2e/t19-errors.e2e.ts) |
| UI 和无障碍 | 新目标控件与服务商额度卡进入现有明暗主题的 axe 旅程；另用 ego-browser 在本地隔离组件夹具操作展开、暂停、恢复、编辑和服务商设置。[a11y 旅程](../../apps/desktop/e2e/t43-a11y.e2e.ts) |
| 长会话 | 在超过 10,000 条消息的分支中仍保留指定旧回执和较新的冲突执行，返回有限的证据候选。[选择测试](../../agent-host/src/runtime/goal-history.test.ts) |

### 验证范围

当前确定性测试覆盖普通命令和真实 Node runner 的区别，语义评估只判断已有受控观察；任意测试框架、外部平台或人工体验不会仅凭模型回复变成通过。Windows 编译检查应与真实 Windows 11 的设备唤醒、输入法、读屏和图形行为分别报告。付费订阅、自定义云 API 的真实计费和实际模型质量需在有测试账号和单独预算时测量。

### 2026-12-04 实测

在另一个修复夹具中，模型先声称通过，真实套件随后报告一项失败，模型又回复已经完成。Goal 继续第三轮，修复返回 503 的实现，重跑未改动的测试。Core 仅将这次成功回执绑定到完成状态。真实数据库中保留失败与通过两条记录，模型共收到 7 次请求，其中 1 次用于选定夹具，6 次计入目标。[修复与新证据测试](../../crates/piarc-testkit/tests/sessions/goals.rs)

打包版与开发版各通过 12 项 Goal、错误和恢复操作，合计 24 项。另有两种形态各 1 项真实流式重试测试，以及 1 项包含明暗配色的键盘与 axe 旅程。工程验证使用由测试服务提供并经授权安装的项目 Node。若只能得到命令退出码，系统会继续等待符合条件的用例报告。[桌面验收](../../apps/desktop/e2e/goals.e2e.ts) · [工作区工具链](../../apps/desktop/e2e/toolchain.ts)

下表来自同一台 Apple M1 Max 的开发打包版前台测试。对照 checkout 是实施前的 `dae2bda5852ab55c5953cb054ce8a05c612408d4`。两侧都是 10,000 条消息的真实会话，主线程流式帧工作 P99 的验收阈值保持 12 ms。

| 测量项 | 实施前干净提交 | 当前最终构建 | 门槛 |
|---|---:|---:|---:|
| 流式帧工作 P99 | 17.372 ms | 17.097 ms | ≤ 12 ms |
| 长任务数 | 0 | 0 | 0 |
| 滚动帧率 | 59.90 FPS | 60.00 FPS | 四舍五入 ≥ 60 |
| 冷切换最慢一次 | 182.7 ms | 69.6 ms | ≤ 170 ms |
| 缓存切换最慢一次 | 32.8 ms | 31.9 ms | ≤ 100 ms |

T19 两侧均因 P99 超标退出。其余指标取自该次原始测量。实施期间另两次分别录得 17.287 ms 和 17.257 ms；小幅差异不能作为加速结论。另测当前分支已投影的 10,066 行，在保留旧引用及后续尝试时返回 34 行，25 次的中位数 0.153 ms、P95 0.203 ms。后者仅测选择过程，不含历史投影、磁盘或模型调用。[整机测量](../../apps/desktop/e2e/t19.bench.ts) · [长分支测量](../../agent-host/src/runtime/goal-history.test.ts)


最终全库 `npm run verify` 为 15/16。Vitest 3,839 项通过、1 项跳过；Rust workspace、独立权限延迟、Clippy、类型检查、ESLint、协议与契约、依赖、设计令牌、本地化和威胁映射均通过。296 个 L2 场景中 292 个通过，4 个因平台跳过，224 项启用能力均有覆盖。只剩仓库全局 Prettier 检查的 66 个既有文件，逐一与上述基线 Git 对象比对内容相同；本次涉及的 92 个源码和夹具通过 Prettier。普通模式的 7 项桌面回归也通过，覆盖提示预测、计划修订与任务进度、定时任务、组合输入、回退、fork 和分屏。[测试入口](../engineering/testing.md)
