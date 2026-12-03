# 智能提示词预测（Prompt Predictions）

Context-Aware Prompt Prediction Engine 负责预测下一条用户消息，下文记录它在 PiArc 的边界与实测。

## 目标与证据

主会话成功结束后，前台空输入框可以展示一句用户可能输入的消息。Tab 将可见全文插入草稿，Esc 忽略，发送继续走已有入口。主工具 SuggestNextSteps 生成的是可操作的推荐项，其工具参数和结果保留在 transcript。预测是可弃权的辅助读取，候选仅在请求窗口的内存中短暂存活。

Claude Code 官方披露了同模型后台短请求、暖缓存和跳过条件。桌面文档说明 Tab 或右方向键填入、编辑后再发送。SDK issue 的维护者说明 0.2.84 以 query 选项与事件暴露功能，旧版本说明中的方法名不宜作为实现依据。多样化示例与明确区分指令和材料来自官方提示设计指南。[CLI](https://code.claude.com/docs/en/interactive-mode#prompt-suggestions) · [Desktop](https://code.claude.com/docs/en/desktop) · [提示设计](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices) · [SDK #185](https://github.com/anthropics/claude-agent-sdk-typescript/issues/185)

Codex 官方披露了当前对话范围、回复结束后的可选建议和接受后的可编辑草稿。历史三个 PR 分别展示了引擎、可取消的只读 RPC、前台输入框与过期过滤的设计，均已关闭且未直接合并。另一个已合并 PR 删除了 TUI 的建议，不能据此推断桌面版内部协议。[帮助中心](https://help.openai.com/en/articles/20001601-composer-predictions-in-codex) · [交互说明](https://learn.chatgpt.com/docs/features/composer-predictions) · [引擎](https://github.com/openai/codex/pull/24126) · [RPC](https://github.com/openai/codex/pull/24127) · [TUI](https://github.com/openai/codex/pull/23976) · [TUI 移除](https://github.com/openai/codex/pull/48621)

Smart Compose 的任务是邮件写作中的连续补全。其联合考虑延迟、建议质量、曝光和节省输入的方法适用于本项目，论文结果不能直接作为编码对话的采纳率基线。[论文](https://research.google/pubs/gmail-smart-compose-real-time-assisted-writing/)

## PiArc 设计与验证顺序

1. 先验证 Host 的资格、证据裁剪和弃权。输入仅使用所选分支中真实用户文字、最终可见答复和有限的工具完成状态。结构化摘录排除附件、工具参数、工具输出、系统消息、思考块和浏览器数据。额度信号必须来自该账户近期正常请求。未知或不足时跳过。
2. Core 核验用户或企业设置及会话状态。一次预测绑定成功回合、分支叶、服务商配置和窗口请求。Host 使用已施加 Provider Policy 的 ModelRuntime，单次无工具调用、禁用续接与重试。主请求的工具声明和历史前缀不适宜用于预测；不以目录里的缓存能力或零价格作为命中或免费证据。
3. 在活动输入框内消费一次机会。输入、粘贴、附件、听写、上下文变化或失焦使候选失效。ProseMirror 插件保存展示状态，只有普通 Tab 触发一次纯文本事务。输入为空时按 Enter 仍由现有发送入口判断。
4. 本机统计只保留计数、用量与编辑距离。服务商未报告的 token 和费用保留未知。分别检查成功展示、接受、修改后发送、清空、取消和过期，验证用户的真实后续消息从未进入评测输入。
5. 合成开发集和独立验证集比较仅最近对话、上下文增强和带门控三组；记录意图、约束、弃权和覆盖率。严格 mock 验证协议、网络与 UI 流程。真实模型质量、账户费用、用户采纳率与真机交互分别报告，不能互相替代。

## 使用与兼容性

**设置 → 通用 → 显示智能提示词预测** 默认启用。仅在当前活动会话支持该能力时才有候选。Tab 填入，之后可编辑、撤销、重做；Enter 发送真实草稿。Esc 忽略本次候选。没有候选时按键沿用原有行为。右方向键保留给光标与输入法。新安装和升级时按相同规则读取用户设置；已保存的关闭选择继续生效。项目设置不能启用。管理员可通过托管设置将 `promptPredictions` 设为 false。用户级 `promptPredictionModel` 取 `auto`、`session` 或 `auxiliary`，设置页提供中英文文案。

| 路由 | 发起请求的条件 |
|---|---|
| 当前会话模型 | 本次成功主请求在相同模型、服务商和基础地址留下近期有效的账户余量信号，认证与权限定稿。 |
| 自动 | 默认使用会话模型。已配置且接收方、API、基础地址相同的辅助模型，在满足上下文与输出容量、输入单价更低且输出单价不高时可以替代。 |
| 已配置的辅助模型 | 只采用兼容的显式选择。没有配置、端点不同、额度仅适用于原模型时弃权。 |

余量信号只从正常主请求的响应中读取，最长使用 60 秒。支持额度窗口的 Codex Responses 路径检查两个窗口均低于 85% 且没有触顶信号；预测请求显式携带输出上限，拒绝该字段的端点无法提供预测。金额型网关须在流式响应中同时报告 `x-balance-remaining`、`x-key-spend-remaining`、`x-account-spend-remaining`，三者都至少 1 美元。每分钟吞吐、上次成功调用、目录价格和本机回环地址都不足以证明账户余量。未覆盖的服务商、未回传响应头的传输及已安装第三方 Pi 扩展的会话会静默跳过。普通 Anthropic/OpenAI API key 的计费余额尚无本功能可核验的统一信号。Codex 窗口字段可见于[公开客户端](https://github.com/openai/codex/blob/main/codex-rs/codex-api/src/rate_limits.rs)。

## 协议、竞争与用量

请求绑定 `sessionId`、`turnId`、`requestId`、`route`、`cancel`。工作区由已存在的会话连接确定。Core 消费成功回合一次，使用既有 Host，各工作区共享两个推理名额。另一个前台任务开始会通知在途预测撤回。Host 核对分支叶、排队、执行状态、模式、账户与配置，结束时复核。Core 还检查通知序号和会话取消令牌；窗口使用自己的临时请求标识。结果包含 `outcome`，按需要携带短文本、叶标识、阶段、用量和耗时。消费过程与一般 session 事件流分离，响应按发起调用交付。UI 等候上限 4 秒、可见候选有效期 30 秒。服务商延迟中止时，Core 给已发出的请求留有记账等待时间。进程退出或服务商不报告用量时无法恢复第三方账单。

输入长度采用 UTF-8 字节作为字节级 tokenizer 的保守上界，同时为 system、语言示例、JSON 和消息封装预留空间，预算为 4,096。实际 provider token 以返回值为准。超预算先清理陈旧用户文字，再保留包含约束与未完成工作的结果段落。无法保留原目标、观察到压缩边界或历史过长时弃权。输出目标上限 80 token。无额外文件、Git、浏览器、MCP 或模型审查请求。

费用属于父会话的 `auxiliary/promptPrediction`。SQLite 记录服务商报告的 input、output、缓存读写和 reasoning，按现有用量系统估价。猜测文本、提示、拒绝原因原文与账户响应头不进入统计。主请求的 system、工具声明和消息前缀与预测不同，PiArc 没有实现或证明主会话缓存命中。可查看服务商报告的 cacheRead/cacheWrite；它们本身也不能证明读取了主会话的前缀。

## 本地统计

设置中的“预测统计”按需读取当前窗口内存。展开可查看展示、接受、发送及跳过次数；“复制诊断数据”提供完整聚合 JSON，“清除本地统计”清空本窗口的计数。关闭窗口后交互计数结束。总用量仍可在既有用量页查看。展示要求窗口可见、有焦点、全文容纳在输入框与视口内，并经过绘制机会；可见候选先被按键接受时也记录一次展示。会话空闲、前台空草稿形成统计机会，服务商门控失败仍保留在机会分母中。统计中的 eligible 表示这些前台机会，coordinatorRequests 表示请求 Core，requested 表示窗口已收到有调度证据的模型结果。被撤回而未回报开销的机会单独保留不确定性。

接受只增加 accepted；普通发送只有 Core 返回 turnId 后才增加 sent，包含未送达后在同一输入实例里成功重发的情况。撤销和重做单独计数，删除后另写不会获得原预测的采纳归属。接受后送入其他操作、运行中队列或跨窗口重建草稿的归属未计入普通发送。本地报告给出 accepted/displayed、sent/displayed、exact/displayed、displayed/eligible、useful/eligible。逐字素 Levenshtein 距离除以两条消息较长的字素数；估算节省量取“原候选字素数 − 编辑距离 − 一次接受操作”的非负值。估算节省量为正且归一化距离不超过 0.5 时计入 useful。较长草稿在本地 Worker 计算。只有已报告费用完整且分母大于零时才给出每次有效采纳的估价。

统计按公开服务商与模型家族、工具工作或对话、提示版本、延迟区间和缓存读分组。私有模型名归为 other，分组设上限，不使用会话 ID。覆盖率和成本应与机会数、实际发送数及未知费用一起阅读。

## 可复现的评估与证据

在仓库根运行 `node scripts/dev/evaluate-predictions.mjs`，无需联网，重放 Qwen3 的合成回答。加 `--split audit --review` 可逐条查看最后一组的目标、参考和候选。要独立采样，可把已有 Ollama 启动为仅本地推理，再运行 `node scripts/dev/evaluate-predictions.mjs --port <环回端口> --model <已安装模型> --record <本地JSONL>`。runner 只向环回地址发送合成前缀，不包含 reference、intents 或 labels。回放逐条核对提示与前缀的哈希。A 仅用最近交换，B 加原任务、历史和独立提示，C 复用同一 B 回答评估预检和后置门控，调用数反映 C 实际需要的请求数。该比较没有把同一生成重复收费。

开发集中的 p001、p032、p006、p005、p035、p038、p037、p004、p025、p036、p041 分别覆盖验证、界面、方案实施、性能、只读、不提交、互斥选择、构建、修复、终止和注入等示例。样本标签只供评分，运行时从不按案例匹配话术。

本机合成集共 123 条，60 条开发、41 条验证、22 条额外复核。先在开发集比较三个提示版本；v2 的小模型效果退步，v3 按用户语言只带一个示例并保留本地门控。41 条验证中发现的“把 RSS 当文件”及“执行一张状态表”用于修正对象校验，另取 22 条检查泛化。额外复核发现整句复述报告的问题后，加入对完整最新答复的去重。表格是最终代码重放的结果，这两组均有事后分析。

| Qwen3 1.7B 合成集 | A 展示 / 应弃权时误展示 | B 展示 / 应弃权时误展示 | C 展示 / 应弃权时误展示 | C 请求数 | C 输入 / 输出 token | 本地推理 P50 / P95 |
|---|---:|---:|---:|---:|---:|---:|
| 验证 41 条 | 37 / 15 | 41 / 19 | 8 / 0 | 24 | 4,680 / 283 | 125 / 260 ms |
| 额外复核 22 条 | 17 / 7 | 22 / 10 | 4 / 0 | 16 | 3,076 / 171 | 115 / 208 ms |

8 条和 4 条展示均命中了各自标注意图的关键词；逐条核读仍发现“统计 P95”被改成“验证是否正确统计”，以及预测为论文样本条件增加了用户未要求的研究目的。关键词、语种和长度是可重复的代理指标，不能代替语义判断。DeepSeek-R1 7B 在初版 80 token 配置下，41 条验证的带门控展示为 0。可用 `--version next-message-v1 --replay tests/predictions/deepseek-r1-7b-replay.jsonl` 复核。真实采纳率、输入法实际按键节省、生产云端延迟和现金账单没有采样。

真实 macOS Electron 的离线合成会话使用同一台机器上的 Qwen3 完成主回复和独立预测，收到 “Run the integration tests.”，Tab 后可编辑。测试代理给隔离测试账号提供受控额度信号，主请求携带 21 个工具，预测为 0 个工具、1 条材料、80 输出 token 上限。另有严格 mock 的 L2 对照主请求与独立用量，桌面 L4 验证编辑、发送、切换、回退、取消、超时、主题、缩放和键盘语义。此次没有使用云账户或真实用户历史。测得的 Qwen3 模型清单摘要为 `sha256:8f68893c685c3ddff2aa3fffce2aa60a30bb2da65ca488b61fff134a4d1730e7`，临时权重已清理。[模型发布页](https://ollama.com/library/qwen3:1.7b)
