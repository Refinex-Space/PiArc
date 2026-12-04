# 原生媒体生成能力调查

调查基线为本地 `4ac89f73`（2026-12-04）。截图来自用户。历史聊天所用账户的授权和模型内部决策不可从截图还原。以下基线测量使用临时工作区、真实 Rust Core、实际 Agent Host 和回环严格 mock。没有使用个人账户。

## 从请求追到播放器

| 环节 | 基线证据 | 结论 |
|---|---|---|
| 工具声明 | 两次发送猫咪图片和五秒猫咪视频的中文请求，检查 OpenAI Chat Completions 请求体；均有 Read、Write、Edit，均缺少 GenerateImage、EditImage、GenerateVideo、EditVideo、image_generation | 默认会话缺少专用生成路径。在这种配置上更换系统提示无法产生真实图片或视频 |
| 模型目录 | `agent-host/src/providers/catalog.ts` 从 `model.input.includes('image')` 推导 vision | 输入图片的能力有记录，无法据此推导生成权限 |
| SDK | 锁定版 pi-ai 在 `openai-responses-shared.js` 调用原始事件回调。SDK 另有专用的 `openrouter-images` image API；PiArc 会话工具表没有将其暴露为原生生成工具 | SDK 内有扩展点，当前普通文本工具投影无法替代媒体适配器 |
| Browser / MCP 图片 | ADR-0093 要求二者展示。运行时 `items.ts` 的 browser 分支读取截图元数据，原 mcpToolCall 分支只填写工具、服务器和文本，普通 MCP result 只附 server/tool | 浏览器截图有会话 blob。旧文档中的 MCP 目标不能证明已落地 |
| 已有图片、视频和音频预览 | ADR-0136、`project-file-stream.ts`、`ReplyPlayer.tsx`。真实 Electron 测试解码 64×48 VP8 WebM，展开、Esc 退出并恢复按钮焦点 | 可复用内联播放器、Range、窗口资源释放及亮暗主题。既有播放器不生成媒体 |
| 远端工作与恢复 | ADR-0049 与 `interrupt_running_tasks` 把所有遗留 running 行改为 interrupted | 远端付费任务的专用语义见 [ADR-0140](../adr/0140-remote-media-job-recovery.md) |
| 认证、费用 | 模型与 MCP 的凭据已有 Core 保险箱。WebSearch 有单独授权的第三方出口。用量记录原有单位主要是模型 token / 货币 | 必须另存媒体服务商原始计费单位，区分预算预留与实收 |
| UI 参考 | 实际打开 Pasta UI 的公开演示，核对波浪点阵、浅色和暗色以及等待状态。示例本身有倒计时或演示进度 | 原创 Canvas 只驱动点的视觉效果；百分比来自服务商或已接收的字节。[参考演示](https://pastaui.com/docs/component/image-generation-loader) |

## 专用媒体服务与主模型

下表的“公开”指服务商发布了接口。可用性仍取决于具体模型、地区、账户、认证、授权素材、预算和本地适配器。聊天账户的套餐、API key 与同厂商产品的登录分别核验。

| 服务 | 官方能力与限制 | 本次选型 |
|---|---|---|
| OpenAI GPT Image | Images 可生图、编辑；Responses 的 image_generation 工具支持多轮和部分图像事件。分片数量不表示完成百分比，支持的参数随模型变化。[图像指南](https://developers.openai.com/api/docs/guides/image-generation) · [原生工具](https://developers.openai.com/api/docs/guides/tools-image-generation) | 候选直接适配器。没有据此声明 Codex 订阅授权 |
| Gemini Image | 面向所列图像模型，支持提示与图像组合及对话编辑，模型间参考素材与尺寸限制有别。[模型文档](https://ai.google.dev/gemini-api/docs/image-generation) | 候选直接适配器 |
| Google Veo | 文生视频、参考素材、延长按模型允许；长任务须查询原 operation。[文生视频](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/video/generate-videos-from-text) · [参考素材](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/video/generate-videos-from-references) · [延长](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/video/extend-videos) | 没有验证 Google Cloud 项目、地区或 IAM 权限 |
| 阿里云 Wan | Wan 2.7 有按操作区分的模型与端点。Wan 3.0 处于预览，模型、密钥和工作区端点必须同地区；受理后以已有 task_id 查询。Token Plan 有单独的套餐接入与授权说明。[Wan 3.0](https://www.alibabacloud.com/help/en/model-studio/wan3-video-generation-api-reference/) · [视频编辑](https://www.alibabacloud.com/help/en/model-studio/wan-video-editing-api-reference) · [Token Plan](https://docs.modelstudio.console.alibabacloud.com/en/model-studio/token-plan-video-generation) | 未把普通聊天套餐识别为 Wan 的生成授权 |
| Runway Developer API | `text_to_image`、`text_to_video`、`image_to_video`、`video_to_video` 和 `text_to_speech` 可以共用任务查询、结果取回和取消。用量单位为 credits。输入格式与大小因模型而异。[接口](https://docs.dev.runwayml.com/api/) · [输入](https://docs.dev.runwayml.com/assets/inputs/) · [计费](https://docs.dev.runwayml.com/guides/pricing/) | 选用专用 API Key 和独立的用户预算。图像使用 Gen-4 Image，视频生成使用 Gen-4.5，视频编辑使用 Aleph 2，旁白使用 Eleven Multilingual v2 的预设音色 |
| OpenAI Sora | 官方记录 API 在 2026-09-24 停止。[服务生命周期](https://help.openai.com/en/articles/20001152-what-to-know-about-the-sora-discontinuation) | 排除该端点 |
| Claude、DeepSeek、GLM、Qwen、Kimi、OpenRouter、自定义与本地聊天模型 | 主模型需能发送兼容的工具调用。视觉输入、推理或 OpenAI-compatible 协议均无法证明该模型具备生成能力 | 按主会话实际工具与媒体账户独立路由；每种实际账户需独立实测 |
| 已授权 MCP 工具 | 标准包含 image、audio、嵌入资源和资源链接。结构化结果的字段由具体工具定义，无通用的视频块、计费或取消承诺。[MCP Tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) | 不能根据一段工具返回的文本或任意 URL 认定已生成媒体 |

## 可复现证据

基线的 L2 输入、报告和本机截图位于 `tmp/evidence/native-media-audit/`、`tmp/evidence/native-media-preview-baseline/`。其中 `tool-baseline.json` 证明收到的请求形状。mock 的答复由测试指定，不能证明线上 GPT 一定回答字符画。已有媒体预览的定向 Vitest 为 5 个文件、21 个断言用例通过；原有 Electron 场景 `session-pane.e2e.ts -g 'images and diagrams in a real reply'` 在 macOS ARM64 开发构建通过。

能力状态、配置与验证限度见[使用说明](../product/media-generation.md)。

## 实现入口与支持范围

| 责任 | 实际入口与行为 |
|---|---|
| 工具发现、意图与路由 | `agent-host/src/harness/policy.ts` 在每次主回合开始时向 Core 查询可用操作。支付、素材读取和网络请求分别在 Core 核验。工具声明与输入约束在 `harness/media-generation.ts`，无服务时的说明在 `harness/prompts/system.ts`。主模型可以协调另一家媒体服务。普通聊天、显式要求 SVG、源码或字符画仍使用原有路径 |
| 图像、视频、语音 | `crates/piarc-core/src/tool_io/media/runway.rs` 以不同输入类型构建文生图、参考图编辑、文生视频、首帧生视频、视频编辑和文本转语音请求。模型、尺寸、时长、预设音色和参考文件在本地验证。密钥只从 Core 保险箱的 `media/runway` 读取。项目配置、账户名称或媒体理解能力均不能授予生成权限 |
| 预算、授权与回执 | `piarc-store/src/media_jobs.rs` 在一次数据库写入中检查滚动 24 小时额度、并发和磁盘预留。一次提交有稳定的会话、回合与调用身份；同一轮内结果未明的相同输入另有指纹约束。用户在原生确认中看到接收方、模型、文本、参考 ID 和估算 credits。用量报告单列服务商实收和未结算预留。删除会话不返还最近的预算 |
| 远端生命周期 | `media/worker.rs` 只用原任务 ID 轮询。服务商状态、生成比例、下载字节和终态分别存储。提交连接中断后结果未知时不自动 POST。下载失败可重取同一结果。工作区信任、会话归属和账户变化会影响恢复。完成通知进入现有后台提醒机制，默认不触发新的模型回合 |
| 原件、媒体引用与工程任务 | `media/artifact.rs`、`reference.rs`、`branches.rs` 和 `piarc-fs::DirectoryBinding` 实现校验、按哈希发布和分支可见性。图像复用现有受限解码器。MP4 检查容器、视频轨、尺寸、时长与媒体数据，MP3/WAV 检查帧或采样数据。原件与项目写权限独立。MediaArtifact 可以列出、核对或准备经过哈希校验的临时副本，普通工程工具负责随后的项目写入 |
| MCP | `agent-host/src/mcp/media-results.ts`、`runtime/mcp-media.ts` 和 Core 的 `media/import.rs` 归一化图片、音频、嵌入二进制资源及显式结构化的 artifacts。对有大小、类型和资源能力的同一 MCP server，可经其资源接口读取受支持的不透明链接。外部 HTTPS 或本机文件链接不直接作为已生成原件。传输使用 Core 创建的本地句柄，AHP 传票据和元数据。用户专属内容不发给会话模型 |
| 桌面预览 | `apps/desktop/src/main/core/media-generation.ts` 发放绑定到工作台窗口的临时预览地址。支持 GET、HEAD 与单字节区间；原件校验失败时拒绝发放，换页与释放时撤销。渲染进程复用 MediaTrigger、MediaViewer 及 ReplyPlayer，使用同一回复行承载点阵和最终媒体。预设旁白使用音频控件，音视频均由用户启动播放 |
| 扩展适配器 | 新服务需要定义自己的认证范围、支持操作、参数及上限、提交回执、查询与取消语义、可信下载、费用单位和严格的本地契约测试。只有可以验证授权和计费边界的操作才进入 `policy/tools`。不能把其他服务商的任务 ID 交给新账户查询 |

### 本版本的边界

- 单次生成交付一个原件。图片、旁白和视频的原件上限分别为 8、16 和 128 MiB。支付前按类型预留空间，同一时间最多四个活动生成任务。参考输入走服务商的内联 data URI 路径，更大的参考文件需要单独的上传适配。
- 可编辑的素材包括本会话已登记的原件和受支持的 MCP 媒体；可解码且符合参考大小限制的已发送图片附件也可列为参考。现有聊天模型的视觉输入策略仍适用于直接发送的图片。Fork 只继承当前可达且已完成的媒体。竖屏生成和编辑使用较窄的画幅，编辑任务从原件尺寸恢复比例。已完成产物中的音轨随原件保存，没有额外的自动配音或混音步骤。
- 只有 Runway Developer API 已接入。OpenAI Images / Responses、Gemini、Veo、Wan 的直接认证、部分图像流、视频延长和 Preview 模型均未宣称可用。未知生成进度显示阶段；原型中的蛇游戏没有进入工作台。真人声音克隆不在本版能力中。
- 真实付费账户没有单列预算，未创建在线图片、视频、语音或服务商账单。测试中的任务 ID、原件和 credits 全部来自隔离服务。线上模型对自然语言的选工具率、各地区账户权限、真实生成时延和提示词质量仍待有预算的实测。

### 本机验收材料

以下路径相对于仓库根目录。文件保存在本机忽略目录，正式提交不会包含这些截图、录屏和测试日志。

| 证据 | 内容 |
|---|---|
| [图像生成中](../../tmp/evidence/native-media-audit/desktop/image-generating-window.png) · [完成](../../tmp/evidence/native-media-audit/desktop/image-completed-window.png) | 同一会话行的点阵和可解码原件 |
| [视频生成中](../../tmp/evidence/native-media-audit/desktop/video-generating-window.png) · [完成](../../tmp/evidence/native-media-audit/desktop/video-completed-window.png) · [窄窗暗色](../../tmp/evidence/native-media-audit/desktop/video-narrow-dark.png) | 正文与输入框边界、播放器、右栏展开和换行 |
| [旁白生成中](../../tmp/evidence/native-media-audit/desktop/speech-generating-window.png) · [完成](../../tmp/evidence/native-media-audit/desktop/speech-completed-window.png) | 预设音色的异步请求与内联音频控件 |
| [真实桌面操作录屏](../../tmp/evidence/native-media-audit/desktop/media-workflow.mp4) | ego-browser 通过临时回环画面及指针转发操作隔离 Electron。录到点阵、原位替换、播放、展开和收回；测试结束时关闭转发 |
| [图片](../../tmp/evidence/native-media-audit/outputs/gradient.png) · [视频](../../tmp/evidence/native-media-audit/outputs/motion.mp4) · [音频](../../tmp/evidence/native-media-audit/outputs/tone.wav) | 通过 PiArc「保存原件」导出的测试数据，逐字节比对本地服务返回值。视频是可播放的测试运动图案，音频是测试音 |
| [L2 报告](../../tmp/evidence/native-media-audit/media-l2.json) · [点阵观测](../../tmp/evidence/native-media-audit/desktop/loader-observation.json) · [卡片几何](../../tmp/evidence/native-media-audit/desktop/video-geometry.json) | 工具请求、MCP/附件引用、采样期间的显示回调和像素变化，以及实际阅读列宽度 |

在 1200 × 800 CSS 像素的 Electron 窗口中，正文和输入框同为 516 px 宽，左缘位于 x=320。方图、横向视频、旁白分别为 240、352、336 px，三者的左缘均为 x=320。生成中和完成后分别核对宽度与高度。竖屏视频的预览宽度上限为 12 rem；参考视频编辑也要符合 9∶16 的几何断言。[旧布局的失败测量](../../tmp/evidence/native-media-audit/layout-red.log)。窄窗切换为暗色并启用减少动效后检查同一几何约束。帧观测是短时本机采样，长会话、多工作区并发和持续内存占用不是这项测量的结论。

### 验收过程中修正的测试外连

一次无障碍测试继承了 Git 测试环境，覆盖了媒体 HTTPS 夹具。它使用固定假密钥与合成提示词 `A kitten in the sun.` 向 Runway 正式 API 地址提交了一次请求，得到授权拒绝，未取得任务 ID 或原件。没有使用个人账户或个人密钥。修正后，持测试保险箱身份的 Core 在没有回环媒体端点时直接拒绝提交。测试下载的每一跳在解析域名前要求回环主机，解析后的地址也必须全部为回环地址。无障碍旅程显式继承媒体夹具。缺少夹具的纯本地回归先失败、再通过，回归过程不发送网络请求。

### 可量化的后续验收

获得明确账户授权和费用上限后，可分别做一次图片、五秒视频、首帧转视频及旁白生成，核对服务商账单、任务 ID、原件哈希和字幕以外的实际音轨。Windows 11 x64/ARM64 与 Intel Mac 应在原生安装包上核验导出对话框、音视频解码、定位、缩放、DPI 和系统读屏。四个并发长任务、多个工作区、长时间切换历史的资源压力应单列测量峰值内存、文件句柄、临时文件以及生成 POST 的次数。

### 已运行的专项

| 检查 | 结果 |
|---|---|
| macOS Apple Silicon 开发构建 | `npm run package:desktop -- --flavor development` 通过。开发形态的 Electron 加载真实 Core、Agent Host 与打包后的前端。[构建日志](../../tmp/evidence/native-media-audit/isolated-package.log) |
| 真实桌面工具调用 | 媒体生成、preload 和提示词预测共 32 项通过。使用假账户及两种聊天协议。覆盖生成和编辑、竖屏画幅、原件导出、将视频实际复制进项目、会话隔离、Fork、Rewind、重启续取、拒绝、限流、取消和下载重试。重启后对同一视频任务只有一次创建请求。[Electron 日志](../../tmp/evidence/native-media-audit/isolated-e2e.log) |
| MCP 桌面链路 | 独立的 MCP 用例通过。真实 stdio 工具返回图片和嵌入 MP4，聊天内分别解码到 112 px 和 128 px 的实际宽度，关闭页面再打开仍可解码。[MCP Electron 日志](../../tmp/evidence/native-media-audit/mcp-e2e.log) |
| 无障碍与动效 | 正式 T43 旅程通过。浅色、暗色下的生成中和完成状态共四份 axe 报告均为零项违规。开启减少动效后点阵像素稳定。短时采样同时记录显示回调、实际像素变化和画布宽度。[T43 日志](../../tmp/evidence/native-media-audit/isolated-a11y.log) · [axe 报告](../../tmp/evidence/native-media-a11y-final/axe) |
| 文件传输 | 本地 HTTPS 服务单次 GET 流式传输 12,586,091 字节的 MP4，落盘后 SHA-256 一致，本机该次传输及校验计时 62 ms。另查 GET/HEAD 和区间处理、窗际拒绝、篡改拒绝及撤销。该数值不用于估计公网生成时间。[大文件测试](../../tmp/evidence/native-media-audit/large-stream.log) · [预览与资源测试](../../tmp/evidence/native-media-audit/stream-tests.log) |
| 隔离账户 | 缺少本地端点的测试保险箱在网络请求之前被拒绝。测试传输在解析非回环目标之前失败。修正后的无障碍用例另断言提交的确到达本地服务。[初始失败](../../tmp/evidence/native-media-audit/test-egress-red.log) · [修复后](../../tmp/evidence/native-media-audit/test-egress-green.log) · [DNS 边界](../../tmp/evidence/native-media-audit/fixture-network.log) |
| 跨平台构建检查 | Windows x64 使用仓库既有的 MSVC 交叉 Clippy 配置通过，Intel macOS 的 NAPI/Core 交叉类型检查通过。这两项均未进行原生 GUI 验收。[Windows](../../tmp/evidence/native-media-audit/windows-current.log) · [Intel Mac](../../tmp/evidence/native-media-audit/intel-current.log) |

### 仓库质量门禁

最终 `npm run verify` 为 **14/16 通过**。通过项包含 TypeScript、ESLint、Core 开发与发布 API 快照、Vitest（3,762 通过、1 跳过）、Rust 格式与 Clippy、协议漂移和契约样本、cargo-deny、crate 依赖、设计令牌、i18n 和威胁覆盖。全量 L2 为 288 通过，4 个 Windows 专属场景在 macOS 跳过，222 项已启用能力均有覆盖。另行运行了 `piarc-web`、`piarc-fs`、`piarc-store`、`piarc-secrets` 和 `piarc-protocol` 的 crate 测试。[最终 verify 日志](../../tmp/evidence/native-media-audit/acceptance-verify.log) · [相关 crate 测试](../../tmp/evidence/native-media-audit/feature-crates.log)

- Prettier 报告的 64 个文件全部在本次改动范围之外。对基线提交中的样本执行相同检查也返回 1。本次变更的格式检查通过。[基线样本与清单](../../tmp/evidence/native-media-audit/preexisting-format.txt) · [变更文件格式结果](../../tmp/evidence/native-media-audit/changed-format.log)
- Rust 全仓测试的 `lifecycle::a_crash_during_a_foreground_subagent_leaves_the_call_interrupted` 在第 245 行期待工具内容包含 `Interrupted`，实际提供 `receiptLost` 和 `verifyWithUser`。在独立解包并构建的未修改 `4ac89f73` 上，单跑同一用例得到相同的失败。保留了原有断言。[基线复现](../../tmp/evidence/native-media-audit/baseline-recovery.log) · [工作区复现](../../tmp/evidence/native-media-audit/foreground-recovery.log)

### 长会话性能

在接电源、前台运行的 macOS Apple Silicon 开发包上执行 `npm run bench:t19 -- --output tmp/evidence/native-media-audit/transcript-bench`。流式会话没有记录到长任务，万条历史滚动为 59.98 FPS。五次千条冷加载最大 69.5 ms，五次缓存切换最大 31.9 ms。

流式渲染每帧工作时间 p99 为 **17.094 ms**，超过 T19 的 12 ms 上限，命令返回 1。本次工作开始前同机留下的 02:45 记录为 16.949 ms，也超过同一上限。两次测量相差 0.145 ms，这组观测不足以把差值归因于媒体功能。保留原预算。T19 的工作负载测常规长对话，媒体点阵和传输的专项数据单独记录。[本次原始数据](../../tmp/evidence/native-media-audit/transcript-bench/t19.bench.ts-real-Core-transcript-budgets/timings.json) · [改动前同机记录](../../tmp/evidence/T19/bench/t19.bench.ts-real-Core-transcript-budgets/timings.json) · [预算判定](../../tmp/evidence/native-media-audit/transcript-bench.log)
