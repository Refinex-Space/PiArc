# H12 让开发者从会话看清交付证据

**依赖** H05、H09、H10、H11。**推荐配置** `gpt-6.2-sol` · High。核心状态契约已就绪，本卡强调操作的准确性、可访问性与旧历史兼容。

## 目标与入口

开发者读到“已修改”时能看见哪些检查已运行、验证了什么、还有哪一步需要自己接手。复用[过程披露](../../../apps/desktop/src/renderer/transcript/use-work-disclosures.ts)、[审批卡](../../../apps/desktop/src/renderer/transcript/rows/ApprovalCard.tsx)、[结构化问题表单](../../../apps/desktop/src/renderer/approvals/QuestionForm.tsx)、[历史归约](../../../apps/desktop/src/renderer/store/transcript.ts) 与 [ADR-0116](../../adr/0116-completed-turn-disclosure.md)。保持普通、详细、原始视图各自语义。

## 交付内容

- 在原有会话项显示适用范围和检查结果。前台通过、后台未结束、运行失败、有部分证据、后续改动已使结果过期、从未运行、只读咨询无需运行分别有可辨识状态。只有可信收据提供数量时才显示用例数。点击后能定位允许披露的命令、时间、作用域与证据来源。
- 环境准备在 H09 的审批入口展示范围、版本、来源、可能副作用、代理类别、验证办法。用户可批准具体操作、选择现成替代、拒绝或手动配置。手动配置后回到原会话主动重检。进度显示真实执行状态。拒绝、待决、部分成功可独立阅读。原始日志、图片或资源值继续按既有规则披露。
- 同一输入旅程覆盖实时、重载、分页、分叉、回退。H05 的 Core 查询是检查状态、失效原因和覆盖范围的来源。渲染进程只本地化展示，不能由自然语言、启动成功或经过的时间推算当前有效性。旧历史无证据时可显示未记录。多个工作区与子会话并发时点击只定位本条证据。用现有 i18n、令牌、键盘语义和实时播报，避免正在读历史或复制时抢焦点。

## 验收与交接

1. 先写交互失败用例。固定夹具先让测试启动、返回后台、最终失败，再创建一个通过后对文件作了外部改动的例子。重载/切换会话后两者仍应显示正确结论。对照纯问答、历史只有 `piarc.completedWork`、浏览器仅启动/已通过单一断言。
2. 通过现有 Shell 的主窗口走完整输入路径，检查批准和拒绝分支、焦点、Esc、选区、屏幕说明与布局，中文/英文、亮/暗分别抽查。旧会话和详细工具记录仍可打开。若产生新状态，接入 [a11y 状态清单](../../../apps/desktop/e2e/a11y/states.ts) 与相应旅程。
3. 运行 `npx vitest run apps/desktop/src/renderer/transcript/rows/summary.test.ts apps/desktop/src/renderer/store/transcript.test.ts`、`node scripts/ci/check-i18n.mjs`、`npm run typecheck`。打开发包后运行 `npx playwright test -c apps/desktop/playwright.config.ts t43-approval-focus --project dev` 和本卡新增命名的定向 L4。用 ego-browser 在本地实际操作对应界面，必要时另以 Electron L4 核实原生窗口、IPC 和审批。两个平台分别记录。
4. 交接给 H15 的材料为状态到截图/断言的映射、一条可复验的完整开发者旅程和剩余原生平台缺口。用户能定位“哪件事尚未验证”是本卡的验收项。

## 执行提示词

完整读取 H12、`docs/plan/plan.md` 和 `docs/plan/protocol.md`。从 H05 的权威记录与 H09–H11 的真实事件驱动会话 UI，贯通实时、重开与人工交接。写能区分后台启动和失败、过期与未运行的回归，实际操作并交接证据。只执行 H12，报告所有未实测平台。

## 实施交接 · 2026-12-03

基线为专项工作树的 `8433539b`。桌面在原工具和折叠工作段呈现 Core 按当前分支授权返回的收据。展开可查看原命令、时间、工作目录、被核对内容或存在性的输入路径、进程状态及证据来源；从折叠位置还可用键盘定位原工具。仅可信的 Node 报告计入用例数。浏览器只覆盖记录中的选择器、观察地址、视口和采样时间，预期值、实际值与原工具输出继续按原入口披露。

### 验收路径

1. 正常启动会话，用锁定的官方 Node 发行物和隔离 HTTPS 测试源提出安装。同意前没有下载。Core 派发后卡显示准备中，核验完成后显示已安装。原会话的两条真实命令随后分别做定向测试。即使模型答复声称两个检查都通过，桌面也显示前台一项通过、一项跳过，后台仍在运行。
2. 用 Enter 展开后台收据。在挑战夹具放行后台时让真实断言失败。同一收据转为失败，保留焦点和选区。用原工具步骤入口查看具体命令和获准的输出。用例结果通过阈值不因退出码或输出中的 `PASS_99` 改变。
3. 外部修改所选测试文件，切换到另一个项目再返回，随后重启应用。前台收据以“结果已过期”显示，上次结果和统计仍可查。纯问答无需额外验证查询。实际完成编辑而未运行检查时有明确提示。
4. 给同一临时会话追加 1,001 条只读历史夹具，重新打开后滚到顶端触发原有分页，读回同一尝试。分叉与回退后只按新的可见历史读回。主、子会话同时复用同一个工具调用 ID 时分别绑定各自尝试。旧历史照常打开，缺失或撤回的收据无法证明当前范围。

### 证据对照

| 状态或边界 | 可复验入口与证据 |
|---|---|
| 前台部分用例通过、后台运行转失败、输入过期 | `h12-delivery` 主旅程。 `background-failed-{light,dark}.png`、`ego-final-stale-zh-420.png`、`ego-final-receipts.json` |
| 成功命令没有用例数、来源键盘定位 | `h12-source`。 `located-command-zh-{light,dark}.png`。零用例报告另用 H05 的真实收据在 Ego 检查 |
| 编辑尚未验证、回答无需检查、旧历史 | `h12-unverified-edit` 与只读对照。Vitest 直接断言普通回答与不相关任务状态没有新增读窗 |
| 分支与会话归属、真实分页、范围复核撤回 | `h12-delivery.e2e.ts` 及 `transcript.test.ts`。 `owned-child-receipts-{light,dark}.png` |
| 打开页面和单一断言、混合结果 | `h12-browser-scope` 和 `browser-verification.e2e.ts`。 `ego-final-browser-en.png`、混合用例的 `core-browser-verification.json` |
| 准备待决、真实派发、原生取消、拒绝与恢复 | `h12-preparation-progress` 与原有 `h09-preparation`、`h10-toolchain`、`h11-toolchains`。H10 的 `verified-before-publication.json` 和 `lost-publication-receipt.json` 保留交接前的中断对账事实。H11 的 `manual-git.json`、`wheel-project-failed.json` 可复查重检和安装成功后原工程失败 |

真实的初始失败保存为 `red-l4.log`。当相邻浏览器工具并发交错时，旧实现还曾在工具已结束后保留同页中提前读到的临时 `running` 收据，见 `provisional-browser-red.log`。相应工具完成事件现在会触发重新对账，已绑定后台任务仍按其真实终态刷新。一个会话视图同一时刻只有一次证据刷新，同一个请求批次复用读窗。对有既有证据的范围，切换会话、回到前台、打开详情或观察到编辑时可重新查询。已结束的普通会话没有证据轮询。当前准备卡只在用户批准等待期间识别 Core 确认的派发。现成工具沿用项目已有的程序选择与原命令授权；机器范围的 Git 手动准备完成后，从同一会话点击重检。

### 复验命令与平台

- `npm run package:desktop -- --flavor development` 使用项目 Node 24.22.2 和已校验本地缓存构建开发包，macOS ARM64 通过。
- `npx --no-install vitest run apps/desktop/src/renderer/transcript/rows/summary.test.ts apps/desktop/src/renderer/store/transcript.test.ts apps/desktop/src/renderer/transcript/rows/rows.test.tsx apps/desktop/src/renderer/transcript/LiveRegion.test.tsx apps/desktop/src/renderer/store/use-verification-refresh.test.tsx apps/desktop/e2e/a11y/states.test.ts` 64 项通过。`npm run lint`、`npm run typecheck`、`node scripts/ci/check-i18n.mjs`、协议生成与漂移核对通过，245 个契约具备样本。本卡沿用现有 AHP 消息和 Core 存储。
- `PIARC_EVIDENCE_TASK=harness/H12 npx --no-install playwright test -c apps/desktop/playwright.config.ts 'h09-preparation|h10-toolchain|h11-toolchains|h12-delivery|h12-preparation-progress|t43-approval-focus'` 在真实开发包的 dev 和 packaged 项目各通过 19 项，共 38 项，见 `supervisor-acceptance-stack.log`。原生确认由 Electron 的已有测试钩子答复。
- 浏览器混合断言、收据详情及 Git 初始化、系统 Git 交接、Node、wheel 的明暗 axe 在两种 Electron 形态各通过 6 项，共 12 项，见 `supervisor-acceptance-a11y.log`。浏览器混合场景重启后仍显示同一尝试的一项通过和两项失败。
- 单一浏览器断言另起 3 次 dev 进程均通过，可用 `h12-delivery --project dev --grep 'distinguishes opening a page' --repeat-each 3` 重跑，见 `supervisor-acceptance-race.log`。
- 用 `t43-a11y --grep 'completed work is disclosed'` 复验只含原有 `piarc.completedWork` 的历史。重载、查找、三档视图、展开和选区在 dev 与 packaged 各通过 1 项，见 `supervisor-acceptance-legacy.log`。
- Ego 在隔离本地页面操作生产组件，以 H05 的真实、脱敏收据复现中文暗色 420 px、英文浏览器、键盘、选区、过期和范围待核实。截图和原始运行证据位于 `tmp/evidence/harness/H12/`。
- Windows 11 x64/ARM64 与 Intel Mac 原生为 `NOT RUN`。H15 需在对应平台复验桌面、系统 Git 重检和工具链进程。额外付费模型调用为 0。
