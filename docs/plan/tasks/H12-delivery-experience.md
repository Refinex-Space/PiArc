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
