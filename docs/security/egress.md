# 外连与遥测

PiArc 没有遥测：没有上报代码，也没有遥测开关（架构第 10.5 节"遥测默认关闭"由此成立）。会话内容只发往用户配置的模型服务商与 MCP server；其余外连要么由用户的明确操作发起，要么已关闭。本页逐项列出 PiArc 及其组件可能发起的外连，以及测试怎样证明一次完整的 mock 会话里没有别的连接（T45-A09）。

## 1. 测试

| 测试 | 观察点 | 结论 |
|---|---|---|
| `crates/piarc-testkit/tests/egress.rs` 的 `thr04_a_whole_mock_session_connects_only_to_the_model_provider` | Agent Host 按应用中的方式运行（不设 `PI_OFFLINE`），包装模块订阅 Node 的 `diagnostics_channel`（`net.client.socket`、undici 的 `client:connected`、`http.client.request.start`），把每个连接写进 `<数据目录>/agent-host/egress.jsonl`；会话做一个回合：Bash 命令、stdio MCP server 的工具调用、回复 | 全部连接都指向 mock 服务商（127.0.0.1） |
| `apps/desktop/e2e/t45-egress.e2e.ts` 的 `THR-04 a whole mock session makes no outbound connection from Electron` | 全新用户数据目录，带 `--log-net-log` 启动；打开工作区、建会话跑一个回合、打开设置窗口的四个页面；Chromium 的 net log（主进程与渲染进程的请求、Chromium 自己的后台请求）与主进程 Node 层的连接；用一次经 Electron `net` 到 mock 服务商的环回请求证明 net log 能记录请求 | 只有环回目标；macOS 上没有拼写检查词典下载 |

Core（Rust）在上述普通 mock 会话中不发起连接。原生媒体另有隔离的 HTTPS 专项，核对提交前的用户批准、API 请求头、结果下载不携带服务商密钥，以及重启后只查询原任务。

## 2. 外连清单

| 外连 | 由谁发起 | 发出什么 | 何时 | 状态 |
|---|---|---|---|---|
| 原生媒体生成（Runway） | Core，经用户网络代理 | 用户确认的提示、预设音色或所选引用字节；查询与取消带原任务 ID；API 凭据只发送给固定 API 源，临时结果由 Core 无凭据下载 | 用户设置独立预算和密钥并确认生成；重启后按原授权取回 | 见[使用说明](../product/media-generation.md)与[恢复决策](../adr/0140-remote-media-job-recovery.md) |
| 已授权连接的媒体 API | Core 使用已保存的 API 密钥，经生效代理访问用户选择的基础地址 | 生成与编辑发送批准的提示、模型和所选参考字节；异步视频按原回执查询。外部结果 URL 无凭据下载。仅适配器从已授权端点构造的任务内容地址在第一跳携带密钥，重定向立即去除 | 逐任务确认费用来源和接收地址；更换凭据或端点使旧授权失效；本地画像和订阅限制判断不探测网络 | [认证和端点绑定](../adr/0142-connection-media-authorization.md) · [回环验收](../../apps/desktop/e2e/media-routing.e2e.ts) |
| 模型服务商 | Agent Host（pi-ai） | 会话内容 | 每次模型请求 | 用户配置；本页测试中是 mock |
| 本机定时任务 | Core 裁决，Agent Host 通过现有模型通道发出 | 获准会话的任务指令、限定的项目观察和已有会话上下文 | 用户授权的时间、范围、模型和预算内 | 账户、端点或项目身份变化时停止，未知结果记入本地待阅；调度器不连接外部时钟或遥测服务。[定时任务](../product/scheduled-tasks.md) |
| 网络代理 | Agent Host（Node 的 `fetch` 与 pi-ai 的 WebSocket） | 模型请求与服务商登录（HTTPS 经 CONNECT 隧道，代理看不到内容） | 用户设置了代理，或设置为自动检测且系统有代理时（ADR-0082） | 用户配置；本机地址直连，测试环境没有系统代理 |
| MCP server（HTTP 传输）及其 OAuth | Agent Host 的连接池 | 工具调用参数与结果 | 用户配置的 server | 用户配置；stdio server 不经网络 |
| hooks 的 `http` 类型与命令 | Core | hook 输入 | 用户与受信任项目配置的 hook | 用户配置 |
| WebFetch | Core（`piarc-web`） | 请求的 URL | 获准的工具调用 | 每次经权限裁决，每跳检查地址，代理 CONNECT 使用已检查的 IP（ADR-0117） |
| WebSearch 第三方后端 | Core（`piarc_web::search`） | 搜索词 | 获准的工具调用 | 用户保存 key 后才有 |
| 沙箱代理 | Core（`piarc-sandbox`） | 沙箱内命令自己的流量 | 沙箱命令联网 | 白名单外的主机询问 |
| 内置浏览器（预览面板） | 浏览器 guest（每个工作区一个分区），经 Core 的浏览器代理（`piarc_core::browser`）及按目标选中的上游或直连路由 | 用户与智能体打开的网页自己的流量；从 Chrome 导入的站点带导入的 cookie | 用户在面板里打开网页，或智能体的 `Browser` 脚本驱动它的 Space | 用户的标签不询问；智能体控制的 Space 经请求闸门，新主机问站点卡（ADR-0089，THR-16）；PiArc 自己的端口与链路本地地址拒绝；脚本宿主不能联网 |
| 扩展包安装与更新 | Core（内置 npm、git） | 包名与版本 | 用户安装或更新 | 用户操作；`--ignore-scripts` |
| Pi 包市场的目录与详情（`registry.npmjs.org`） | Core（`piarc_core::market`，经 `piarc_web::get`） | 搜索词（实时搜索时）、包名与版本，不含会话内容 | 用户打开"Skills 与插件"的市场视图（索引旧于 6 小时才在后台同步，失败后 2 分钟内只有用户刷新才再同步）、搜索、打开详情（ADR-0102） | 用户操作；只连这个主机，有生效代理时一律经 CONNECT、代理失败不改直连；`crates/piarc-testkit/tests/market.rs` 用 mock registry 与 CONNECT 代理核对 |
| Pi 包市场的安装 | Core（内置 npm，`npm_config_registry` 固定为同一 registry，用户与全局 `.npmrc` 换成空文件） | 包名与精确版本 | 用户在市场点"安装" | 用户操作；`--ignore-scripts`，装完核对名称、版本、完整性值与锁文件来源 |
| 增强语音模型下载（ModelScope） | Core（`piarc_web::download`） | 固定修订的模型文件 URL，不含音频与文字 | 用户在设置的"语音输入"页点"下载"（ADR-0097） | 用户操作；只接受 https 与清单里的主机，直连时检查地址，有代理时经 CONNECT，逐文件核对大小与 SHA-256；基础模型内置，语音识别本身不联网 |
| Pi 的远程模型目录 `https://pi.dev/api/models/providers/<id>` | Agent Host（Pi `ModelRuntime`） | 服务商 id，不含会话内容 | 只对配置了凭据的内置服务商，每个至多 4 小时一次 | 默认开启，`modelProviders.catalogRefresh: false` 关闭；mock 会话里没有内置服务商的凭据，不发生 |
| Chromium 拼写检查词典 | Electron（Hunspell） | 语言代码 | Windows 与 Linux 首次需要某语言的词典时，从 Google 的 CDN（`redirector.gvt1.com`）下载 | 保留：只取词典文件，不含会话内容；macOS 用系统拼写检查，不下载。Windows 的 L4 允许这个主机 |
| Chromium 的 IPv6/IPv4 可达性探测 | Electron（网络服务的主机解析器） | 不发数据：对 `[2001:4860:4860::8888]:443` 的 UDP `connect()` 只用来确定本机路由 | Chromium 的网络栈第一次解析主机名时 | 保留：没有数据包离开本机；`t45-egress` 只在该套接字没有发送字节时把它当作探测 |
| 应用更新检查与下载（ADR-0111） | Core（`piarc_core::updates`，经生效代理） | 只发 GET：`User-Agent: PiArc/<版本>`，请求 `github.com/Refinex-Space/PiArc/releases/latest/download/` 下的清单、签名与更新说明，用户点"下载更新"后取本平台的产物；跟随重定向只到 `release-assets.githubusercontent.com`、`objects.githubusercontent.com` | 启动 30 s 后与此后每 24 小时（`updates.autoCheck`，可关）、手动检查、用户点下载 | 设置"关于"页的"自动检查更新"；开发构建只连 `PIARC_TEST_UPDATE_FEED`（缺省解析不到），`t45-egress` 不受影响；`cargo test -p piarc-testkit --test updates` 覆盖主机限制、代理与不直连 |

## 3. 已关闭的外连

| 外连 | 关闭方式 | 证据 |
|---|---|---|
| Pi 的版本检查（`pi.dev/api/latest-version`） | Core 给 Agent Host 固定设 `PI_SKIP_VERSION_CHECK=1`；SDK 路径本来也不调用 | `crates/piarc-host/src/config.rs` 的 `passes_only_named_variables_and_the_fixed_ones` |
| Pi 的安装遥测（`pi.dev/api/report-install`） | 固定设 `PI_TELEMETRY=0`；只在 Pi 的交互模式触发 | 同上 |
| Pi 按自己设置的 `packages` 自动安装（npm、git） | Agent Host 的设置读取不交出 `packages`（T45） | `agent-host/src/runtime/pi-settings.test.ts`、L2 `sec-pi-settings-packages` |
| Pi 下载 rg、fd | Pi 原生工具不加载；打包产物内置 rg、fd 且排在 PATH 前面 | `agent-host/src/tools/index.ts`、`check-app-layout.mjs` |
| Pi 的会话分享、bug report 上传、包更新检查 | 只在 Pi 的交互模式与 CLI，SDK 路径不加载 | Pi 1.5.2 `main.js` 的 `builtInExtensions` |
| Electron 的 Safe Browsing、component updater、WebRTC 日志上传 | Electron 45 不带这些服务（`browser_process_impl.cc` 返回空实现） | Electron 源码，`docs/tutorial/sandbox.md` |
| npm 的自更新提示 | Agent Host 环境 `npm_config_update_notifier=false` | `crates/piarc-core/src/agent_host.rs` 的 `agent_host_env` |

## 4. 维护

新增任何外连（新的服务、更新检查、遥测）时，在第 2 节加一行，写明发出的内容与开关，并让 `t45-egress` 或 `egress.rs` 覆盖它；把它登记到 `tests/security/threats.yaml` 的 THR-04。

智能提示词预测启用后，仅通过原有模型出口把有界用户目标、公开答复和工具状态交给同一获准接收方。未确认的端点、账户额度或上下文使请求弃权。模型请求本身可能计费，交互统计仅存在当前窗口内存。见 [ADR-0133](../adr/0133-prompt-predictions.md)。
