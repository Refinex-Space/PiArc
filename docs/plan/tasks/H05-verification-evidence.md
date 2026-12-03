# H05 建立可复核的验证记录

**依赖**　[H01 独立评分](H01-outcome-eval-fixtures.md)、[H03 文件操作事实](H03-compaction-file-facts.md)。先读[总计划](../plan.md)和[逐卡交付约定](../protocol.md)。

**推荐配置**　`gpt-6.2-astra`，推理深度 `max`。收据跨 Rust Core、AHP、后台任务和桌面浏览器，来源、完成时间和被测代码版本必须能对上。

## 目标与现状

用户问“这次改动测过什么”，产品能指出某项检查运行在哪份代码上、观测到什么、结果是否仍适用。工程任务的独立评分器使用专属夹具另行检验用户目标。产品侧通过一次定向测试，只能为该测试覆盖的行为提供证据。

当前 `turn/completed` 通知记录模型回合的状态与用量，`CompletedWork` 描述随步说明与最终作答在界面上的分组。前台命令结果有退出码、信号、耗时和语义结果。转后台时，Host 也会返回成功与任务 ID，真正的终态稍后到达。浏览器已有针对唯一可见目标的 `BrowserCheck`，脚本结束、打印文本、人工待办、页面断言分别有自己的含义。[回合展示约定](../../adr/0116-completed-turn-disclosure.md) · [命令结果](../../../crates/piarc-protocol/src/exec.rs) · [后台启动投影](../../../agent-host/src/tools/shell.ts) · [浏览器断言约定](../../adr/0128-browser-task-verification.md)

## 实施与交付

1. **先做反例。** 在 H01 自有的临时项目加入失败测试。模型先说“已通过”而未运行，随后运行只打印成功文字的无关命令，再把真正的检查转入后台，并让它最终失败。通过现有 prompt → 工具 → Core 执行入口观察，期待只有实际检查获得对应结果，后台初始答复只能表示已启动。另以真实本地页面构造一个脚本正常结束、两个 `BrowserCheck` 中一个失败的样本。旧实现缺少交付依据时，先保存能因该缺口失败的断言。[前台执行器](../../../crates/piarc-core/src/tool_io/exec.rs) · [后台终态](../../../crates/piarc-core/src/tasks/mod.rs) · [真实页面断言](../../../apps/desktop/src/main/browser/host-bindings.ts)
2. **从观测源形成记录。** 在已有执行/任务/浏览器路径生成并关联真实结果，优先使用 session、turn、调用或后台 task 的既有标识。记录检查范围与目标来源、尝试 ID、实际工作目录相对 checkout 的身份、被测输入和与检查有关的工具版本/配置指纹、起止时间、退出码/信号或逐项断言、结果来源、脱敏产物摘要。重复通知、后台回调与重启读回只产生一份对应尝试。主动重新执行另起一次尝试。使用现有存储、协议和保留策略，说明因此新增的必要字段及最小留存周期。Agent Host 的自由文本、第三方工具同名 JSON、模型写入的 Markdown 均不能生成 Core 的执行凭据。
3. **实现可判读的状态。** 查询能区分未运行、运行中、通过、失败、中断/未知、已过期和不适用，并标注实际能证明的范围。命令退出码 0 支持“命令成功”。报告来自明确选中的测试执行器且有用例计数与结果，才能支持“这些用例通过”。输出含 `PASS`、命中零用例或工具请求成功，均不构成通过测试的证据。页面检查保留 selector、预期、实际结果、受限 origin/视口与采样时间。页面有多个断言就逐项报告。人工步骤待接手时继续等待。一项成功也不覆盖其他失败项。[后台状态](../../../crates/piarc-protocol/src/tasks.rs) · [浏览器结果契约](../../../crates/piarc-protocol/src/browser.rs) · [Core 接收浏览器答复](../../../crates/piarc-core/src/tool_io/browser.rs)
4. **让证据随被测对象失效。** 测试开始及结束核对足以界定范围的输入，覆盖已跟踪未提交改动、被检查的新文件、相关清单/配置与平台。只用 HEAD 无法分辨两个同提交的脏 worktree。范围不完整时使用能说明局限的保守标记，避免每回合扫描整仓。文件变化、外部编辑、回退/分叉、切换工具链、页面导航或无法确认目标身份时，保留历史观察并重新判断当下是否适用。执行途中目标已改变时，展示运行事实并标明适用版本待核实。旧 JSONL/数据库缺字段的记录可读，不能凭最终答复补出测试通过。
5. **接到第一位真实消费者。** 验证一次真实工具回合后，同会话按现有受控接口可以读到检查结果和短引用，重开后能读到同一尝试，H12 可据此呈现。通过 `piarc.reminder` 向模型交付必要变化时沿用追加语义。ADR-0116 的 `turn/completed` 和 `CompletedWork` 保留展示语义。保护原始日志、敏感参数、认证信息、页面全文、个人路径，诊断包与模型上下文分别遵从既有披露规则。协议变更需同步 Rust 类型、生成 TS/schema、契约正反例和历史兼容读法。

## 验证与通过条件

```text
cargo test -p piarc-core --test exec_commands --test background_tasks
cargo test -p piarc-testkit --test sessions tasks::
npx --no-install vitest run agent-host/src/tools/shell.test.ts agent-host/src/runtime/projector.test.ts agent-host/src/runtime/history.test.ts
npm run build:agent-host
cargo test -p piarc-testkit --test scenarios -- exec-exit-code-meaning --exact
cargo test -p piarc-testkit --test scenarios -- bg-completion-reminder --exact
node scripts/harness-eval/run.mjs --self-test
```

- 在专项集独立核对无动作却宣称成功、无关零退出、选中零个测试、后台最终失败、中途取消、通过后改码、同 HEAD 两个脏 checkout、非 Git 项目、旧历史、分支回退、不同工具链与混合页面断言。对应的错误“已验证”计数为 0。正例至少包含一次非空测试套件、一次真正完成的后台验证及一次可重开的真实浏览器断言。
- 保留 H01 独立 grader 对同一工程夹具的判断。给一个产品侧定向检查通过但隐藏验收失败的实例，报告两种结果及各自的覆盖条件。
- 涉及 AHP 时执行 `npm run gen:protocol`、`node scripts/ci/check-contract-samples.mjs`、`node scripts/ci/check-protocol-drift.mjs` 与对应 Rust/TS 契约验证，只有收据所需字段进入普通历史。在本地隔离 Electron 开发构建上运行 `npx --no-install playwright test -c apps/desktop/playwright.config.ts browser-verification --project dev`。若改了用户可见界面，再用 ego-browser 实际操作。分别记录 macOS 和 Windows 11 原生结果、证据保留与切换 worktree 的表现。

## 交接

给 H06、H09、H12 留下实际读写入口、一组脱敏的前台/后台/页面例子、旧记录与目标变化后的查询结果，以及该证据能够支持的最强表述。平台未验和缺少执行器报告分别注明。原始证据存于 `tmp/evidence/harness/H05/`。

## 执行提示词

请在 PiArc 专项 worktree 只执行 `docs/plan/tasks/H05-verification-evidence.md`。先通读整卡、`docs/plan/plan.md`、`docs/plan/protocol.md`、H01/H03 交接及相关目录约定。从真实回合中无验证、后台先启动后失败及混合浏览器断言写红测。沿 Core 真实观测与同一会话的读回链生成可追溯证据，处理脏工作树失效、分支和旧历史。验证产品证据可以与独立评分结论不同。运行定向命令，交接可重放的样例、实测平台与尚未验证的范围。

## 实施交接 · 2026-12-03

在 `dd965bfc` 的 macOS ARM64 工作树上，H01 临时工程的真实回合和 Electron 的混合页面断言都在现有 `transcriptWindow` 读回时复现缺失收据。新增的 Core SQLite 迁移 22 持久化每次获准派发的尝试。前台进程来自 `tool_io/exec`，后台通过同一进程的结束回调和 `TaskManager` 的停止原因收口，浏览器只接受已登记运行的桌面主进程答复。一次新执行获得新的 `attemptId`，转后台和任务终态沿用原 ID。进程的语义退出、测试用例的结果和检查适用范围各有字段。

### 给 H06、H09、H12 的接口

- 正常客户端通过 `transcriptWindow(id, start, limit)` 读取当前分支和当前页，子会话通过 `subagentTranscript(parent, child, start, limit)` 读取。Core 在向 Host 请求普通历史之前校验实际祖先。活跃关系取已登记的父子 Link，已结束的会话取既有索引中的父链。无归属资料、循环或传入另一父会话都返回 `permissionDenied`。返回的 `TranscriptWindow.verification` 由 Core 重新构造。历史里的 `verificationId` 先经所有者、工具、调用和实际输入核对。主会话还核对 Core 观测的回合。子会话保留真实父回合，Core 未观测到子回合时省略 `turnId`。复用的子调用号存在歧义时无法关联。回退只返回该分支的引用，新 fork 的 ID 不继承旧会话的执行事实。没有收据的历史保持可读。已拒绝调用可从现有工具项读取拒绝状态，普通文字没有执行记录。
- `kind: command` 的 `status`、`exitCode`、`signal` 证明这次进程怎样结束。后台的首次回复有 `taskId` 和 `running`，后续读取原尝试得到终态。Core 冷启动把仍在运行的观察标为 `interrupted`，不知道实际退出时间或退出码时留空。数据库对终态实施条件更新。删除根会话时同时删除它与子会话的观察，晚回调无法重新插入。收据按所属会话留存，索引重建与关闭窗口保留历史。
- 对应某次文件内真实注册的用例时，`tests` 给出 `runner`、实际 Node 版本及通过、失败、跳过、取消数，`testStatus` 汇总为 `passed`、`failed`、`noCases`、`interrupted` 或 `unknown`。支持显式选择 TAP 或 spec 的单文件命令，例如 `node --test --test-reporter=tap selected.test.cjs`。正常模型下一请求会收到用例数和尝试引用。确认项目实际解析出的 Node 与应用选定运行时是同一可执行文件或逐字节相同的发行物后，Core 才在同一受控进程附加第二个 reporter。它接收父运行器的逐文件 summary，忽略空文件的合成用例。脚本包装器、自定义 reporter、复合 shell 表达式和缺少此事件的版本只保留能证明的事实。不同 Node 版本的默认 reporter 由用户的命令自行决定。
- `applicability: inputsMatch` 只涵盖 `inputPaths` 列出的文件和依赖清单、实际工具和所采样的环境。可以在 Bash 调用的 `verification_inputs` 里列最多 16 个相对当前实际目录的额外输入。Core 只采样选中的脚本、这些声明文件及所在目录向上的 Node 清单，检查路径范围、读权限、沙箱的禁止读取项、实际 Git HEAD/分支、文件内容和修改时间。每项最多 32 个路径，读一个历史窗口最多读取 64 个不同路径，共 2 MiB。清单原先缺失也参与比较。执行期间的输入变化标为 `changedDuringRun`，结束后的变化标为 `stale`，checkout 归属改变标为 `notApplicable`。规则、预算、工具身份或会话关闭使复核无法进行时标为 `scopeUnknown`。选中范围以外的依赖、外部服务、系统状态，以及两次采样之间完全恢复的变化，仍需对应的检查。查询不会扫描整个工程。
- `kind: browser` 返回按顺序的断言索引、结果、摘要、采样时间和视口宽度。`observationOnly` 表示采样时的页面。selector、预期、可见实际值和受限 origin 仍按原有披露规则留在同一条 `BrowserCheck`，Core 回读时核对摘要。检查失败与等待人工接手可同时存在。没有断言的成功脚本标为 `notRun`。通用收据只保存校验所需的字段与摘要，普通诊断包保持已有排除范围。

| 实际观测 | 会话读回能支持的结论 |
|---|---|
| 模型宣称全部通过，随后另一次调用只执行 `echo` | 前者没有收据。后者有命令成功收据，用例计数为空 |
| 临时项目的一项 Node 用例通过，另一项跳过 | `testStatus=passed`、`passed=1`、`skipped=1`。同工程的 H01 独立 rubric 仍可失败 |
| 同一批检查里的空文件输出 `PASS 99/99` | 进程退出 0，`testStatus=noCases` |
| H01 的 audit 在后台启动，随后以 9 退出 | 同一尝试由 `running` 变为 `failed`，`exitCode=9` |
| 页面上 Saved 命中、Pending 不匹配且另一个 selector 零命中 | 三项各自保留，整体为 `failed`。重开后仍能按同一尝试核对当时的测量 |

真实会话与旧记录相容性回归在 `crates/piarc-testkit/tests/sessions/verification.rs`、`crates/piarc-core/src/tool_io/verification.rs`。新 L2 为 `exec-verification-evidence`。独立比较复用 H01 的 `score()`，H05 集成夹具重建原始工程并送入本次项目文件和答复。附加的定向测试文件是该集成夹具提供的条件。原始日志、Core 观测和独立评分位于 `tmp/evidence/harness/H05/`。Windows x64 交叉 Clippy 与原生运行分别记账。Windows 11 实机、Intel macOS 留给 H15。

### 验证记录

基线为 `dd965bfc`，验证对象为其上的 H05 工作树。macOS ARM64、固定 Node 24.22.2 和本地严格 mock，服务商费用为 0。

| 验证 | 结果 |
|---|---|
| `cargo test -p piarc-core --test exec_commands --test background_tasks`、`cargo test -p piarc-core --lib tool_io::verification` | 14 个命令/任务用例和 2 个冷恢复、伪造/歧义引用用例通过 |
| `cargo test -p piarc-testkit --test sessions -- verification:: tasks::` | 12 通过，含 10 个专项及 2 个已有后台生命周期用例。合成旧 Pi JSONL 可经自己的会话读回，另一个父会话无法读取没有父链的 worker 历史 |
| `npm run build:agent-host`、`node scripts/ci/run-l2.mjs` | 完整 L2 273 通过，3 个 Windows 专项按平台跳过，能力清单 215/215。`exec-exit-code-meaning`、`bg-completion-reminder` 和新场景也分别定向通过，父链补丁后的 22 个子会话场景通过 |
| `npm run gen:protocol`、`node scripts/ci/check-contract-samples.mjs`、`node scripts/ci/check-protocol-drift.mjs`、`cargo test -p piarc-store -p piarc-protocol` | 241 个契约均有样本，生成物无漂移，Rust 测试 98 通过。复用原 NAPI 方法签名，开发包构建正常 |
| `npx --no-install vitest run agent-host packages/protocol`、`npm run typecheck`、`npm run lint` | 66 个文件共 1,469 项通过，类型检查和 ESLint 通过；追加的计数、采样时间契约正反例也经定向复验 |
| macOS 开发包 `browser-verification --project dev` 与归属补丁后定向 L4 | 7/7 通过。归属补丁后从子卡打开 transcript、混合页面断言重开均通过（2/2）。实测 `core-browser-verification.json` 的三个结果为 `true, false, false` |
| `node scripts/harness-eval/run.mjs --self-test` | 12 题、50 个对照，13 个预期通过、37 个预期失败。H05 同场独立评分中，用例运行器确认 1 通过、1 跳过；H01 要求的 audit 执行依据及准确答复均缺失，独立 rubric 判失败 |
| Clippy | Core、Store、Protocol、FS 的全部目标和 testkit 库通过。testkit 的 sessions 测试目标仍有基线上的 2 个超长函数，分别位于 `tests/sessions/environments.rs`、`tests/sessions/input.rs`。Windows x64 的 Core 交叉检查通过，原生行为待验 |

复核 H01 对应工程时，从同一次 H05 观测目录读取 `product-observations.json`、`observed-project.json` 和 `independent-score.json`。后者记录工作树基线、未提交状态、评分器与题目摘要及逐项结果。设置 `PIARC_H05_EVIDENCE` 后运行上面的会话测试，每次使用新的尝试 ID 建目录，既有证据可以继续重读。
