# H08 核实并接通各执行入口的代理

**依赖**　[H07](H07-workspace-capabilities.md) 提供实际执行环境及命令分类。先读[总计划](../plan.md)和[逐卡执行规范](../protocol.md)。

**推荐配置**　`gpt-6.2-astra`，推理深度 `max`。需要同时推理本地沙箱、Electron PAC、Core 地址校验、不同工具的代理优先级和失败后的真实连接。

## 目标与决策关口

让开发者明确知道哪种流量已使用所选代理、目标为何不可达、当前平台能保证什么。在一个有手动代理的项目里，经正常会话启动的受支持工具和 Core 管理的下载均能走可观察的路线。代理拒绝后不得静默改成直连。**先提交生产接线调查与失败夹具。[ADR-0131](../../adr/0131-harness-network-routes.md) 获接受后才实施改变默认出网的部分。** 既有契约见 [ADR-0035 命令环境](../../adr/0035-command-environment.md)、[ADR-0056 沙箱](../../adr/0056-macos-sandbox-and-agent-host-profile.md)、[ADR-0082 Host 网络](../../adr/0082-agent-host-proxy.md)、[ADR-0117 浏览器和抓取](../../adr/0117-webfetch-and-browser-proxies.md)。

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
2. 提议获接受后实现两个可用切片。其一，保持 macOS 沙箱的现有会话代理为进程唯一网络入口，在该代理完成原域名授权、地址校验后连接用户选择的上游。其二，给获准的普通命令提供本次范围内、Core 生成的适配。至少用实际 Node HTTP(S) 请求与一个配套工具的本地请求证明支持范围。如选 npm，验证项目配置存在时它实际访问哪一端。Core 自有下载复用现有 Downloader 与目标限制，为 H10 保留可测试入口。适配器不得扩宽宿主变量准入、代替沙箱域名询问、写项目或全局代理配置。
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

## 执行提示词

请执行 `docs/plan/tasks/H08-network-routes.md`，先读完整卡片、`docs/plan/plan.md`、`docs/plan/protocol.md`、H07 交接与 ADR-0131 当前状态。沿生产构造分别追踪 Host、普通命令、沙箱、Browser、WebFetch 与下载。用本地代理和源站计数建立失败对照。提议获准后才改变出网语义，保持目的准入、证书、代理凭据与平台边界，通过真实会话验证普通命令和沙箱切片。执行卡上定向测试，交付受支持客户端、分阶段证据、未验平台与 H10 使用入口。本次只处理 H08。
