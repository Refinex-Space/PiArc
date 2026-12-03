# piarc-web

WebFetch 的网络侧（架构第 6.1.4 节，ADR-0045）：SSRF 检查（`ssrf`）、钉住已检查地址的 HTTP/1.1 + TLS 抓取与同站重定向（`Fetcher`）、HTML 转 Markdown 与文本解码（`convert`）、规则匹配用的 URL 主机（`rule_host`）。`piarc-core::tool_io::web` 用它应答 AHP `web/fetch`。T38（ADR-0055）起另有：对用户配置的地址发一个请求（`Fetcher::call` + `Reach::Configured`：`http` hooks 与搜索服务，同一套连接、TLS、超时与体积上限，不做地址检查、不跟随重定向）与 WebSearch 的第三方后端（`search`：`Backend` 适配接口、Brave Search、域名过滤）。不做权限裁决、授权绑定与审计（Core），不调用模型（Agent Host 的 WebFetch 工具）。

## 命令

| 命令 | 用途 |
|---|---|
| `cargo test -p piarc-web` | SSRF 表驱动单测（每个网段、IPv6、映射与内嵌形式、允许列表）、转换单测（脚本剔除、字符集、二进制拒绝、按字符截断）、`tests/fetch.rs`（本地 HTTP 服务器 + 按名字给地址的解析器：内网拒绝、混合地址整体拒绝、重定向后重绑定、同站跟随与跨站返回、上限、超时、取消） |
| `cargo test -p piarc-web --test call` | `Fetcher::call`：POST 的方法、头与体到达本地服务、`Reach::Public` 拒绝回环、重定向原样返回、体积上限 |
| `cargo test -p piarc-web --test download` | 模型下载（ADR-0097）：本地 HTTPS 服务与测试 CA（`tests/fixtures/tls/`，只给测试）上的校验与进度、重定向只到允许的主机且只用 https、直连本地地址拒绝、校验失败与超长删除文件、`Range` 续传、取消、代理 `CONNECT` 与 407 |
| `cargo test -p piarc-web --test get` | 内存 GET（ADR-0102，Pi 包市场的目录）：只到允许的主机、体积上限（声明的与实际读到的）、`Retry-After` 与可重试判断、拒绝压缩体、直连本地地址拒绝、只经代理 `CONNECT`（代理拒绝时没有直连）、总时长与取消。HTTPS 服务、测试 CA 与代理在 `tests/support/`，与 `download` 共用 |
| `cargo clippy -p piarc-web --all-targets -- -D warnings` | lint |

## 不变量

- 只连接 `ssrf::check` 返回的地址，连接时不再解析主机：这是防 DNS 重绑定的唯一手段，改连接代码时保持"解析 → 检查 → 按 IP 连接"的顺序；每一跳（包括同站重定向）都重新解析并检查。
- 一个主机解析出的地址里只要有一个被拒，整个主机被拒（不挑公网地址连接）。允许列表只来自 `CoreConfig.web`，不要从项目设置读。
- 规则与 hooks 匹配的主机一律用 `rule_host`，与 `Fetcher` 用同一个 URL 解析器（`url` crate）；不要在别处手写 URL 拆分。
- 上限只在 `FetchLimits`（默认 10 MiB、100,000 字符、60 s、10 次重定向）。超限的正文截断并标记，超时与重定向过多报错；错误消息写给模型看（`to_error_object`，`details.reason` 区分原因）。
- TLS 用 rustls 的 ring 实现与 `rustls-platform-verifier`（系统信任库）。不要打开 rustls 的默认特性（会引入 aws-lc-rs）。
- `Reach::Configured` 只给用户自己配置的地址（hooks 的 `url`、搜索服务的端点）；模型给出的地址一律 `Reach::Public`（`fetch` 与它同路）。
- 大文件下载（`download`，ADR-0097，语音增强模型）：只接受 https、每一跳的主机由调用方的清单判断、直连时与 WebFetch 同一套地址检查并连接检查过的地址；有用户代理时经 `CONNECT`（代理地址不做地址检查）；超过预期大小立即删除，完整后对整个文件（含续传前的部分）算 SHA-256，不符删除；部分文件用 `Range` 续传。错误的 `code()` 是客户端显示的稳定代码。
- 连接层只在 `connect.rs`（`Connector`：每跳主机检查、只用 https、代理 `CONNECT` 或连接检查过的地址、TLS），`download` 与 `get` 都经它；不要在别处另写连接。`get`（ADR-0102）把整个回答读进内存，超过调用方给的上限报 `TooLarge`，重试由调用方按 `GetError::retryable` 决定，代理失败不重试、不改走直连。
- 搜索后端加一个 `search::Backend` 实现并登记进 `BACKENDS`：请求只经 `call`，回答只经 `results`，key 由调用方每次传入、只放进请求头，错误消息不带 key。结果按 `filter` 的主机后缀匹配过滤并截到 `MAX_RESULTS`（10）。错误枚举在 `error.rs`（I128）。

## 易错点

- 请求带 `Accept-Encoding: identity`，服务器仍返回压缩体时报 `unsupportedEncoding`；WebFetch 读取生效的 HTTP(S) 代理，每一跳只向代理提交已检查的 IP（ADR-0117）。
- htmd 跳过 `head`，所以页面标题不进正文；`<title>` 之外的内容按 turndown 风格转换。
- `tests/fetch.rs` 的跨站重定向用同一台服务器的 `127.0.0.1` 与另一个测试主机名，不要换成 `localhost`（解析结果因机器而异）。
- Windows 交叉 clippy（根 `AGENTS.md` 的命令）靠 C 占位编译 ring，只检查不链接。

- H08 的 `Downloader::download_locked` 供 Core 的 `TargetRoutes::download_toolchain` 使用。逐跳准入锁声明的精确 HTTPS 原点和所有 DNS 结果，CONNECT 只交已查 IP，目标 TLS 名称保持原值，取消与总限包括完整文件的摘要。调用方传入独占的私有暂存文件；已有部分可能续传或被完整性检查删除。更新、模型和市场继续走各自既有接口。
