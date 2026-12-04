# 定时任务实现与验收

## 实现位置

| 事项 | 入口 |
|---|---|
| 调度和日历 | [Core 定时任务](../../crates/piarc-core/src/automations/mod.rs)、[工作线程](../../crates/piarc-core/src/automations/worker.rs)、[当地时间与规则](../../crates/piarc-core/src/automations/calendar.rs) |
| 存储 | [定义、修订、运行记录与回执](../../crates/piarc-store/src/automations.rs)、[迁移 27](../../crates/piarc-store/src/sql/0027_automations.sql)、[迁移 28](../../crates/piarc-store/src/sql/0028_automation_delivery.sql) |
| 模型和权限 | [工具声明](../../agent-host/src/harness/automation.ts)、[运行上下文](../../agent-host/src/runtime/automation.ts)、[Core 工具裁决](../../crates/piarc-core/src/automations/tools.rs)、[资源绑定](../../crates/piarc-core/src/automations/resources.rs) |
| 桌面界面 | [工作台](../../apps/desktop/src/renderer/automations/AutomationsPage.tsx)、[编辑器](../../apps/desktop/src/renderer/automations/AutomationEditor.tsx)、[日历](../../apps/desktop/src/renderer/automations/ScheduleDatePicker.tsx)、[对话卡](../../apps/desktop/src/renderer/automations/AutomationCard.tsx)、[原生授权](../../apps/desktop/src/main/core/automations-ipc.ts) |
| 测试入口 | [Store 事务与规模测试](../../crates/piarc-store/tests/automations.rs)、[真实 Core/Host](../../crates/piarc-testkit/tests/sessions/automations.rs)、[Electron 操作](../../apps/desktop/e2e/automations.e2e.ts) |

决策与版本见 [ADR-0141](../adr/0141-native-automations.md) 和[设计增补](../architecture/addenda/automations.md)。日历使用精确锁定的 React DayPicker 10.0.2，日期和时间按任务时区交给 Core 预览。客户端使用原有 Dialog、分段按钮、select 和主题令牌。

## 模型实测

在独立临时项目、测试用 Core 和本机 Ollama 上运行。首次调用评测使用产品的两个调度工具声明、三个竞争工具、固定日期和合成上下文，参数与修订号按每题要求匹配。每种语言各 58 条，温度 0，生成上限 384 token。未把模型的自然语言自述计作工具成功。

| 模型与轮次 | 严格通过 | 范围 |
|---|---:|---|
| Qwen3 4B Instruct，拆分创建工具后 | 63 / 116 | 中文 33/58，英文 30/58。新建 34/48，列出任务 12/12，修改 0/12。 |
| Llama 3.2 3B，拆分后 | 6 / 24 | 固定抽样 |
| Qwen3 4B，早期单工具 | 16 / 116 | 同一合成语料，较早的声明 |
| DeepSeek R1 7B，早期单工具 | 0 / 12 | 小样本，包含输出预算限制 |

在完整产品链路上，Qwen3 4B 和 Llama 3.2 3B 各完成一次真实的现有任务查询。Qwen3 4B Instruct 在首次创建参数被拒后再次调用成功，待确认期间定义数仍为一，模拟用户确认后 Core 持久化了第二个任务。修改任务名称的独立测试中，该模型结束回答但没有调用工具，原任务保持原状。

OpenAI-compatible 和 Anthropic 两种协议均有严格 mock 场景。上述 Ollama 数据对应本机模型与该语料。商业 GPT、Claude、DeepSeek、GLM 及商业 Qwen 没有进行真实账户调用。

```sh
node scripts/harness-eval/automation-schema.mjs tmp/automation-schema.json
python3 tests/automations/eval_local.py --model qwen3:4b-instruct --schema tmp/automation-schema.json --out tmp/automation-eval.jsonl
node scripts/harness-eval/automation-product.mjs qwen3:4b-instruct create
node scripts/harness-eval/automation-product.mjs qwen3:4b-instruct update
```

## 数据、恢复与性能

- 两个数据库连接争抢同一触发时间，验证唯一领取、旧代次拒绝、过期修订拒绝、重复请求回执、预算与批量暂停的事务边界。早期开发数据库升级保留任务。
- 注入墙钟和单调时钟，经真实会话 actor、Agent Host 和本地严格服务商验证重启、到期投递、时钟回拨以及没有发现时的安静结算。另一项集成测试在有暂存改动的 Git 仓库里实际写独立工作树，并核对原目录、获准 skill 内容与模型可见工具列表。
- macOS Apple Silicon 本地、1,000 个定义和 100,000 次运行，25 组“到期查询、定义首页、执行历史前两页”合计 76.7 ms。查询计划使用 `automations_due` 覆盖索引。此数字衡量 Store 的分页与领取查询，不含模型、磁盘故障和 UI 延迟。
- 当前使用单机 SQLite 与每个数据目录的排他锁。云执行器需要远程工作区身份、凭据代理、跨设备租约与结果去重，当前范围不包含该路径。

## 重现验证

```sh
cargo test -p piarc-core --lib automations::
cargo test -p piarc-store --test migrations --test automations
cargo test -p piarc-testkit --test sessions automations::
node scripts/ci/run-l2.mjs
npm run lint
npm run typecheck
npm test
npm run package:desktop -- --flavor development
npx playwright test -c apps/desktop/playwright.config.ts automations.e2e.ts --project dev --project packaged --workers=1
```

2026-12-04 在 macOS Apple Silicon 上执行的验证如下。

| 检查 | 观察结果 |
|---|---|
| Vitest、类型、lint | 全部 408 个测试文件通过，3,787 项通过，1 项跳过。TypeScript 构建与 ESLint 通过。 |
| L2、契约与安全映射 | 290 个场景通过，4 个 Windows 专用场景按平台跳过；223 项能力覆盖检查、259 份契约样本、协议生成漂移及威胁映射通过。 |
| Rust | 日期边界、SQLite 幂等与升级、两项真实会话/Host 测试通过。相关 crate 的 Clippy 通过。 |
| 桌面路径 | 开发形态和打包形态分别覆盖从对话提议、原生确认到读文件和结果结算，以及导航、居中、日期、滚动、焦点与 Esc。专项验收共 10 项。 |
| 无障碍与实际操作 | 在打包版对任务页、编辑器、日历和详情分别扫描明暗主题，八个状态与主题组合通过 axe。ego-browser 实际操作时区和年份列表、日期时间与多行文本滚动。 |
| 证据 | 打包版录屏、日历和时区截图位于本地 `tmp/evidence/Automations/l4/`；明暗主题操作截图位于 `tmp/evidence/Automations/ego/`，axe 报告位于 `tmp/evidence/ScheduledA11y/axe/`。 |

macOS Apple Silicon 使用独立的测试数据目录。Windows x64 通过目标编译检查，Windows 11 原生交互、Intel Mac、真实机器睡眠和断电恢复仍待实机验证。时区跳变和进程重启使用可控时钟与真实 SQLite 独立验证。首次运行的本地 CPU 和内存、跨机器长期负载尚无对照基线。
