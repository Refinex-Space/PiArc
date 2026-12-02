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
