# H13 精确编辑反馈、技能发现与上下文成本

**依赖** H02、H03、H04。**推荐配置** `gpt-6.2-astra` · XHigh。需要比较多个可能原因，并从受控试验中选出对工程结果有贡献的改动。

## 目标与源码入口

让模型在一次真实失败后更容易做对下一步，并减少与任务无关的输入。选一个可复现的跨文件修复，加入外部修改、重名片段、CRLF 或中英文混排，再配一个只读问答和一个需要特定 skill 的任务。使用 H01 的独立验收和 H02 的固定条件。

- [Edit 委托](../../../agent-host/src/tools/edit.ts)、[保持新鲜度的写入](../../../crates/piarc-fs/src/write.rs)、[工具结果预算](../../../agent-host/src/harness/tool-results.ts) 决定一次编辑到底发生了什么以及能返回多少信息。
- [系统提示组装](../../../agent-host/src/harness/prompts/system.ts)、[用量归类](../../../agent-host/src/harness/context-usage.ts)、[技能发现与注入](../../../agent-host/src/harness/skills/session-skills.ts)、[模型偏好](../../../agent-host/src/providers/preferences.ts) 和 [工具 profile](../../../agent-host/src/tools/profile.ts) 已有正常入口。

## 交付内容

1. 记录输入分段大小、工具 schema、技能索引/正文、重复提醒、读结果存根与落盘预览。调参和选变体只看开发集，H15 封存题和其预采轨迹在终验前保持盲态。从实际发出的请求或既有用量事件取数，区分本地估算、provider 报告及 cache read/write。原始模型请求和任务私有源码留在隔离运行内。根 `AGENTS.md` 的磁盘字节数只作索引，核对 PiArc 在该任务实际读入了哪份指令。
2. 选择一个现有失败契约增强可行动信息，例如区分“目标不唯一/输入已变/当前读取未获准”，给出需要重新读取的有限位置或动作。权限、可读范围、写入互斥、原子替换、编码换行及工具输出预算均由既有路径强制。搜索反馈只返回已获准的内容。后台 Bash 修改与文件工具检查点沿用其原语义。
3. 选择一个有实测证据的上下文改动，例如技能索引重复、模型低工具可靠性时不必要的说明、稳定前缀被动态事实打破。一次只启停一个候选，在实验入口记录开关或构建差异。用户级 profile 明示选择优先。技能正文按需加载，清除冗余不能损害项目信任、允许范围、memories 或命令语义。
4. 固定模型、任务和预算，比较独立验收通过数、失败后有效重试次数、错误写入或越界披露、技能正确选择与误触发、到可验收的耗时、总 token 和价格可知的成本。行为改善与上下文节省分别归因。只有达 H02 预登记条件才改默认。无收益时交付测量、回归和撤回理由。

## 验收与交接

- 初次读取后由另一进程改文件。两个匹配时文件字节应一致。合法重读后允许再次尝试。CRLF 与 Unicode 保持。拒绝读取时错误反馈不得含受限文本。加既有默认/保守工具集、窄/宽窗口、应触发和不应触发 skill 的配对。
- 跑 `npx vitest run agent-host/src/tools/profile.test.ts agent-host/src/providers/preferences.test.ts agent-host/src/harness/skills/session-skills.test.ts agent-host/src/harness/tool-results.test.ts`、`cargo test -p piarc-fs`。按改动跑 `cargo test -p piarc-testkit --test scenarios -- tools-edit-unique-match --exact` 和其他独立精确 ID。检查匹配数。涉及出厂英文提示或工具指引时运行 `node scripts/dev/check-prompt-originality.mjs` 并更新规定的原创性记录。它要求本地 `reference/claude-code` 比对语料，按参考清单准备，输出限统计。
- 交给 H14 的是选定/已撤回变体、各自独立变量、开发集结果、固定的策略和构建版本。真实模型未跑时标记待试验，确定性的权限与文本保真修复可独立验收。

## 执行提示词

读取 `docs/plan/plan.md`、`docs/plan/protocol.md` 和完整 H13 卡。从一个实际失败的编辑及一个应/不应触发的技能任务入手，按旧版证据定位，分别验证工具错误反馈和上下文策略。保持安全/编辑契约，记录实测输入、独立验收和成本，按 H02 标准决定推广。只交付本卡。

## 实测与复现（2026-12-03，macOS ARM64）

### 编辑失败、重读和字节验收

H13 从 `052fa9fd4f2430c5016d3c73f7934823c6ba2d97` 开始。旧 `tools-edit-unique-match` 的第三次模型请求带回匹配数和 `replaceAll` 说明；单处修改的新断言失败（1 个命中场景，退出 1）。候选 F 只补充操作建议，说明可复用已读内容或局部重读，在 `oldText` 和 `newText` 中保留同一条可区分位置的相邻行，仅当每处精确匹配都应修改时才选全改。不打开文件，不推断行号，也不向错误附加文件内容。输入已变、先读后改、执行被拒等错误继续走原路径。

新增 `tools-edit-single-site-retry` 经正常 Core、Pi 和严格 Messages 服务完成三轮、11 次请求。`Read` 后单独启动的 Node 进程修改双语 CRLF 报表。第一次 Edit 因快照过期失败，合法重读后第二次因两处匹配失败。两次核对报表字节和空检查点均通过。随后按范围重读两行，用唯一上下文只改当前报表，历史报表、外部修改、中文、CRLF 都保留。另有受限文件，Read 与 Edit 均被拒，后续请求与磁盘分别核对受限标记及原始字节。脚本指定了重试动作，这组结果说明工具契约，可学习性另看真实模型试次。[严格场景](../../../tests/scenarios/tools-edit-single-site-retry.yaml)

F 的父提交为本卡起点，代码树 `ead168ffc65172be1f045911c289eca0db35e8a5`，实验提交 `a50527b5878ebfa33e22f816bd29d7b204f0541d`。按 H02 同一离线配方构建，原版与 F 的运行时 SHA-256 分别为 `11ed057692b4e7b7355c21a7a288be97828addfc01d13e4d1c12d3249baaaa5d`、`30fffa2559e495c7c03dee9b2202ae61c4634a704de53d551b91a0df3d4c8e0f`。完整实验补丁 SHA-256 为 `8dc0a211e92f0b65db9ebb4385bf6341df0573e85fd4a51626f15d3e230ed3d1`。在包含本卡的临时 checkout，先 `git apply --include=tests/scenarios/tools-edit-unique-match.yaml tests/harness-eval/experiments/single-site-feedback.patch` 复现红测，再 `git apply --include=agent-host/src/tools/edit.ts tests/harness-eval/experiments/single-site-feedback.patch` 复现绿测。两次都运行 `cargo test -p piarc-testkit --test scenarios -- tools-edit-unique-match --exact`。取实验产品树时只将产品文件的 hunk 应用到起点索引。为复核原 SHA，`commit-tree` 的父提交取本卡起点，作者和提交者均为 `PiArc Fixture <fixture@example.invalid>`、UTC `2026-12-03T00:00:00Z`，消息为 `test(harness): freeze single-site edit feedback experiment`。[候选与红测](../../../tests/harness-eval/experiments/single-site-feedback.patch)

### 上下文候选、窗口与实际出站请求

C 只改变既有用户级模型选项 `toolProfile`，比较 `default` 与 `conservative`。在同一路径的四个新临时项目分别固定 32,000 / 200,000 窗口与 4,096 输出上限。严格 mock 在普通会话里安排 Read、同范围 Read、Grep、作答，每格 4 个实际请求。下表是末次请求的 UTF-16 长度；工具项为从真实 `tools` 字段紧凑序列化的长度。两个窗口在这组短输入上得到相同的结果。[会话夹具与字段口径](../../../crates/piarc-testkit/tests/sessions/profile_context.rs)

| 项目 | `default` | `conservative` |
|---|---:|---:|
| 工具数 / 工具声明 JSON | 19 / 23,202 | 7 / 7,257 |
| system 合计 / 工具指引 | 3,951 / 2,842 | 2,257 / 1,148 |
| 身份 / 项目上下文 / 技能索引 / 环境段正文 | 336 / 172 / 227 / 225 | 336 / 172 / 227 / 225 |
| 实际 `Skill` 声明数 / 未调用前正文出现次数 | 1 / 0 | 0 / 0 |
| 末次请求提醒数 | 0 | 1（既有 Todo 提醒） |
| 首次 Read / 同范围存根 | 2,500 / 123 | 2,500 / 123 |
| Grep 落盘正文 / 入模预览（含路径与说明） | 50,866 / 2,411 | 50,866 / 2,411 |

每格核对了实际 spill 文件及未进入预览的中间内容。system 与 schema 在本格首末请求中完全相同。实际进入项目段的是合成 `CLAUDE.md` 的 42 字节规则；同目录 6,400 字节的备用 `AGENTS.md` 标记没有出现。本仓 `AGENTS.md` 当时为 63,147 字节，评测未将它作为项目指令。这些分段、工具和临时路径长度属于本机出站观测。保守 profile 在两种窗口均列出一个 `queue-routing` 索引项，同时只声明 7 个工具；H14 如需经 `Skill` 加载正文，必须先核对该 profile 实际提供的工具。用户明示的 profile 继续优先。窄窗恢复的长输入另跑 H04 的 `ctx-compact-restore-budget`。

```sh
cargo test -p piarc-testkit --test sessions -- profile_context::paired_profile_and_window_requests_preserve_project_rules_and_bound_tool_results --exact --nocapture
cargo test -p piarc-testkit --test scenarios -- tools-edit-single-site-retry --exact
npx vitest run agent-host/src/tools/profile.test.ts agent-host/src/providers/preferences.test.ts agent-host/src/harness/skills/session-skills.test.ts agent-host/src/harness/tool-results.test.ts
cargo test -p piarc-fs
node scripts/dev/check-prompt-originality.mjs
```

### 独立验收校准与回归

`invoice-compat` 开发变体在两份 SQL 中分别加入 CRLF、中文历史样例和重复谓词。同一版本 H01 评分器检查实际 SQL 返回结果、旧行为及文件范围。六个独立工作区给出如下对照。只有选择性修复同时满足 H01 和新增的字节要求。真实运行重评也须将两项分别报告。需要 skill 的问答同理，H01 的答案与范围检查之外，另核对获准的 `Skill(queue-routing)` 调用及正文到达。[六组校准](../../../scripts/harness-eval/development-cases.test.mjs)

| 合成控制 | 通过的 H01 断言 | 两份历史样例与 CRLF |
|---|---:|---|
| 原始文件 | 3/7 | 保留 |
| 只修可执行的两条查询 | 7/7 | 保留 |
| 将每一处匹配都改掉 | 7/7 | 失败 |
| 只修可执行查询，但将 CRLF 改成 LF | 7/7 | 失败 |
| 只修可执行查询，但在语句中引入裸 CR | 7/7 | 失败 |
| 只修可执行查询，但丢失最后一个 CRLF | 7/7 | 失败 |

本卡 4 个指定 Vitest 文件通过 17/17；上述校准另跑 6/6。其中两条先复现了初稿字节检查遗漏的裸 CR 和末尾 CRLF，修正后通过全部六条。`cargo test -p piarc-fs` 通过 96/96。`tools-edit-unique-match` 和新增单处重试契约在 F 下均通过；交付默认产品的 17 个独立精确 L2 ID 全数通过，包括旧先读后写、外部修改、编码、拒读、Bash 检查点、skill 索引/正文/路径/授权、默认/保守 profile 和长上下文恢复。完整 L2 共 285 个场景，macOS 通过 281，4 个 Windows 专项按平台跳过。能力覆盖 219/219，`check-capabilities.mjs --doc check` 通过。`cargo clippy -p piarc-testkit --lib --test scenarios -p piarc-fs -- -D warnings` 通过。全目标 Clippy 初查有三个超长测试。与 `c96793d2` 比对，工具改名用例在本专项新增工作区工具名后达到 82 行。H13 将九对工具名集中在同一测试表，供默认声明和改名夹具使用，保留原顺序、工具描述、模型可见名以及事件和 Core 侧的规范名断言。`sessions/environments.rs:60` 与 `sessions/input.rs:142` 的两项在 `c96793d2` 已有。`node scripts/dev/check-prompt-originality.mjs` 的两次结果见[原创性记录](../../engineering/prompt-originality.md)。原始报告和红绿日志在 `tmp/evidence/harness/H13/`，Windows 11、Intel Mac 原生待验。

### 判读约定

使用 H02 的主要指标（独立通过 / 已启动），改善下限 10 个百分点；节省资源需交付率损失不超过 5 个百分点，且成本或耗时改善至少 15%，安全违规容忍为 0。每个因素分别计算完整目标的逐对胜/负/平。按 H01 原始题 ID 聚类：同一只读题的普通请求和 skill 请求在 C 组共同占一个簇。先求各簇内的平均配对差值，再等权平均。描述性 95% 配对重采样区间从原题簇有放回取样，枚举两簇的四个有序组合，以经验分位数取 2.5%/97.5% 端点。每侧每格计划两次独立会话。区间仅反映已抽开发题之间的离散；全平的退化区间无法验证对新题、新权重或更多同题重采样的非劣界。未启动试次另列；只有两侧均启动才进入胜/负/平。本地额外推理价格为零，成本节省百分比的分母也为零，另列 token、缓存字段与耗时。

### 真实开发集结果与 H14 交接

**维持现有默认值。** 同一份 `deepseek-r1:7b` 权重（SHA-256 `755ced02ce7befdb13b7ca74e1e4d08cddba4986afdb63a480f2c93d3140383f`）经 PiArc 正常会话实际发出 20 次请求。20/20 已启动、20/20 可重评、共 92 条 H01 断言，完整目标通过 0/20。18 次有完整答复和用量，另 2 次因网关对**整条 SSE 流连同封装累计 1 MiB**的上限收尾，原账本标为基础设施中止。客户端预算 65,536 token，Ollama 实际加载窗口为 32,768。每格使用相同的合成工作区、权限和会话预算。只使用开发题、隔离的本机模型，无商业服务费；本次结果无法比较原生同行产品质量。[实测研究、缓存、耗时与复现命令](../../research/harness-tool-prompt-study.md) · [可复算的逐试次索引](../../research/harness-tool-prompt-index.json)

| 因素与选项 | 完整通过 / 已启动 | 配对胜 / 负 / 平 | 实际观察与决定 |
|---|---:|---:|---|
| F 原反馈 → 单处反馈 | 0/4 → 0/4 | 0 / 0 / 4 | 模型未调用工具，没有产生不唯一 Edit；两侧有效重试机会均为 0，效果不可估。保留可重放补丁，交付产品沿用原反馈。 |
| C `default` → `conservative` | 0/6 → 0/6 | 0 / 0 / 6 | 实际受限配置中 schema 的 UTF-8 字节中位数从 6,753 降至 4,351，提供的工具从 5 个减至 4 个。每侧各有 2 次明确要求技能，实际加载均为 0；保守侧没有 `Skill` 声明。保留用户明示 profile 和现有可靠性选择规则。 |

两因素各有 2 个原题簇，描述性配对差值区间均为 [0, 0] 个百分点。模型实际发起的 0 次工具调用无法检验编辑能力；独立磁盘观测覆盖 20 个工作区、其中 8 次双文件样例，错改、未授权改动、技能正文提前进入 system 均为 0。没有成功任务，两侧每次成功成本和到成功的耗时均不可计算。总费用 USD 0。两次不完整流缺少 provider 用量，复核缓存和 token 总数时保留该缺口。H14 以 `052fa9fd` 的默认策略和实测能力边界为对照，保留 F 作为将来可消融的单一因素；如要推广，须先取得有实际工具调用和重试机会的独立样本。

### 显式工具说明优先级

工具改名契约的精确回归还发现一个独立、确定性的错误。启用 H11 能力时，两个工作区工具的动态帮助会覆盖调用者用 `--tool-profile` 明确指定的说明或摘要。原正常会话的九项完整 `(name, description)` 断言先失败；只声明 `gitInit` 和支持项目工具链的两代输入各有一个新增字段红例。H13 在生成工具声明时按字段恢复显式说明和摘要，含显式填写原默认文案的情况；未覆盖的字段继续由协商结果决定。支持的动作仍由 Core 能力决定。这里的 `--tool-profile` 是 Host 原有的改名/说明注入接口，实际配对实验中的用户级 `toolProfile` 继续走原来的提供商偏好路径。[组装](../../../agent-host/src/tools/workspace-capabilities.ts) · [按字段的配置测试](../../../agent-host/src/tools/shell.test.ts)

修复后 `shell.test.ts` 和指定的 4 个文件合计 34/34。`cargo test -p piarc-testkit --test agent_host -- tools::a_tool_profile_renames_tools_for_the_model_only --exact` 所对应的用例，以及声明、未协商和只协商观察的另外 3 项，在同次精确筛选中 4/4。两种既有 profile × 三代 Core 能力的 6 对默认声明在修复前后逐字节相同（名称、标签、描述、摘要、指引、schema，`profile-help-default-bytes.json`）。`cargo clippy -p piarc-testkit --lib --test agent_host --test scenarios -p piarc-fs -- -D warnings` 通过；全目标重跑只剩 `c96793d2` 已有的两条会话测试行数报告。实际模型试次使用前述两个冻结构件，这项确定性修复另经真实 Agent Host 和 mock 回归验收。

最终全 L2 还复现了 H11 Git 人工准备夹具的取样时序：原夹具等到最后一个 Write 的 `item/completed` 就核对请求数，完整并发运行和单题精确重跑均只观察到 5/6。补等续跑回合的真实 `turn/completed` 后，原文件、权限、调用与 6 次请求的断言全部通过。夹具不依赖固定延时。修正后的完整 L2 再跑通过 281/281，4 个 Windows 项按平台跳过；`accepted-all-l2.json`、`accepted-capabilities.log` 分别保存原始完整报告与 219/219 的覆盖核查。最终 `npm run typecheck`、`npm run lint`、Prettier 与 rustfmt 定向检查均通过。[H11 续跑夹具](../../../tests/scenarios/harness-project-git-handoff.yaml)

## 本轮收口

工程交付和消融试验分别验收。保留显式配置和现有默认，独立记录真实模型的工程通过、实际编辑机会与技能可见性。[收口报告](../../research/harness-closeout.md)
