# 订阅认证和媒体路由调查

2026-12-04，PiArc 基线 `7965b43a`。对照本地只读的 Codex `bda8fc3`、OpenCode `fc18f0a280`、Pi `b4afdddf4` 及发布版 pi-ai。采用 [reference 的使用边界](REFERENCES.md)；仅对照行为。下文“上游实测”均有测试者归属。

## 当前连接到底授权了什么

| 连接和证据 | 支持范围与费用 | PiArc 应如何处理 |
|---|---|---|
| `openai` + OAuth，Pi 的 `providers/openai` → `auth/oauth/openai-chatgpt`。设置窗口这一行的默认副标题正是 “Sign in with ChatGPT” | Token Sharing 用安装身份、用户同意和与资源绑定的 token 调用准入的 Responses 模型。可处理模型支持的图像输入和本地函数调用，官方预览把 image generation 列入不支持工具。合格请求用套餐额度或适用 credits。[官方限制](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) · [账户与管理员权限](https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites) | 订阅生图为 unsupported。保留用同一个聊天模型调用本地获准媒体工具的能力。 |
| `openai-codex` + OAuth，Pi 的 `providers/openai-codex` → `auth/oauth/openai-codex`。PiArc 快速设置的 OpenAI 登录指向这个 provider | 传统 Codex 登录有单独的刷新流程与账户 ID。Codex 和 OpenCode 使用其各自的客户端设置；公开资料未确认 PiArc 这一客户端与当前账户获准使用相同的图像后端。开源许可证授予源码使用权，服务准入另受账户和服务条款约束。[第三方授权流程](https://developers.openai.com/siwc/token-sharing-open-source) · [服务条款](https://openai.com/policies/services-agreement/) | 账户权限 unknown，保持关闭。需要服务方确认第三方客户端身份、许可的操作、计费与作用域。无须为调查重新登录。 |
| `openai` + API key | 平台的 Images 有生成、编辑操作；Responses 的托管图像工具另有事件协议。计入 API 项目，可用性受模型、组织和项目权限影响。[Images](https://developers.openai.com/api/docs/guides/image-generation) · [Responses 工具](https://developers.openai.com/api/docs/guides/tools-image-generation) | 已实现独立 Images 和 Speech 适配；自动选择可以使用现有平台 API 密钥，提交前明确 API 费用。OAuth 条目不能授权这条路径。 |
| 自定义 Gateway + API key | ADR-0032、0083 将已存密钥绑定到确切 base URL 和聊天协议。一个模型列表不足以区分图像输入、图像输出、编辑或异步视频。真实价格取决于网关。 | 媒体操作需要独立声明。核对同一连接和端点的绑定；更改接收地址应使旧授权失效。 |
| Runway Developer / MCP | 现有 Runway 原生适配器处理图像、视频、编辑及预设配音，计 Runway credits。MCP 的权限、工具、收费、可取消性由具体服务定义。 | 复用已有 Runway 预算和任务恢复，MCP 沿用单个工具的真实声明和审批。模型看到可读图片或服务返回 URL 都不足以推断生成能力。 |

PiArc 的设置 Host 通过 `ModelRuntime.login` 和 `CoreCredentialStore` 保存凭据。在用的 OAuth 账户有独立于显示名的身份，刷新由 Pi 在 Core 凭据锁内完成。其它账号、外部应用的 token 文件、套餐名称和“测试连接”的短对话不参与媒体认证。基线的 `offered_media_tools` 仅看 Runway key 和预算，`media_settings` 中的布尔值是 Runway 协议实现清单，不能表示当前账户可执行。

## 三个上游的证据

- **Codex**。本地 `codex-rs/ext/image-generation/src/extension.rs` 依据宿主配置和 provider 认证族决定是否贡献工具，支持直接或延迟暴露。backend 从当前 provider 和认证上下文建立 ImagesClient，客户端分开提交 generation 与 edit。tool 发送 Begin/End 事件，artifact 按宿主存储规则保留图像。Codex 的技能描述调用已安装工具；技能文件本身没有授予认证范围，也不承诺任意第三方都可以使用。[官方扩展](https://github.com/openai/codex/tree/main/codex-rs/ext/image-generation) · [客户端](https://github.com/openai/codex/blob/main/codex-rs/codex-api/src/endpoint/images.rs) · [历史技能](https://github.com/openai/skills/blob/main/skills/.system/imagegen/SKILL.md)
- **OpenCode**。两个 PR 均已在 2026-10-29 合并。#60085 作者记录了用其 Codex 登录成功生成和编辑图片，也记录了编辑上传格式不兼容。#60258 将图像工具设为存在可用图像模型时默认开放。v2.2.2 称为 `experimental_image_generate`，本地较新的 `packages/core/src/tool/plugin/image-generate.ts` 使用 `generate_image`，监听模型目录变化，按参考图筛选输入能力并输出任务和附件。OpenAI 插件优先应用实际套餐模型清单，之后才使用后备筛选。#64653 记录过用户的模型可见性问题。其成功账户、模型筛选和费用显示不构成 PiArc 账户的授权证明。[v2.2.2](https://opencode.ai/changelog/v2.2.2) · [订阅路径](https://github.com/anomalyco/opencode/pull/60085) · [工具开放](https://github.com/anomalyco/opencode/pull/60258) · [用户反馈](https://github.com/anomalyco/opencode/issues/64653)
- **Pi SDK**。锁定的 1.5.2 已提供 `ImageModel`、`getModelsOfType('image')`、`Models.generateImages`、独立 images 适配器和现有认证解析。错误可以通过 `AssistantImages.stopReason` 返回。自带图像实现为 OpenRouter；`openai` 和 `openai-codex` 的 provider 定义没有为该认证注册图像实现。调查时 npm latest 为 **1.8.0**，其 OpenRouter 注册区分 Chat Images 和 Images；复核发布包及 main `203feefb` 的 Codex provider 仍为 Responses。直接使用 SDK 的图像函数会把外连与图像字节交付放到 Agent Host，绕开现有 Core 媒体出口和原件落盘控制。沿用 typed model 的设计，在原 Core 适配点扩展更合适。整体升级涉及事件投影、队列、上下文压缩和 golden 验收；当前没有为这个需求升级的依据。[1.5.2 源码](https://github.com/earendil-works/pi/tree/v1.5.2/packages/ai) · [1.8.0 发布包](https://www.npmjs.com/package/@earendil-works/pi-ai/v/1.8.0) · [上游调用契约](https://github.com/earendil-works/pi/blob/main/packages/ai/README.md)
- **Pi 社区扩展**。crazygit 报告复用 Codex Images 流程，提供本机参考图片审批；jvm 的原仓库已归档并迁移，使用 Codex Responses；Jon-Vii 也使用 Codex Responses 并额外提供本地工作室。这几条路径的协议、文件存储和组件生命周期各异。可用性、额度、身份和长期维护由服务方与扩展分别决定。PiArc 没有安装扩展或读取其认证文件。[crazygit](https://github.com/crazygit/pi-codex-image-gen) · [jvm](https://github.com/jvm/pi-codex-image-gen) · [Jon-Vii](https://github.com/Jon-Vii/pi-imagegen)
- **API 网关**。CLIProxyAPI 的 OpenAI handler 分别实现图像生成、编辑、视频创建、状态和内容；同一入口可以有多种后端。其源码同时存在 videos 和 videos/generations 等不同契约，视频的请求 ID、查询、返回 URL/内容处理均须逐适配器核对。仅参考公开线协议。PiArc 不继承该项目的上游登录、账户轮换或模型别名。不能以一个网关支持视频推断其它兼容网关也支持。OpenAI 官方的 Sora API 于 2026-09-24 结束服务。[网关图像端点](https://github.com/router-for-me/CLIProxyAPI/blob/main/sdk/api/handlers/openai/openai_images_handlers.go) · [视频端点](https://github.com/router-for-me/CLIProxyAPI/blob/main/sdk/api/handlers/openai/openai_videos_handlers.go) · [Sora 服务公告](https://help.openai.com/en/articles/20001152-what-to-know-about-the-sora-discontinuation)

## 路由决定与验收边界

能力的身份由连接、实际认证方式、协议、获准端点、具体操作与模型组成。设置页可以说明适配器与已授权操作；每回合工具注册还应取交集，包括工作区信任、模式、deny 规则、素材权限和预算。服务商最终判定账户权限。缺少配置、未知、明确不支持、明确拒绝、暂不可用和有支持证据分别呈现。一次 429 或网络失败不应被永久记录为不支持。

优先考虑当前连接的已准入操作、获准订阅、其它已授权网关、专用服务以及有明确能力的 MCP。该顺序用于提交前选择。支付路径、接收者和素材在本机确认时固定。服务端明确拒绝、限流、内容拒绝或提交结果不明即停在原尝试；轮询与下载绑定原授权和回执。距离上一次请求的时间、试探性的付费 POST 和工具名猜测均不能充当能力探测。

真实账户验收数为 0。没有获得指定的测试账户与单列预算，没有向 OpenAI、网关或 Runway 发出生成请求。OpenCode PR 作者的账户属于上游证据，PiArc 的离线测试独立计数。现有 Runway 专项的实际测量见[原生媒体报告](native-media-generation.md)。变更基线的决定和启用条件见 [ADR-0142](../adr/0142-connection-media-authorization.md)。

## OpenCode Rune 实机对照

维护者在 Rune 登录后发送“画一个可爱的小猫”，截图显示 GPT-6.2 Sol、工具活动、读取会话图片和可查看的猫咪原件。同期 PiArc 的 GPT-6.1 Sol 会话反馈当前没有图像工具，回复里出现字符画。这组观测建立了两个产品在该账户上的体验差距。Rune 页头显示的美元数字属于该界面，未取得服务商账单。调查只读了应用包中的版本元数据，桌面为 `0.0.0-dev-533`，随包 CLI 为 `0.0.0-dev-1394`。以下代码对照固定在 Rune `eb3dc4be` 与 OpenCode `fc18f0a280`，二者均未作为生产依赖安装。截图本身没有显示具体 OAuth method、最终图片模型 ID 或返回视频与旁白的凭据。

| 从操作到原件 | 源码中的职责 | 对 PiArc 的决定 |
|---|---|---|
| 桌面连接 | Rune 查找或准备 `opencode-cli`，连接服务或启动 `opencode serve --service`。连接页通过 OpenCode Server 的 integration 和 credential 元数据呈现登录方式、账号状态。 | 展示真实连接类型，把 provider、模型和可执行操作交给同一个 Harness。复用已有凭据，不读 Rune 的用户数据。[CLI 解析](https://github.com/anomalyco/opencode-rune/blob/eb3dc4be/apps/desktop/src/workspace/servers/sidecar/cli.rs) · [服务生命周期](https://github.com/anomalyco/opencode-rune/blob/eb3dc4be/apps/desktop/src/workspace/servers/sidecar/service.rs) · [连接元数据](https://github.com/anomalyco/opencode-rune/blob/eb3dc4be/crates/opencode-kit/src/integration.rs) |
| 说一句话即可生图 | 服务端筛选已连接且类型为 image 的模型，目录变化时更新工具。图生图另查输入能力。`generate_image` 经独立图片请求执行，将结果保存，并告诉模型可以通过 Read 查看原件。Rune 在折叠工具组中按调用 ID 收集可展示图片。截图中的 Read 与这条路径吻合。 | 媒体和聊天独立选型，每回合传实际模型、来源、操作与计费信息。PiArc 的产物继续由 Core 确认格式、落盘和投影。[工具实现](https://github.com/anomalyco/opencode/blob/fc18f0a280/packages/core/src/tool/plugin/image-generate.ts) · [Rune 附件展示](https://github.com/anomalyco/opencode-rune/blob/eb3dc4be/crates/session-view/src/timeline/attachments.rs) |
| Codex 登录 | OpenCode 的 provider 插件区分登录方式。传统登录使用自身客户端标识、账户上下文及套餐模型清单。没有清单时，其后备逻辑只放行明确的图像模型。OpenCode 的套餐清单来源是 models.dev，公开资料中未找到它授予 PiArc Token Sharing 图像访问的条款。 | 保留 Token Sharing 的官方限制和传统 Codex 的未知权限。对于官方 API key，可直接提供图像、编辑和预设语音，首次实际提交在现有确认中授权。该路径明确按 OpenAI API 账户计费。[provider](https://github.com/anomalyco/opencode/blob/fc18f0a280/packages/core/src/plugin/provider/openai.ts) · [模型清单](https://github.com/anomalyco/opencode/blob/fc18f0a280/packages/core/src/plugin/provider/openai-subscription-models.ts) |
| 视频、语音 | `generate_video` 只在有 video 类型模型时注册，服务端有持久任务与 blob 内容接口。Rune 的媒体客户端支持授权下载与本地播放。OpenCode 另有实时语音会话，Hex 提供本地听写。未在该版本的 stateless generate 契约中找到生成独立 TTS 文件的操作。 | 文生视频、首帧生视频、视频剪辑、实时语音、听写和 TTS 各自登记能力。PiArc 支持声明了协议的网关与 Runway，语音原件可通过公开的 Speech API 生成。[视频工具](https://github.com/anomalyco/opencode/blob/fc18f0a280/packages/core/src/tool/plugin/video-generate.ts) · [服务端生成契约](https://github.com/anomalyco/opencode/blob/fc18f0a280/packages/protocol/src/groups/generate.ts) · [实时语音](https://github.com/anomalyco/opencode/blob/fc18f0a280/packages/protocol/src/groups/voice.ts) · [Rune 媒体传输](https://github.com/anomalyco/opencode-rune/blob/eb3dc4be/crates/opencode-kit/src/client/media.rs) · [OpenAI Speech](https://developers.openai.com/api/docs/guides/text-to-speech) |

### 两种外部运行时方案的取舍

Rune 的 MIT 许可允许在履行版权和许可声明义务的条件下使用其代码。用户在 Rune 的实测和 OpenCode PR 的实测可以作为该产品可用的证据。第三方服务的账户授权由该服务决定。本阶段采用独立实现。[Rune 许可](https://github.com/anomalyco/opencode-rune/blob/eb3dc4be/LICENSE)

OpenCode 的配对链接可兑换服务端的会话密码。其生成 API 支持按 provider 和模型生成或查询，原始 `Model.Ref` 没有绑定具体 credential ID 的字段。让用户把可访问整个 OpenCode 服务的会话密码交给 PiArc，将扩大凭据和接收方范围，且不能向用户保证只会用到刚才在 Rune 使用的那份订阅。本次决定不把配对作为默认媒体登录。[配对实现](https://github.com/anomalyco/opencode-rune/blob/eb3dc4be/crates/opencode-kit/src/pairing.rs) · [模型引用](https://github.com/anomalyco/opencode/blob/fc18f0a280/packages/schema/src/model.ts)

官方 Codex App Server 文档支持实验性外部令牌登录，前提是宿主掌管用户认证生命周期。OpenAI 为第三方 Token Sharing 给出的 App Server 集成依然使用 Responses 的既有授权范围。App Server 提供图像生成事件；已核对的公开协议没有可带着 PiArc 的单次批准直接调用图像工具的独立 RPC。用完整代理回合替代它需要证明可限制工具、文件、代理出口、重试和持久身份，并验证受支持的认证路径。当前决定保留现有进程边界。没有向额外进程传递任何用户令牌。[App Server 认证](https://learn.chatgpt.com/docs/app-server) · [Token Sharing 的 App Server 配置](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server) · [OpenAI 对第三方开发者的回复](https://community.openai.com/t/codex-login-on-3rd-party-apps/1404507/2)

## 本次落地与验证

开发构建保留原有的 GenerateImage、EditImage、GenerateVideo、EditVideo、GenerateSpeech 和 MediaArtifact。工具声明现在只暴露当前回合实际获准的操作，并附上选定服务、模型与计费归属。首轮按 Pi 的当前模型选择连接。官方平台 API key 的默认图像和语音协议已知，自动选择可以直接使用；兼容网关一次声明模型、基础地址和可用的参考输入。显式选择的订阅或 MCP 来源只参与其相应的原生工具选择。缺少订阅能力时，Harness 获得当前限制并要求给出准确的配置说明。线上模型是否百分之百遵循有关字符画的指引，本次没有测试。

| 验收对象 | 方法和结果 |
|---|---|
| Token Sharing、传统 OAuth、官方 API key | Core 测试使用隔离保险箱分别写入两种模拟 OAuth 以及平台 key。检查登录类型、不支持和未知状态、API 自动提供的三项操作、订阅专用模式排除付费 API。更改端点或凭据版本后旧网关授权失效。SDK 的双 Host 刷新测试验证同一即将过期的 token 只刷新一次。没有使用这些模拟凭据测试真实 OpenAI 服务器。 |
| 同一网关 Chat + Image / Video / Speech | 严格聊天 mock 和本地媒体服务共享地址和同一把假密钥。生产 Electron 从连接设置进入，真实工具调用前源站收到零次提交，本机确认后得到可解码图片、视频和旁白。另测聊天和媒体使用不同基础地址，实际内容请求带原连接授权，后续重定向去掉密钥。 |
| 跨模型编排、编辑和历史 | 文本聊天模型通过 OpenAI-compatible 或 Anthropic 协议驱动获准媒体适配器。覆盖首轮当前连接、生图、编辑、首帧生视频、Runway 视频编辑、MCP 原件、Fork、Rewind、播放器与本机导出。网关视频重启后查询同一 ID，只收到一次创建请求。线上 DeepSeek、Claude 账号未实测。 |
| 拒绝、费用和恢复 | 同时配置 Runway 与网关，网关返回 403 后仅网关收到一次生成 POST。覆盖限流、拒绝、取消、投递不明、结果取回重试与账本的调用去重。网关费用未知时只记 API 尝试次数，不消耗 Runway 预算。按授权和模型保存最近 24 小时的观察；暂不可用与不支持分别显示，不探测性发出付费请求。 |
| 本机验证 | macOS ARM64 开发打包、TypeScript、变更文件 ESLint、Rust 定向 Clippy、协议生成漂移、契约样本清单、i18n、设计令牌与提示词原创性检查通过。两组 Electron L4 合计 17 项通过，含 6 项新增路由验收。使用 ego-browser 实际操作隔离的桌面设置，并在窄窗检查溢出。真实账户验收仍为 Rune 上维护者报告的图片成功；PiArc 真实付费或订阅账户为零。未运行 Windows/Intel Mac GUI 或仓库全量 verify。 |
| 全量契约的基线问题 | `cargo test -p piarc-protocol --test contracts` 的有效样本往返检查在 `session/automationExecute/sample.json` 失败。独立解包未修改的 `7965b43a`，离线运行同一断言也失败。没有修改该自动化样本或断言。 |

本机证据保存在仓库的忽略目录。[Electron 测试日志](../../tmp/evidence/subscription-media/desktop-tests.log) · [设置截图](../../tmp/evidence/subscription-media/gateway-settings.png) · [窄窗截图](../../tmp/evidence/subscription-media/gateway-narrow.png) · [基线契约复现](../../tmp/evidence/subscription-media/baseline-contracts.log)
