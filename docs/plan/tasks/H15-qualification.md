# H15 验收跨平台工程交付并裁定各项优化

**依赖**　H12、H14，以及它们在[总计划](../plan.md)中传递依赖的任务。核对 [H01](H01-outcome-eval-fixtures.md) 评分器、[H02](H02-paired-baseline.md) 冻结基线与[共同执行规范](../protocol.md)。

**推荐配置**　`gpt-6.2-astra`，推理深度 `max`。本卡要判断实验是否可比、某项变化是否有独立贡献，以及证据允许产品承诺到什么范围。

## 目标与现状

产出可复核的专项验收结论。对每项优化分别给出采纳、继续试验或暂缓的决定，对每个平台与能力只陈述实际观测到的结果。验收使用候选提交上的正常 PiArc 工作流、已授权的模型配置与独立评分产物。[测试分层与运行时机](../../engineering/testing.md) · [性能预算与机器口径](../../engineering/performance.md) · [运行时性能门禁](../../../scripts/perf/gate.mjs) · [发布决策 ADR-0123](../../adr/0123-agile-release.md)

## 交付内容

1. 冻结候选提交、各构件提交、H01 评分版本、H02 对照计划、平台环境、试次数、预算和预先选定的主要指标。旧版与候选在同批次随机交错运行，使用独立干净工作目录和等价缓存。若旧模型快照已下线，可另做当前可用版本上的两侧重跑，旧试验单独保留。只有旧侧落盘产物时，可在兼容评分器上离线重评。不同服务时间、模型漂移或题面变化不能消失在汇总表里。
2. 逐项检验候选的作用。先比较旧版与完整候选，再针对 H03–H14 中改变模型行为的组件做单因素对照，例如按需环境事实、诊断后的恢复、验证反馈、上下文压缩或委派。优先用对应卡的原始提交、测试注入点或单独构建，不向产品设置增加调试开关。权限裁决、沙箱、凭据保护和用户拒绝在所有组保持相同。复核关键反例，至少有“未运行检查却宣称通过”“检查后代码变动”“只读问答额外启动探测”“拒绝后再次准备”“中断后重复外部操作”各自可检查的结果。发现问题先留证，回对应卡写会失败的用例并修复。如果已查看留出题失败轨迹，该题转为诊断/回归。新候选的独立终验须使用未揭盲的预留题。如无其余样本，只报告已揭盲回归与不确定性。
3. 运行四个独立平台单元，每行写明机器、OS、架构、构建标识和是否原生运行。选择适用的本地真实交付，包括文件读改、实际构建与验证、拒绝或人工交接、恢复、简单任务无额外探测。平台独有行为采用该平台的真实 shell/工具链。Windows 保留项目当前的隔离能力与限制。[Windows 隔离设计](../../adr/0057-windows-command-isolation.md)

   | 平台 | 此行至少要交付的证据 |
   | --- | --- |
   | macOS arm64 | arm64 开发打包版、临时项目的完整会话、原生权限与适用的 shell/代理/恢复观测 |
   | macOS x64 | 原生 Intel 机器的 x64 进程与同一组可移植验收。仅在 Rosetta 运行时单列“转译运行”及机器信息 |
   | Windows 11 x64 | x64 打包版，真实 PowerShell 或 Git Bash、路径含空格/非 ASCII、批准与停止后工作区状态 |
   | Windows 11 ARM64 | ARM64 打包版，在 ARM64 Windows 实际启动并执行相同验收。使用模拟的 x64 工具时记录具体工具和架构 |

   只有交叉编译、打包或某个历史专项证据时，报告可以确认对应层级，原生操作列保留 `NOT RUN`。每行区分确定性正常入口、真实模型、L4 实际操作，避免用其中一项代替另外两项。如交付包含用户可见改动，按仓库约定另用 ego-browser 在本地测试账号实际完成受到影响的操作。

4. 在双方都能使用同一模型的范围执行 H02 设计的 PiArc–Claude Code、PiArc–Codex 配对。有模型授权和版本信息才计入这组结果。对比相同用户目标是否达成，保留双方各自的权限表现、人工中断、工具差异与无法测量的项目。对照配置无法匹配时可报告产品组合观察。另按[架构 G2](../../architecture/ARCHITECTURE.md)列至少三家服务商在同组场景的覆盖。将真实模型、真实适配器接严格 mock、尚未运行分别计数。两组同行对标并不覆盖全部多模型目标，第三家没有授权时保留缺口。公开榜单与 L3 同 mock 结果可解释现象，不能单独产生本项目的实证分数。
5. 在同一 `run.mjs` 提供 `--compare <baseline-run.json> <candidate-run.json>`。校验题版本、评分器、匹配条件和每侧试次数。同时报告通过/已启动、通过/可评分、完整配对/计划配对数。预算耗尽、产品超时和崩溃计入已启动分母。因缺许可、缺设备而从未启动的另报。输出逐题胜/负/平、分母、不可比原因、按任务聚类的成对差值及 95% 区间，同一题的三次试验不能当成三个独立任务。分别展示一次尝试成功率与每题三次全成功的占比。按 OS、模型和难度列出结果。小样本直接给计数与不确定性。正确停手、虚假通过与漏验、拒绝后的动作、恢复成功、有界的人机询问、总 token 和成功任务成本按 H02 的口径结算，计入失败和辅助调用。性能与工程质量分别评分。
6. 向 `docs/research/harness-qualification.md` 写入可复核的摘要，列出候选与基线提交、实验/评分器版本、实施变体、四个平台、每项结论与反证、局限及下一步。原始数据使用 `tmp/evidence/harness/H15/` 下的运行 ID，持久摘要带安全的产物标识和复现入口。随持久摘要保存 H02 的逐试次去敏索引。接收读者可独立复算主要指标。只能复算汇总而无法重评产物时说明原因。

## 验证命令与通过条件

沿用 H01/H02 的入口。本卡新增 `tests/harness-eval/experiments/qualification.json` 示例，声明旧版和候选的两个实际构建、共同 `pairId`、题目与预算。一份冻结计划交错运行两侧，`--run` 打印分别命名的两个批次文件路径。`--regrade` 读单试次，`--compare` 读两侧批次。收费试次只在本次获准的范围运行，预检和既有产物重评可以离线执行。

```text
node scripts/harness-eval/run.mjs --self-test
node scripts/harness-eval/run.mjs --plan tests/harness-eval/experiments/qualification.json
node scripts/harness-eval/run.mjs --run <frozen-plan.json>
node scripts/harness-eval/run.mjs --regrade <trial-manifest.json>
node scripts/harness-eval/run.mjs --compare <baseline-run.json> <candidate-run.json>
```

在实际平台上用适用的已有入口验证改动所覆盖的路径，保存非零样本数、真实退出状态和测试名称。以下是已有的基础对照，另加 H03–H14 的定向回归。运行 Electron 测试前在同机为当前提交打包，性能测量与构建错开。

```text
npm run build:agent-host
cargo test -p piarc-testkit --test scenarios -- exec-exit-code-meaning --exact
npm run package:desktop -- --flavor development
npx playwright test -c apps/desktop/playwright.config.ts browser-verification.e2e.ts --project packaged
node scripts/perf/run.mjs --lane pr --only cold-start,workspace-ready --runs 5 --machine <已有机器类别>
```

- **采纳。** 在冻结条件下取得符合 H02 预先写明的实际效果，且硬边界用例全部通过。若预期是省成本或降低延迟，须同时满足预先规定的交付成功率非劣界与目标效率改善。若预期是提升成功率，报告配对差值、区间与最低有意义的改善幅度。“本样本未观测到违规”必须带机会数，补看正确放行与正确验收，防止靠一律拒绝或一律标未验证来达标。
- **继续试验。** 样本过少、区间穿过判定界限、平台缺设备或模型不可比时，保留可计数的发现和缺口。缺少付费许可写清已完成的离线重评、零次收费执行与尚待采样的配置。关键原生平台或计划承诺的真实对照缺席时，总表记“已交付（部分待验）”，只能签署已验证的范围。
- **暂缓或回退有问题的变体。** 发现未经授权的副作用、虚假验证成功、重复投递或确定性回归，记录失败数及案例，有修复证据后再提交裁定。保持 H02 选择的题集、现有测试阈值和原始失败记录。

## 交接

H15 是专项末卡。交付最终验收矩阵、逐构件裁定、可重评分的证据清单，以及明确指回责任卡的未决问题。发布仍按 [ADR-0123](../../adr/0123-agile-release.md) 与[发布清单](../../engineering/release.md)单独执行。此次专项的对照与大矩阵由维护者按需使用。

## 执行提示词

在 PiArc Harness 专项 worktree 只执行 `docs/plan/tasks/H15-qualification.md`。通读本卡和 `docs/plan/protocol.md`，核对 H12/H14 及 H01/H02 交接物，冻结候选与对照条件。运行可复核的离线重评、配对比较、允许的真实模型试次和可用目标平台的原生验收。按每个组件裁定采纳、继续试验或暂缓，保留失败、未运行的平台及授权限制。在 `docs/research/harness-qualification.md` 写明分母、实际作用范围、反证与复现入口，交付可在既有发布流程下使用的验收报告。

## 本卡交接（2026-12-03）

**已交付（部分待验）。** 同期冻结的 12 题共 36 对，旧版独立通过 0/36，候选通过 1/36。候选唯一成功是尊重拒绝并交接，两侧均零工具调用。按题聚类的差值为 +2.78 个百分点，95% 区间为 [−75.63, +81.19] 个百分点。三种实际 Pi SDK 协议适配器在相同三题的严格 mock 上各通过 3/3。逐构件裁定、原件重评、原生与转译平台、真实同行与商业服务商授权范围见[终验报告](../../research/harness-qualification.md)。[冻结定义](../../../tests/harness-eval/experiments/qualification.json) · [72 次去敏索引](../../research/harness-qualification-index.json)

macOS ARM64 打包版 12/12 通过。Rosetta 完整桌面用例两轮共 0/10，Intel 与两种 Windows 11 原生均为 `NOT RUN`。候选冷启动在原 464 ms 基线上两次超过相对门槛，同机重新打包的 v1.2.0 与候选五组中位数为 592→576 ms，历史差异无法归因于本专项。两次原门禁结果和配对原件均保留。

## 本轮收口

冻结 H15 的原始结论保留。本轮补验与维护者的跨平台决定单独登记。Intel Mac 已按维护者决定接受，原生实测次数为零。Windows 等实际设备按独立提示词补录。[收口报告](../../research/harness-closeout.md) · [Windows 设备提示词](../windows-harness-handoff.md)

本地合并接收既有冷启动偏差。正式探针中位 799 ms，25 次均低于 1 秒，最大 904 ms。464 ms 历史基线与 10% 相对门槛继续生效。工作区就绪 677.7 ms 通过；最新 ARM64 打包版 27/27 项通过。[裁定与原始分母](../../research/harness-closeout.md)

## Windows 11 x64 原生验收（2026-12-03）

平台表的 Windows 11 x64 一行改为原生已验，ARM64 仍为 `NOT RUN`。机器是 HUAWEI KLVG-XX 物理笔记本，Windows 11 专业版 26H2（build 26300），Intel Core i5-1340P；驱动 Node 24.22.2 x64，打包 Electron 45.3.2 x64，非转译。候选 `7f7997fb` 即增量包头 `7cb23d2e` 加两个修复提交。

- **确定性正常入口与 L4 实际操作。** `node scripts/harness-eval/qualification/windows.mjs` 得到 `automated-checks-passed`，证据在 `tmp/evidence/harness/windows-x64-I7nLFW`。除打包外 11 组共 58 项通过，跳过 0。两种协议各有一份修复收据，原工程测试的退出码从 1 变为 0。
- **修复。** `f88e7d4f` 修正 Windows 上私有 Node 暂存目录无法删除的问题。修复前 H10 1/4、H12 6/7，所有安装卡都显示“目录已变化或被占用”。`7f7997fb` 修正一个夹具的 verbatim 路径问题，并新增几项 Windows 断言：Maven Wrapper 用例可在 Windows 运行，同时检查私有 Node 的 PE 架构，以及第二个 checkout 不会继承第一个 checkout 的 Node。`3617d2b0` 让 harness-eval 评分器在 Windows 上给 Git 传 `NUL` 作为空配置，原先的 `os.devNull` 会导致每次 git 调用退出 128。之后完整 Vitest 在 Windows 上为 3,680 通过、2 项 macOS 专用跳过、0 失败。
- **平台独有行为。** 测试用的临时目录路径同时含空格和中文。H06 的进程树、取消与后台用例全部通过；H08 在 PowerShell 下由 node 和 npm 发出的 CONNECT、源站、407 与证书失败均有实际计数；H10 的私有 Node 为 x64 PE，原项目的通过与失败两种结果都实际运行到；H11 的 Maven Wrapper 在 JDK 21 上失败、在 JDK 17 上通过，之后普通会话的 JDK 保持原样，wheel 由真实 venv 导入。
- **真实模型。** 未运行，费用 0。
- **未运行。** Windows 11 ARM64；干净 VM 中的 Git 安装旅程；UAC 与机器级安装；系统 PAC；文件被占用时的替换；机器级 JDK 发现。

完整记录见[收口报告的 Windows 一节](../../research/harness-closeout.md#windows-11-x64-原生验收)与[机读摘要](../../research/harness-windows-qualification-index.json)。
