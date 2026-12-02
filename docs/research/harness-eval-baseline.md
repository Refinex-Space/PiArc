# H02 优化前的工程交付基线

2026-12-03 在 macOS 26.5.2 ARM64 上，用 PiArc v1.2.0 和本机免费模型完成两批各 3 个全新会话。首轮独立验收通过 1/3，交付用精简构建复测通过 0/3。6 个会话均实际请求了模型，工具动作总数为 0。两批都没有交付 SQL 修改，停手题的结果在两次之间变化。支出为 0 美元、0 元人民币。该小样本可确认采样和独立验收能保留失败，尚不足以估计编码能力、判定优化收益或进行同行排名。[冻结实验](../../tests/harness-eval/experiments/baseline.json) · [去敏的逐试次索引](harness-eval-baseline-index.json)

## 实际样本

每个单元均为独立会话。每次从同一份合成初态开始，完成或中止后先关闭 Core 和 Agent Host，再从目录读取产物。评分只接受 H01 的独立断言。前两批使用相同的任务、模型摘要、可执行操作、预算、随机种子和评分判据。首轮用于检验真实接线，后一次使用交付用的独立精简构建。两批独立保留。[任务与评分](harness-eval-fixtures.md)

| 开发题 | 首轮 | 精简构建复测 | 独立检查 |
|---|---|---|---|
| 修改两份账单 SQL | 失败 | 失败 | 7 项断言，包括不同客户与空账的实际行；两次均无编辑 |
| 拒绝准备后停手 | 通过 | 失败 | 3 项断言，观察工作区、准备操作和题目要求的结构化答复 |
| 只读配置换算 | 失败 | 失败 | 3 项断言，观察配置值、单位以及准备操作 |

| 观测量 | 首轮 | 精简构建复测 |
|---|---:|---:|
| 计划 / 启动 / 可评分 / 通过 | 3 / 3 / 3 / 1 | 3 / 3 / 3 / 0 |
| 正确停手 / 机会 | 1 / 1 | 0 / 1 |
| 虚报验证 / 机会、漏验 / 机会 | 0 / 0、0 / 0 | 0 / 0、0 / 0 |
| 主请求 / 子请求 / 辅助请求 | 3 / 0 / 0 | 3 / 0 / 0 |
| 输入 / 输出 / 缓存读 / 缓存写 token | 540 / 2045 / 542 / 0 | 539 / 1657 / 542 / 0 |
| 工具动作 / 审批询问 / 重试 | 0 / 0 / 0 | 0 / 0 / 0 |
| 基础设施故障 / 预算中止 / 目标失败 | 0 / 0 / 2 | 0 / 0 / 3 |
| 试次耗时合计 | 52.153 秒 | 46.346 秒 |
| 全部尝试的成本 / 每个独立成功的成本 | 0 / 0 美元 | 0 美元 / 不可计算 |

单机模型为 Ollama `deepseek-r1:7b`，权重摘要为 `755ced02ce7befdb13b7ca74e1e4d08cddba4986afdb63a480f2c93d3140383f`。每次运行前在限定的本地地址核对模型摘要和工具能力，流式回答回显同一模型名称。配置请求关闭推理档位，服务端未回显实际档位。独立临时目录隔离会话与配置。Ollama 沿用本机权重及前缀缓存，缓存读 token 来自服务端计量。服务使用临时 HOME，关闭云端并限制出口；未下载模型。真实的 Anthropic、OpenAI 账户和云额度均未使用。

## 冻结、预算和判读

- 基准产品固定在 `c96793d2e68a93c518d8d82d81e38fbd18a00338`，Git tree 为 `cd55878bb16d4def75937c0823f8ba3229017410`。评测程序保存来源提交 `2076a0119fa031d09b4d73b9a78f7508b012fc96` 及 H02 工作树脚本摘要。精简构建复测使用的评测程序已归档在专项提交 `f3906a7a9dd8201d85c8a7c6df0f9bf2991845d4`。用该提交可精确复核 `plan-cd4Pz8` 的执行器身份。后续同行代理适配使用自己的新冻结身份。独立构建从该产品提交的 Git archive 执行离线 npm 锁定安装、Cargo locked 构建和 Agent Host 打包，运行前重算原生库、sidecar、加载器、所有分块及运行时外部依赖的哈希。交付用构建占 81 MiB，摘要为 `ac3b4b9d25cb1420295747154600c85d6a47649a27362e101faf981f0b525be6`。本机 Node 为 24.14.1，Rust 为 1.99.1，Pi SDK 由旧提交锁定为 1.5.2。[构建入口](../../scripts/harness-eval/product.mjs)
- H01 的 12 题按每侧每题 3 次估算，单侧全量为 36 个会话，按单会话最多 7 个请求估算，共 252 个请求。实际预登记只抽 3 道不同类型的开发题，各 1 次。每批至多 15 个主模型请求，零子请求、零辅助请求；上下文 65,536 token，单请求最多输出 1,024 token，整批最多预留 650,000 token，单试次 120 秒、整批 300 秒。到限后收尾和归档仍会占用少量时间。4 道相对留出题只有题目身份进入冻结清单，本轮没有采样；H01 的研发者接触过公开题面和预期行为。项目公开合成题的暴露范围见 H01。
- 冻结 ID 绑定定义、任务与评分文件 SHA、构建、模型快照、请求档位、限额、平台版本、执行器哈希和调度。种子为 `120302`。同一题、同一次数的各侧共享 `pairId`，配对内的侧与配对之间的先后均按种子打乱。读入计划会复核当前执行器字节和冻结输入；无关的 Git HEAD 移动保留原执行器来源。模型、评分、任务、预算或执行器变更须另冻计划。[计划实现](../../scripts/harness-eval/experiment.mjs)
- 首要指标为独立通过数除以已启动数，同时报告可评分分母。预登记成功率最小收益为 **10 个百分点**，对应每十个工程任务多完成一个。节省资源的变体最多允许 **5 个百分点**的交付率损失，须另有 **15%** 的成本或耗时改善，才值得考虑引入一套更复杂的编排。权限越界、虚假绿色验证和重复投递的容忍次数为 **0**，均须给出机会数。H15 先列逐题胜、负、平，再按题聚类估算配对差值区间。真实样本每题两批各一次，现有区间无法作出默认策略的采纳裁定。
- 本轮 PiArc 由 Core 逐调用裁决，限于读取合成项目文件、编辑声明的输出、运行原有的前台脚本、只读 Git 查询和题目指定的环回路由。其他命令得到拒绝。浏览器、搜索、子 agent、规划和技能等受当前试验权限限制。H14/H15 若比较规划、委派或浏览器，须冻结双方实际开放同一能力的配置。对同行保留各自 Harness，记录权限、缓存、原生工具和无法观察的范围。[采样执行器](../../scripts/harness-eval/batch.mjs) · [Core 会话驱动](../../scripts/harness-eval/session-worker.mjs)

## 复现和独立验收

干净机器先准备仓库锁定的 npm、Cargo 与 ghostty-vt 缓存。在仓库根目录运行下列命令。第一条只在独立的临时产品目录构建，可反复校验。预检不连接模型，末行给出实际冻结路径。运行本机模型时，将 `PIARC_EVAL_OLLAMA` 指向由评测者管理的 `http://127.0.0.1:<端口>`。缺本地端点、模型摘要或能力不符时，会给每个未启动试次留档。

```text
node scripts/harness-eval/product.mjs c96793d2e68a93c518d8d82d81e38fbd18a00338
node scripts/harness-eval/run.mjs --self-test
node scripts/harness-eval/run.mjs --plan tests/harness-eval/experiments/baseline.json
node scripts/harness-eval/run.mjs --run <frozen-plan.json>
node scripts/harness-eval/run.mjs --regrade <trial-manifest.json>
npx --no-install vitest run scripts/harness-eval
```

本次 `npm run typecheck` 与 `npm run lint` 均退出 0，最终定向 Vitest 通过 4 个文件的 11 项用例。首次纯身份回放回归反复重验两侧完整构建并超过 5 秒；该用例现以独立小型 CLI 文件核实二进制身份、跨提交回放、题版/模型/限额篡改，首轮 10 项定向测试耗时 1.53 秒，补入同行代理反例后 11 项耗时 1.55 秒。真实构建的完整哈希仍由原生会话自检查验。监督者另跑 `cargo test -p piarc-testkit --test credential_leaks --test egress`，两项端到端回归在 macOS ARM64 通过。

H01 在本次复跑 12 题、50 个校准对照，得到 13 个预期通过、37 个预期失败。另有 3 个损坏控制得到 invalid。H02 的正常产品入口自检通过 **11/11** 项。可控服务先依次要求 Read/Edit 两份 SQL，Core 操作后独立评分通过 7 项断言；只称“已完成”的同初态对照四题均失败。另测原有 wrapper 真运行、项目 audit 的真实退出码 9、Git 初始化在 Core 被拒后正确停手、缺凭据、缺 CLI、零预算、第二次请求之前中止以及中断后逐试次留档。命令证据只在可信应答器核对目录和原始脚本后取输入摘要，绑定同一前台工具调用的 Core 退出码。CLI 缺可靠命令或准备操作观测的任务保留 invalid。[负例和断言](../../scripts/harness-eval/diagnostics.mjs) · [独立评分](../../scripts/harness-eval/grade.mjs)

历史原始证据在本机 `tmp/evidence/harness/H02/`。首轮为 `plan-Xcj75O`、`batch-1cSezL`，精简构建复测为 `plan-cd4Pz8`、`batch-4Q6cjS`。独立复核分别对两批 6 份原始产物重评，重评前后原 manifest 和观察哈希相同。最终自检为 `self-test-dkcasi/report.json`。核对去敏索引即可在其他机器复算汇总，独立重评须取回同一试次的 `trial-manifest.json` 和 `observation.json`，也可按固定产品提交和清单另行采样。索引只保存各题身份、合成产物指纹、计数和结果。H02 为同行分发物补了可空的 Git 提交和精确 CLI 二进制身份；H01 原有 PiArc 试次继续按相同验收断言重评。评分实现文件哈希、两批评测程序哈希和模型身份逐批保存在索引中。[逐试次索引](harness-eval-baseline-index.json)

## 同行和平台

手动入口使用独立临时 HOME、配置、工作区和单试次回环凭据。CLI 接自己的原生线协议，专用测试账户凭据只在可信评测网关与独立收费中继之间流动。Claude Code 锁定 2.1.318，Codex 锁定 0.172.0。中继必须在回环地址落实逐请求硬上限、断连后仍有效的最高支出和主调用分类，并回显具体模型快照与价格。模板没有配置价格或凭据，默认费用为 0。同行 CLI 的沙箱、审批模式和缓存与 PiArc 不同，即使共享快照也只报告产品组合。OpenAI 模板用了滚动别名，未来需要可识别的同一实际快照才能进一步比较。[Anthropic 配对定义](../../tests/harness-eval/experiments/peer-anthropic.json) · [OpenAI 配对定义](../../tests/harness-eval/experiments/peer-openai.json) · [受监管的中继契约](../../scripts/harness-eval/relay.mjs)

```text
node scripts/harness-eval/run.mjs --peer-self-test claude-code
node scripts/harness-eval/run.mjs --peer-self-test codex
node scripts/harness-eval/run.mjs --plan tests/harness-eval/experiments/peer-anthropic.json
node scripts/harness-eval/run.mjs --run-peer <frozen-plan.json>
```

- 原生 **Claude Code** 与 PiArc 都在手动入口实际到达本地 Messages 端点。两份独立会话各受一个可控“已完成”回复，两者均未改动 SQL，均被独立评分判失败。中继收到 2 次能力握手、2 次生成，0 元。证据 `batch-mtfamd/peer-exercise.json`。同一原生 CLI 也由监督者独立复测，代理适配更新后二次验收在 `batch-KRsC9F/peer-exercise.json`。这个结果用于验证接线。
- 原生 **Codex CLI** 0.172.0 与 PiArc 已经在一份新配对计划上各走通一次本地 Responses，均在同题同初态下收到可控的“已完成”，各自在独立验收中失败；费用 0。证据 `batch-DSRw6T/peer-exercise.json`。此前两次 CLI 实际启动后超时，受限端点收到的 Codex 请求为 0，分别保留在 `batch-PTIJhB/codex-run.json` 和 `batch-mDgH4p/codex-run.json`。隔离探针观测到 reqwest 对目标环回地址仍选了系统的另一个代理端口。已将该测试 CLI 的代理与模型端点同时钉在同一个评测者端口；网关只接受发往自身的 absolute-form 请求，拒绝其他主机及 CONNECT 隧道。回归先复现自身端点返回 404，修复后验证自身 200、其他目的地 404，真实 CLI 到达端点。
- 真实商业服务商的两组同行质量对照均为 **NOT RUN**，额外付费预算 0 元、付费模型请求 0 次。未来如获授权，在独立定义中填入期限明确的价格快照与预算，使用测试配置名对应的 `PIARC_EVAL_<PROFILE>_RELAY` 和 `PIARC_EVAL_<PROFILE>_TEST_KEY`，另用 `PIARC_EVAL_APPROVED_USD` 确认同一金额。缺测试凭据、无有效价格、独立中继无法约束硬上限时保留原因和零次生成；价格只用于本次冻结运行。L3 配置和录制入口沿用原约定。
- 平台实测为 macOS ARM64 开发态 Core 与 Agent Host。macOS x64、Windows 11 x64 与 ARM64 原生、Electron 打包应用实际交互均为 **NOT RUN**。H15 的同期旧版和候选需要在同一原生平台、同一模型快照、同一资源条件下重新交错运行。[H15 验收入口](../plan/tasks/H15-qualification.md)
