# H08 核实并接通各执行入口的代理

**依赖**　[H07](H07-workspace-capabilities.md) 提供实际执行环境及命令分类。先读[总计划](../plan.md)和[逐卡执行规范](../protocol.md)。

**推荐配置**　`gpt-6.2-astra`，推理深度 `max`。需要同时推理本地沙箱、Electron PAC、Core 地址校验、不同工具的代理优先级和失败后的真实连接。

## 目标与决策关口

让开发者明确知道哪种流量已使用所选代理、目标为何不可达、当前平台能保证什么。在一个有手动代理的项目里，经正常会话启动的受支持工具和 Core 管理的下载均能走可观察的路线。代理拒绝后不得静默改成直连。**先提交生产接线调查与失败夹具。[ADR-0131](../../adr/0131-harness-network-routes.md) 已接受，实施范围以该决策为准。** 既有契约见 [ADR-0035 命令环境](../../adr/0035-command-environment.md)、[ADR-0056 沙箱](../../adr/0056-macos-sandbox-and-agent-host-profile.md)、[ADR-0082 Host 网络](../../adr/0082-agent-host-proxy.md)、[ADR-0117 浏览器和抓取](../../adr/0117-webfetch-and-browser-proxies.md)。

## 从这些生产入口开始

| 消费者 | 当前可在基线核对的路径 | 实施时应保留或补齐的事实 |
|---|---|---|
| 模型与服务商设置 Host | [系统探测](../../../apps/desktop/src/main/core/proxy-ipc.ts)、[Core 生效值](../../../crates/piarc-core/src/network.rs)、[工作区 Host 启动](../../../crates/piarc-core/src/sessions/workspace.rs)、[设置 Host](../../../crates/piarc-core/src/sessions/provider_settings.rs)、[Node dispatcher](../../../agent-host/src/runtime/env-proxy.ts) | 自动模式用固定服务商 URL 取 HTTP(S) 代理或 DIRECT，启动时注入并于安全时机重启 Host。记清它怎样对待 SOCKS、本机地址、手动变更与在途回合。 |
| 普通 Bash/PowerShell，前台与后台 | [命令环境及包装](../../../crates/piarc-core/src/tool_io/exec.rs)、[准入变量](../../../crates/piarc-exec/src/env.rs) | 登录环境经过准入，宿主再加本次执行变量。当前没有普遍将用户代理传入普通工具。具体命令收到变量和该命令实际采用代理要分别证明，工具自身配置和 socket 行为可能不同。 |
| macOS 沙箱命令 | [生产默认配置](../../../crates/piarc-core/src/runtime.rs)、[会话代理](../../../crates/piarc-core/src/tool_io/sandbox.rs)、[工具专用变量](../../../crates/piarc-sandbox/src/env.rs)、[地址检查与拨号](../../../crates/piarc-sandbox/src/proxy/mod.rs)、[开发测试替身](../../../crates/piarc-napi/src/testing.rs) | 生产默认 `SystemNetwork` 解析并连接已检查的地址。沙箱中 npm/cargo/pip/git 的代理地址指向会话监听端口。上游仍需单独接通，测试的 `MappedNetwork` 不能代表此处的生产装配。 |
| 浏览器用户/智能体分区 | [原生回调](../../../apps/desktop/src/main/main.ts)、[路由解释](../../../apps/desktop/src/main/core/proxy-ipc.ts)、[分区上游](../../../crates/piarc-core/src/browser/upstream.rs) | 独立原生回调按实际 URL/HTTPS 源解析 PAC 与例外，保留路由顺序、目标 IP 检查、受保护端口与本机预览。用“同一进程中不同目标走不同路由”作回归。 |
| WebFetch、两类 WebSearch | [Core 抓取](../../../crates/piarc-core/src/tool_io/web.rs)、[抓取和普通 HTTP 调用](../../../crates/piarc-web/src/fetch.rs)、[第三方搜索](../../../crates/piarc-core/src/tool_io/web_search.rs) | WebFetch 每跳按已准入目的地址和有效代理连接，目标 TLS 仍核对原始主机。原生搜索随服务商模型路径。第三方搜索经 `search → Fetcher::call`，基线的普通 `call` 给出站请求传 `None`。把它记为独立覆盖范围，改变它需明确目标与凭据处理。 |
| 应用更新、语音模型、市场及插件 | [下载器](../../../crates/piarc-web/src/download.rs)、[更新](../../../crates/piarc-core/src/updates/mod.rs)、[语音](../../../crates/piarc-core/src/dictation/download.rs)、[市场](../../../crates/piarc-core/src/market/net.rs)、[插件 npm 与 Git](../../../crates/piarc-core/src/plugins/mod.rs) | 各自使用既有目标、校验与本地例外。插件 npm 另设 `npm_config_*`，插件 Git clone 另取 `git_runner`。市场元数据成功不能证明 Git 或用户构建命令也走代理。 |

## 交付内容

1. 为各行记录发起进程、配置来源、路由粒度、校验位置、适用目标、失败可见性、现有用例、缺失证据。在临时本地环境启动可计数代理、目标服务与测试 CA，给不同入口分配可区分的目的地。核对**代理看到的 CONNECT、源站看到的请求及两端计数**。日志仅保存阶段、允许披露的主机类别与失败类型，省去认证头、真实 URL 查询、代理凭据、原始环境。
2. 按已接受条款实现两个可用切片。其一，保持 macOS 沙箱的现有会话代理为进程唯一网络入口，在该代理完成原域名授权、地址校验后连接用户选择的上游。其二，给获准的普通命令提供本次范围内、Core 生成的适配。至少用实际 Node HTTP(S) 请求与一个配套工具的本地请求证明支持范围。如选 npm，验证项目配置存在时它实际访问哪一端。Core 自有下载复用现有 Downloader 与目标限制，为 H10 保留可测试入口。适配器不得扩宽宿主变量准入、代替沙箱域名询问、写项目或全局代理配置。
3. 在源站区分平台能力。macOS 验证真实 Seatbelt 命令经本地代理、被拒终止、普通命令的实际结果。Windows 11 用实际普通完整性 PowerShell/Node 和受控目标验证。[ADR-0057](../../adr/0057-windows-command-isolation.md) 下未实现 Bash 的 OS 级隔离。明示无法强制所有第三方进程出网。对域名解析、连接、407、TLS、超时、取消和用户拒绝保留可操作且脱敏的错误。显式 DIRECT 或明确的本地例外遵循现行规则。对无法正确解释的 PAC 组合报告限制，拒绝和证书错误不得被下一个“直连试试”掩盖。
4. 在净项目、带项目工具配置、受管锁、合法内网例外下各取一条真实观测。保留重定向每跳校验、连接到获准 IP、原始主机 TLS 认证、浏览器回环保护、模型端点系统探测与浏览器逐站 PAC 的差异。让当前请求与下一请求在配置变更时各有可解释的路由。保持原有用户设置的数量和授权含义。

## 验证与通过条件

先让“合法目标 + 可用手动代理”的新断言在普通命令或生产沙箱出口显示计数缺失。用网络替身单元测试和穿过实际生产接线的集成用例相互校验。再覆盖代理返回 407、TLS 证书不受信、禁止域名、显式 DIRECT、仅回环开发端点、用户取消、重定向，以及一个自行建立 socket 的普通进程用于界定保证。失败样本核对代理与目标的连接/请求计数，分别记录“握手失败”和“未再尝试直连”。按平台列实测。Windows 原生结果与 macOS 上的 Rust 类型检查分列。

下列前四条是已有的本地基础用例。最后一条是本卡创建的测试入口，要通过 Core 的正式命令执行生产路径，并以受控地址/测试 CA 复现该行为。

```text
npx --no-install vitest run apps/desktop/src/main/core/proxy-ipc.test.ts agent-host/src/runtime/env-proxy.test.ts
cargo test -p piarc-web --test fetch --test get --test download
cargo test -p piarc-sandbox --test proxy
cargo test -p piarc-testkit --test sessions network::
cargo test -p piarc-core --test harness_network_routes
```

## 交接

向 [H10](H10-isolated-toolchain.md) 交付可用的下载入口、测试 CA/目标/代理夹具、受支持工具与平台清单、失败类别和分阶段计数。向 [H15](H15-qualification.md) 交付网络断言及未覆盖的网络栈，下一张按总计划进入 [H09](H09-scoped-preparation.md)。

### 交付记录（2026-12-03）

macOS arm64 在 `6588686d` 的 H08 工作树上完成。生产前后对照使用同一份项目发行物 Node 24.22.3 和 npm 11.19.1。两个监听器独立记录上游 CONNECT 与源站请求，TLS 夹具另记源站 TCP。红测中的受控映射让旧直连也到达计数源站，另用生产默认 `SystemNetwork` 和只许回环的外层系统限制验证真实拨号。所有对端都绑定回环，TLS 使用仓库测试 CA；用于受检地址断言的文档及内网字面量只在测试代理内映射。npm 的独立 ping 计数使用隔离的用户/全局配置，项目夹具关闭更新提示与请求重试。早期未关闭更新提示的一次试跑在相同上游见到两个 CONNECT。运行费用为零。

| 入口 / 发起方 | 设置与粒度 | 准入、失败与所获证据 |
|---|---|---|
| 模型、登录、服务商设置 Host / 独立 Node | Core 的用户设置；自动模式由 Electron 对固定模型 URL 解析，选该探测的 HTTP(S) 代理或 DIRECT；宿主进程一生一组变量 | HTTP(S) 代理无凭据，回环有 IPv4 和 IPv6 例外。真实工作区 Host 的运行中回合结束后换进程，重复设置不重启。`sessions network::` 与 dispatcher Vitest 覆盖。其他域名的系统规则须单独解析。 |
| 普通 Bash / PowerShell、后台命令及 Monitor / Core 启动的子进程 | Core 合并用户与受管 `proxy`，普通进程启动时固定选择。桌面自动模式通过本次本地端口按实际 HTTP URL 或 HTTPS 目标源询问 Electron。进程只得到本地 HTTP(S) 代理、Node 和 npm 的适配值 | 启动授权仍由 Core 为实际命令作出。监听先登记到浏览器受保护端口，再接收连接；会话中已经打开的分区也拒绝访问。正常结束、取消前台、停止 Monitor 后端口关闭。实测 Node `http.get`、`https.get` 和 npm `ping`。项目 `.npmrc` 写有自己的代理和 `noproxy` 时，只有 Core 选定的上游收到请求。手动设置无效时本地命令成功，受支持的外部请求返回 `proxy-route`。普通原始 socket 仍有 OS 授予的网络权限。 |
| macOS Seatbelt / 命令经 Core 会话代理 | 沙箱内只给既有会话端口，绕过列表为空。每个新连接在域名许可、DNS 及全部地址检查后取当时的上游。固定工具专用设置继续覆盖项目配置 | CONNECT 只提交已检查的地址。真实 Seatbelt Node 的选定代理计数从 0 变为 1；未准入域名与子进程自行连接受控回环的对照均为 0 个上游请求。真实网络卡另测允许、拒绝、超时和白名单变更。npm 忽略空的配置环境变量，Core 给其传显式空列表，带项目例外仍能完成沙箱内的实际请求。macOS 的普通命令另用系统只许回环的外层 Seatbelt 验证默认 `SystemNetwork` 对公用和允许的内网地址都只经选定上游。 |
| Chromium 用户/智能体分区 / Electron 与 Core | 每个目标单独评估系统 PAC。按顺序使用浏览器支持的 HTTP(S)、SOCKS4/5 或明确 DIRECT。手动、企业选择在 Core 应用 | 保留回环名称、保护端口与已解析地址检查。未知后备项不会丢失此前的有效路由。前面是未知项时浏览器继续尝试系统所列的已知项。实际分区中 HTTP 407、429、502、SOCKS 拒绝及上游 TLS 失败后源站请求均为 0。两项开发包 Electron E2E 实测 Chromium 分流/切换与 WebFetch。最终包复测中，Chromium 的 mock 启动一次超时；单独重跑后 1/1 通过，WebFetch 在该包也通过。 |
| WebFetch、WebSearch / Core 或模型服务商 | WebFetch 每次取既有生效 HTTP(S) 代理，逐跳 SSRF 和已检查地址建连。原生搜索用模型路径。第三方搜索的 `Fetcher::call` 走已有配置端点连接 | 保留 WebFetch 的 URL 授权绑定、原主机 TLS 与本机例外。第三方搜索持有单独服务密钥，本卡没有变更其路由。实测 `piarc-web` 网络回归与桌面 WebFetch。 |
| 更新、语音、市场、插件 / 既有 Core 服务及子进程 | 更新与语音沿用各自 Downloader；市场元数据用 Getter；npm 插件用独立 `npm_config_*`；Git clone 用插件的 `git_runner` | 各入口沿用自己的受信目标、校验和代理粒度。已有 Get/Download 测试实测；本卡没有用市场元数据的结果推断插件 Git、Cargo、pip、JDK、Gradle 或其他第三方客户端的实际出口。 |
| 工具链下载 / Rust Core | H10 的 `ToolIo::network_routes().download_toolchain` 接收 `Downloader` 和 Core 的 `LockedArtifact`。一次下载固定用户/受管选择，自动路由对每个合格的 HTTPS 跳转单独解析 | 每跳先检查精确源（含非默认端口）、所有解析地址，再拨已查 IP。TLS 校验原始主机，逐段检查实际字节数并在完成时核对 SHA-256。存在明确目标和地址例外时，字面回环或 `localhost` 的受准本机服务可以直连。生产 `Downloader::new()` 默认只接受公网。常规请求与下载只使用 PAC 首选 HTTP(S) 或明确 DIRECT，首选 SOCKS、未知或失败时携带原因结束。 |

**边界。** 代理地址、凭据和系统环境没有进入新工具参数或配置文件。沙箱许可先于上游拨号。HTTP CONNECT 的目标是 IP，依赖远端 DNS 或域名分流的上游需要自行支持该方式。HTTPS 隧道只暴露目标源，依赖加密路径的 PAC 无法精确求值。无原生回调的独立 Core 继续支持原有无代理运行；已知模型端点有代理而目标规则不可得时，依赖该路线的请求明确失败。项目工具的显式命令行开关、自定义网络库、原始 socket 以及其他普通进程遵守各自程序和 OS 的规则。Windows 11 上的 Bash/PowerShell 普通进程使用 [ADR-0057](../../adr/0057-windows-command-isolation.md) 的隔离边界。

### 红绿与平台

| 对照 | CONNECT / 源站结果 |
|---|---|
| 优化前同一合法目的地 | 普通 Node 未获适配，0 / 1。真实 Seatbelt 的 Node 已获会话代理，0 / 1。两条期望上游收到请求的断言都失败。 |
| 优化后 | 普通 Node 和真实 Seatbelt 各 1 / 1。npm 项目内访问时选定代理 1、项目代理 0、TLS 源站 GET 1。受管锁存在时受管上游 1、用户与项目上游 0。 |
| PAC 与拒绝 | 命令首选可用上游后跟未知项为 1 / 1。明确 DIRECT 为 0 / 1。407 后跟 DIRECT 为 1 / 0。未知首选后跟 DIRECT 为 0 / 0。受控 TLS 服务器的证书不受客户端信任时 1 个 CONNECT、1 次 TCP、0 次 HTTP。 |
| 下载与后备 | 允许的两跳为 2 次路由选择、1 次 CONNECT、1 次明确 DIRECT、2 次成功 TLS 请求。非清单源及同主机另一端口均未拨第二跳。混合受禁地址和 DNS 失败在代理选择前被拒。错误证书名称为 1 次 CONNECT、1 次 TCP、0 次 HTTP。407 为 1 次 CONNECT、0 次 TCP。 |
| 开发包与平台 | macOS arm64 实际 Node、npm、Seatbelt、完整 mock 会话与打包桌面已测。Windows x64 Rust 类型与 Clippy 交叉检查通过。Windows 11 原生 PowerShell、Node/npm、系统 PAC 和 Windows ARM64 为 `NOT RUN`。实机上先暂存对应平台的固定 Node，再运行下表的 Core 和会话用例，交 H15 记录原生结果。 |

`cargo test -p piarc-core --test harness_network_routes` 14 项通过。`cargo test -p piarc-testkit --test sessions network::` 3 项通过，另外单跑 `sandbox::hosts_outside_the_allowlist_ask_and_a_changed_allowlist_applies_to_the_next_command` 1 项通过。`cargo test -p piarc-web --test fetch --test get --test download` 24 项通过，`cargo test -p piarc-sandbox --test proxy` 20 项通过。固定 Node 的 Host/系统代理 Vitest 5 项通过；桌面 TypeScript 构建及 macOS、Windows x64 相关 Rust 检查通过。监督复跑完整 L2，275 项通过、4 个 Windows 专项按平台跳过、216/216 能力匹配。扩大到 `cargo clippy -p piarc-core --all-targets -- -D warnings` 时，H07 提交中已存在的 `workspace_capabilities.rs` 第 237 行测试为 93/80 行，本卡未改该文件。H08 的库和新增集成目标 Clippy 通过。对完整 `piarc-testkit --test sessions` 做 Clippy 还会报告更早基线中 `environments.rs:60`、`input.rs:142` 两个已有测试超过行数限制，均与当前基线文件相同。原始失败对照与分阶段记录在 `tmp/evidence/harness/H08/`，汇总入口为 `summary.md`。

### H10 验收后补齐的 JavaScript 夹具检查

在 `2a442c30` 上，两份网络夹具可由 Node 执行，但全库 ESLint 对它们各报一次 `projectService` 找不到源文件。H10 首次发现的记录在 `tmp/evidence/harness/H10/lint.log`，H08 独立复现见 `tmp/evidence/harness/H08/lint-fixtures-red.log`。

`client.mjs` 和 `tls-origin.mjs` 现由 `scripts/tsconfig.json` 的 `strict`、`checkJs` 与仓库现有的类型感知 ESLint 联合检查。Core 和真实会话测试执行的正是这两份源码。夹具对端点 JSON、命令环境、监听地址及固定阶段事件做了类型收窄。`tsc --listFilesOnly` 确认两份文件均属于该项目。

macOS arm64 上 `npm run lint` 和 `npm run typecheck` 均退出 0。`cargo test --locked -p piarc-core --test harness_network_routes` 全部 14 项通过，`cargo test --locked -p piarc-testkit --test sessions network::` 全部 3 项通过。记录在 `tmp/evidence/harness/H08/lint-fixtures-*.log`。本次复验未运行 Windows 原生用例。

### H10 与 H15 的复用入口

H10 从 Core 管理的锁记录构造 `piarc_web::download::LockedArtifact { url, origins, size, sha256 }`，`origins` 是不带尾斜杠的 HTTPS 原点（包括非默认端口）。调用 `ToolIo::network_routes().download_toolchain(&downloader, &artifact, dest, cancel, progress)`。生产用 `Downloader::new()` 取平台根证书；`Downloader::trusting` 和本地解析器仅用于受控夹具。所有网络动作、缓存核验与哈希都在取消范围和十分钟总限内。HTTP 状态、代理 407、代理不可达、TLS、目标/地址拒绝、DNS/时限、截断/超长、校验、磁盘与取消均有 `DownloadError` 类型或受限的原因。系统路由首选不可用时由调用方报告原因并等待用户决定。

`dest` 是调用方为这一次获准操作独占的 Core 私有暂存文件。H10 须在调用前绑定 checkout、发行物与操作身份并取得同目标写入权；用户现有文件和已激活的工具链保持在暂存目录外。实测取消时留下 1/2 字节，下一次以 `Range` 补齐并校验。等长但摘要错误的已有暂存文件被删除，源站请求数为 0。传输中发现超长的部分文件可被删除，连接、证书或提前结束时可能保留既有部分；仅在 `Ok(())` 后解包或激活。H15 可直接复用 [Core 入口测试](../../../crates/piarc-core/tests/harness_network_routes.rs)、[HTTPS/重定向与续传](../../../crates/piarc-core/tests/harness_network_routes/locked.rs)、[会话与分区](../../../crates/piarc-testkit/tests/sessions/network.rs)。

## 执行提示词

请执行 `docs/plan/tasks/H08-network-routes.md`，先读完整卡片、`docs/plan/plan.md`、`docs/plan/protocol.md`、H07 交接与 ADR-0131 当前状态。沿生产构造分别追踪 Host、普通命令、沙箱、Browser、WebFetch 与下载。用本地代理和源站计数建立失败对照。按已接受条款改变出网语义，保持目的准入、证书、代理凭据与平台边界，通过真实会话验证普通命令和沙箱切片。执行卡上定向测试，交付受支持客户端、分阶段证据、未验平台与 H10 使用入口。本次只处理 H08。

## 本轮收口

已验收 macOS 环回计数、真实 Node/npm、Seatbelt、Chromium 与 Core 下载路径。Windows 的普通 PowerShell/Node/npm、系统 PAC 和机器级设置在 Windows 端按权限实测。[收口报告](../../research/harness-closeout.md) · [Windows 设备提示词](../windows-harness-handoff.md)

## Windows 11 x64 原生验收（2026-12-03）

候选 `7f7997fb` 上，`cargo test -p piarc-core --test harness_network_routes` 10/10，另有 4 项 Seatbelt 用例不在 Windows 编译。命令经普通完整性的 PowerShell 运行：普通 Node 经所选上游 CONNECT 1、源站 1；npm 项目代理无法替换命令适配器，所选上游 CONNECT 1、项目代理 0、TLS GET 1；Node 不信任 CA 时 GET 0；下载遇 407 时源站 TCP 0；PAC 的拒绝不会退回 DIRECT；前台取消后监听关闭。打包版 WebFetch 代理 1/1、浏览器验证 7/7。系统 PAC、机器级代理设置与 Windows 11 ARM64 为 `NOT RUN`。[Windows 一节](../../research/harness-closeout.md#windows-11-x64-原生验收) · [机读摘要](../../research/harness-windows-qualification-index.json)
