# 设计增补：模型 Harness

- 状态：已实现（ADR-0147）
- 日期：2026-12-05
- 相关：架构第 6.13、6.15 节；ADR-0045、0146；[调研](../../research/2026-12-model-harness.md)

模型 Harness 回答一个问题：同一套工具、权限与上下文工程，对某个模型应该以什么方式交互。答案由四个所有者分担，每个决定都带来源，用户的设置总是优先。

## 1. 分工

| 信息 | 所有者 | 位置 |
|---|---|---|
| 模型事实：窗口、最大输出、模态、推理档位、价格、缓存时效 | 模型目录 | Pi 的元数据；`providers/catalog.ts` 的覆盖表；自定义端点由用户声明、Core 写入 `pi/models.json`（第 4 节） |
| 线协议：推理参数、`max_tokens` 字段名、`reasoning_content` 回传、schema 清洗、跨模型的思考块与调用 id 转换、非视觉模型的图片占位 | Provider 适配 | pi-ai 的 `compat` 与 api 适配器；PiArc 只在请求出口施加用户的生效设置（第 5 节）与服务商专属的 PiArc 功能（原生搜索、服务端压缩、Anthropic 缓存分段） |
| 交互策略：Tool Profile、Edit 格式 | Harness 策略 | `providers/identity.ts`、`providers/harness-policy.ts` |
| 覆盖 | 用户偏好 | 用户级 `modelProviders.models`（`ModelOverride`） |

决定的来源与优先级：`user` › `endpoint`（Core 对端点的判断，目前是无密钥本地端点的工具可靠性 `low`）› `dependency`（另一个决定或缺少的能力强制的值）› `rule` › `catalog` › `default`。

## 2. 身份

`identify({ provider, id, baseUrl }, isBuiltin)` 的步骤：

1. 名字规范化（`normalizeModelName`）：小写；取最后一个 `/` 之后；去掉 Bedrock 的地区前缀（`us.`、`global.` 等）与厂商前缀（剩余部分不以已知家族开头时把厂商名接回，如 `deepseek.v3` → `deepseek-v3`）、`-v1:0` 修订号、Vertex 的 `@日期`、OpenRouter 的 `:free`/`:batch` 等后缀、Vercel 的 `-batch`；Fireworks 的 `3p8` 写成 `3.8`；`:` 与 `_` 当作分隔符（Ollama 的 `qwen3:32b`）。
2. 家族按有序表匹配名字开头（Claude、Codex、GPT、o 系列、Gemini、Gemma、Grok、GLM、Kimi、DeepSeek、MiniMax、Qwen、MiMo、Mistral 各线、Llama、Nova、Nemotron、Step、Seed、Ling），其余部分按词拆出版本、变体与快照：紧跟版本的 1–2 位数字是小版本（`claude-opus-4-8` → 4.8），4 位及以上的纯数字是快照（`devstral-2512`），`235b`、`a22b` 这类规模词忽略。
3. `host`：非内置服务商是 `custom`，地址是回环的为 `local`；内置服务商按表分为 `vendor`、`subscription`、`cloud`，其余是 `aggregator`。

内置目录的全部模型是身份解析的测试语料（`identity.test.ts`）：有规则的厂商（Anthropic、DeepSeek、智谱、月之暗面、MiniMax、xAI、小米）的自营模型都要识别出家族，Kimi Coding 的无版本别名除外。

## 3. 策略与规则

| 维度 | 取值 | 决定方式 | 生效点 |
|---|---|---|---|
| `toolReliability` | `verified`、`unknown`、`low` | 端点判断 › 目录（适配器声明严格工具参数为 `verified`） | Profile；Auto 审查模型门槛 |
| `toolProfile` | `default`、`conservative` | 用户 › 可靠性为 `low` 时 `conservative`（来源随可靠性）› 缺省 | 会话打开时的工具集与描述 |
| `editFormat` | `replace`、`anchored`、`patch` | 没有 `editEngine` 时 `replace`（依赖）› 用户 › 保守 Profile 时 `replace`（依赖）› 规则 › 缺省 `replace` | Edit 的参数与描述、Read 的行前缀 |
| `contextWindow` | 整数 | 用户 › 目录 | 压缩阈值、用量环 |
| `imageInput` | 布尔 | 用户 › 目录 | 输入检查、请求出口 |

`contextWindow` 与 `imageInput` 是事实，列出来是为了在 `models/list` 里说明来源，规则不改它们。

规则（`HarnessRule`）：`id`（`<维度前缀>.<取值>.<范围>`，日志、分支记录与测量报告都用它）、`dimension`、`value`、`match`（`family`、`variants` 全部包含、`version` 前缀相等、`minVersion` 含、`belowVersion` 不含、`hosts`；没有版本的名字不满足任何版本条件）、`evidence`（`validation` 与 `source`）。每个维度取第一条命中的规则，例外写在它所属家族之前。

当前的 Edit 格式规则全部是 `reference`（oh-my-pi 的路由，PiArc 未实测）：

| 规则 | 范围 | 取值 |
|---|---|---|
| `edit.replace.codex-spark` | GPT/Codex 且含 `spark` | `replace` |
| `edit.replace.kimi`、`.mimo`、`.minimax`、`.deepseek`、`.step` | 整个家族 | `replace` |
| `edit.replace.glm-5.3-flash` | GLM 5.3 且含 `flash` | `replace` |
| `edit.replace.qwen-3.8` | Qwen 3.8 | `replace` |
| `edit.anchored.claude`、`.gemini`、`.grok` | 整个家族 | `anchored` |
| `edit.anchored.gpt-5` | GPT 5.x | `anchored` |
| `edit.anchored.glm-4-5` | GLM 4.x–5.x | `anchored` |
| `edit.anchored.qwen-3.6-3.7` | Qwen 3.6–3.7 | `anchored` |

单测（`harness-policy.test.ts`）要求：id 唯一且以维度前缀开头；证据非空；`measured` 的出处是仓库里存在的 `docs/research/*.md`；每条规则对至少一个内置目录模型是首个命中。

## 4. 端点声明

自定义与本地端点的模型在每模型设置里多两项：推理（开、关、目录值）与最大输出（1–10,000,000 token）。Core 在 `Operation::Preferences` 中：

1. `Settings::check_declarations`：`reasoning`、`maxOutput` 只接受已配置的 `custom`/`local` 服务商列出的模型，否则 `invalidArgument`；
2. `Settings::project_declarations`：重写每个自定义端点在 `pi/models.json` 的定义，模型项带上 `reasoning`、`maxTokens`、`contextWindow`、`input`（来自图片输入）；
3. 持久化，再经 `models/reload` 让 Agent Host 重载目录。

服务商的增删、启停（`project`、`project_one`）写出的定义同样带这些声明。用户手工编辑 `settings.json` 不会重写 `models.json`，经设置页保存即可。

## 5. 请求出口

`installProviderPolicy` 包住 `ModelRuntime.streamSimple`，会话与辅助通道的每次请求都经过它。它按 `ModelPreferencesStore.vision` 判断：最新输入带图片而模型不收时拒绝；否则以 `withImageInput` 把模型的 `input` 改成与生效设置一致再交给 pi-ai，所以用户打开图片输入的模型收到图片本身，关闭时历史图片由 pi-ai 换成说明。

## 6. 异常响应

`harness/malformed-calls.ts` 的 `context` 处理器排在中断过滤之后，每次请求前检查对话：工具名为空、含空白或控制字符、超过 64 个字符的调用以 `invalid_tool_name` 重放（结果的 `toolName` 一起换），缺少 id 的调用得到由位置与名字推出的稳定 id（`call_piarc_<hash>`），之后缺少 `toolCallId` 的结果按顺序配对。只改请求副本；数量变化时记一行日志。L2 `model-harness-malformed-call` 覆盖这条路径，去掉处理器时该场景失败。

## 7. 角色

| 角色 | 路由 |
|---|---|
| 主执行 | 会话模型（设置键 `model` 是新会话的缺省） |
| 探索 | 内置 `Explore` 子 agent 的 `fast` 别名（未设置时继承会话模型并提示） |
| 规划 | 内置 `Plan` 子 agent 继承会话模型；用户定义的 agent 可指定别名或模型 |
| 审查 | Auto 模式：用户级 `autoMode.model`（须满足审查门槛）；Git 审查与 PR 描述：辅助模型 |
| 辅助 | 用户级 `modelProviders.auxiliary` 或别名：标题、提交信息、WebFetch 提取、hook 判定的缺省 |
| 视觉 | 用户级 `modelProviders.vision`（设置页"视觉模型"，只列出生效图片设置为开的模型）：为不收图片的会话模型描述图片 |

视觉回退（`harness/vision-fallback.ts`，`providers/vision.ts`）：

1. 生效条件：用户选了视觉模型，它可用（在目录里、有凭据、生效的图片设置为开），且本次请求的会话模型生效的图片设置为关。图片会发往用户为此选择的服务商，所以没有缺省值，也不借用辅助模型或会话模型。
2. `context` 处理器（排在 Harness Kit 扩展的最前）在每次请求前取出对话里的图片（用户消息与工具结果，换模型后留在历史里的也算），按内容哈希（`sha256(mimeType, data)`）去重；没有描述的经辅助通道向视觉模型发一次请求（system 与提问在 `prompts/vision.ts`，提问说明图片来自用户附件还是哪个工具，带图片，至多 1,024 token），最多三个并行、每次请求至多新描述 16 张，其余这次以"稍后描述"的说明代替。
3. 请求副本里每张图片换成文字：描述以"由视觉模型 `<服务商/模型>` 描述，图片本身没有给你"开头；失败的写明原因并在本进程内不再请求。会话文件保留原图，切回能看图的模型时照常发送。
4. 描述写入分支条目 `piarc.imageDescription`（哈希、模型、文字），重开会话从分支恢复，不再请求。用量经辅助通道计入当前回合，用途 `vision`（用量页"图片描述"）。
5. 输入检查（`checkImageInput`）在会话模型不收图片但视觉回退可用时接受图片附件；请求出口的检查不变，因为替换之后请求里已经没有图片。`models/list` 的 `imageDescriptions` 让 composer 接受附件；切换预览的 `imagesDescribed` 给出目标模型将以描述收到的图片数（没有视觉模型时仍是 `imagesOmitted`）。

L2 `model-vision-fallback` 覆盖附件被接受、视觉模型收到图片、会话模型收到描述而没有图片、下一回合复用描述不再请求视觉模型；单测覆盖工具结果里的图片、去重、分支恢复、失败说明与单次上限。

## 8. Token 校准

`ContextUsageTracker.responded` 在每次回复结束时取服务商报告的输入（`input + cacheRead + cacheWrite`）与同一请求在 `context_with_system` 时的估算，与本会话上一次同模型请求相减，把两个增量交给 `TokenCalibration.observe`。差分抵消共有前缀与服务商的固定开销（整次请求相比会把它们算进比值，L2 的合成用量曾因此把比值推到上限）。估算增量不少于 1,000 token 才计入；换了模型、请求没有变长、压缩之后的第一次请求都不比较；比值先夹在 0.5–3，再按权重 0.3 并入滑动均值；满两个样本后 `ratio()` 才返回它，否则为 1。

- 用量与恢复预算：估算口径（还没有回复报告时）的各分类乘以比值；压缩后的重注入（H04）用同一估算计算余量，与压缩检查同一口径，否则恢复的内容会让下一次检查立即再次压缩。
- 压缩：`SessionCompaction.apply()` 在每次运行开始与每一步结束（`turn_end`）重新施加设置；比值大于 1 时取最后一条带报告的回复之后的消息估算 `tail`，预留增加 `ceil(tail × (比值 − 1))`。比值不大于 1 时阈值不变。
- 可观测：`models/list` 的 `harness.measuredTokens`（每 1,000 个估算 token 的报告 token 与样本数）。

比值只在 Agent Host 进程内存，进程重启后重新测量。

## 9. 切换

`previewSwitch` 在 ADR-0045/T48 的代价之外给出：

- `harnessChanges`：当前模型与目标模型的 `toolProfile`、`editFormat` 不同的项（切换后会话以目标的工具重开，Edit 格式变化另有 ADR-0146 的提醒）；
- `imagesOmitted`：对话里有图片而目标不收图片，且没有可用的视觉模型；
- `imagesDescribed`：对话里有图片、目标不收图片而视觉模型可用：将由视觉模型描述的不同图片数；
- `compactsFirst`：Pi 估算的当前上下文已达目标模型（按同一窗口设置与 `autoCompactWindow`）的压缩阈值。

跨模型的思考块、签名与调用 id 由 pi-ai 的 `transformMessages` 处理（另一模型的思考块丢弃，预览以 `dropsThinking` 提示）。

## 10. 可观测

- `models/list`：`CatalogModel.harness` = `identity`（`vendor`、`family`、`version`、`name`、`host`）+ `decisions`（`dimension`、`value`、`source`、`rule`、`validation`）+ `measuredTokens`；`CatalogModel.imageDescriptions` 标出图片以视觉模型的描述送达的模型。设置 Host 的目录不带用户设置，设置页据此显示"自动"的取值与规则说明。
- 设置页：模型表单顶部"识别为 …"；Edit 格式标签旁的信息图标写明规则与验证状态。
- 会话：分支条目 `piarc.modelHarness`（模型、身份、三项决定及来源与规则）在变化时追加；`piarc.imageDescription` 记录每张图片的描述；会话日志 `model harness: …` 与视觉模型的失败。

## 11. 让规则变成实测

1. 在 `scripts/harness-eval/` 用真实模型测量（Edit 格式用 `edit-bench.mjs --mode live`，按测试规范征得同意后运行）；
2. 报告写入 `docs/research/`，满足[自适应编辑调研](../../research/2026-12-adaptive-edit.md)第 6.2 节的改动条件；
3. 改规则的 `value` 或范围，`evidence` 改为 `{ validation: 'measured', source: '<报告路径>' }`；单测会核对报告存在。

新增维度：在 `Dimensions` 加类型、在 `resolveHarness` 写明它在优先级中的位置、在协议 `HarnessDimension` 加一项并 `npm run gen:protocol`、在 `harnessView` 输出、在本文第 3 节登记，并说明执行机制与测量方法。
