# 原生 Computer Use 实机调研

2026-12-01，PiArc `96c5afdc855bd83a1d72f69c8a4c7efcbb7a765c`，Apple Silicon、macOS 26.5.2 (25F84)、Electron 45.3.2。Cua Driver 的 Spike 锁定上游标签 `cua-driver-rs-v0.68.0`，提交 `cb4f8dbe279c9f815efdef888ec938fb89bab8d6`。本机 clone 的 HEAD 稍晚，两者在 Driver 目录中只差两份安装脚本的版本更新。以下结果来自本机隔离 AppKit 夹具与 Electron 测试包。产品工具接线和模型验收另计。[上游标签](https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.68.0) · [原始结构化数据](evidence/computer-use/macos-arm64.json)

## 自建产物与当前支持范围（2026-12-02）

| 目标 | 已取得的证据 | 待验收 |
|---|---|---|
| macOS arm64 | 自建 worker 23,228,880 字节，SHA-256 `95752e5ab6e1e15349e96505a3202a7b14fd475ab763cb0c5dbf762ac8c15d58`。未授权对照无输入。授权后双窗口独立夹具两轮共 10 次，9 次通过；第二轮 5 次均通过且观察到的 HID 指针事件数为零。10 次 SDK 握手 15–35 毫秒 | 第一轮一次前台变化原因未定。夹具结果不能直接外推至其他应用或正式包中的模型任务 |
| macOS x64 | 构建出 26,317,696 字节的原生 worker，SHA-256 `fbd851d2b5c640f00ec8eb5927796183c2de2ccb47ee37b148acedbc9b73e6b8` | Intel 实机运行、安装后配对及升级 |
| Windows x64 | 2026-12-02 在 Windows 11 26300 原生构建正式包与 Velopack 安装包并安装。布局检查 25 项与私有入口探针通过。安装版 PiArc 中经 `@Windows 计算器` 由真实模型操作：首次读取被拒后计算器未变；新调用经原生确认允许后，后台点击数字 7 一次，收据 `sent`/`confirmed`，独立 UIA 读数 0→7，干扰窗口零事件，计算器未进前台，物理指针未进入目标窗口。主进程被强制结束后服务与 worker 在 500 ms 内退出 | 中文输入、紧急停止、接管、并发会话、多窗口、跨 DPI、worker 崩溃、独立普通账户。点击刚结束时一次截图观察返回 `incompleteObservation`，待查 |
| Windows arm64 | 自建 worker、服务和 PiArc Core 通过 aarch64-pc-windows-msvc 目标 Rust 检查；依赖树已审计 | Windows 原生链接、安装及同一组 Windows 11 图形验收 |

固定版本为上游 0.68.0 加 PiArc 分发补丁。RustSec 核对四目标运行和构建依赖，cargo-deny 核对 advisories、licenses、bans 和 sources。分发图审计通过。每份产物携带自己的哈希和组件清单。编译目录发生变化时得到过不同的二进制摘要，因此以实际参与验收的文件和收据标识结果。后文的上游公告表与首次升级实验保留作历史对照。[自建配方与许可证](../../third-party/cua-driver/README.md) · [自建实机原始结果](evidence/computer-use/selfbuilt.json)

产品采用正向动作规则。macOS 系统 Calculator 可申请数字与运算控件操作，TextEdit 可申请搜索输入及导航，Preview 可申请滚动和导航。Windows 系统 Calculator 与 Notepad 按安装身份识别。可观察范围、匹配到规则与设备上已验证效果分别记录。其他应用的写操作返回 `scopeDenied`。尚无通用应用成功率、OSWorld 分数或模型端到端耗时数据。

macOS 两目标都已构建 Release 应用、DMG 与 ZIP。正式包的布局检查覆盖独立权限宿主签名、worker 哈希、实际目标架构、逐组件 notices 和审计收据。DMG 挂载后独立验签，分别读取 DMG、ZIP 中的 worker 比较 SHA-256。Windows 两目标的交叉检查使用项目的 C 占位工具，仅覆盖 Rust 编译与条件代码；未在 macOS 上链接或运行 Windows 产物。[产品验收记录](evidence/computer-use/product.json)

2026-12-02 已按维护者批准，仅覆盖 `@earendil-works/pi-coding-agent@1.5.2` 的 `minimatch` 到 11.0.8。干净安装后从 Pi 包内解析到该版本，整仓 npm 审计不再报告 `GHSA-cf2h-pxjq-68xw`。随后发现构建依赖 `node-gyp → tar@7.5.23` 命中高危公告。1.2.0 的发布分支仅将这条链上的 `tar` 锁到 8.0.5，并回移上游的流式解压改动。整仓依赖审计以及 Node 头文件的真实下载、解压和校验通过。[minimatch 公告](https://github.com/advisories/GHSA-cf2h-pxjq-68xw) · [tar 公告](https://github.com/advisories/GHSA-25mm-r35j-6hgm) · [node-gyp 上游修复](https://github.com/nodejs/node-gyp/pull/3396)

Windows 产品服务和 worker 均核对继承管道的实际创建进程。未获准父进程与公开 CLI 参数应在分派前被拒绝。运行 `windows_probe.py --package <安装包目录>` 检查真实二进制。多个窗口需要额外的本机确认；同名或空标题无法消歧时停止。已观察到验收副本接受启用确认并在重启后保留开关。首轮选择应用时出现 `pairingExpired`。修正后的 Core 分开计时宿主启动和人工选择；自动测试验证在 120 秒后收到有效确认仍能连接，未出现已验证宿主时仍超时。隔离的本机 Qwen 实际生成了符合 Computer 契约的调用。打包应用中从应用提及开始的模型任务另记结果。

## 实机结果

| 检查 | 结果 | 证据边界 |
|---|---|---|
| 管道与生命周期 | 通过 | Rust SDK 创建独立 PID，未返回 socket 路径；正常关闭及宿主直接退出后，观察到 worker PID 消失。未终止用户应用 |
| 应用与窗口 | 通过 | 不授予 AX 和录屏也能查到夹具子 PID 与独立报告的窗口号。列表未落盘 |
| AX 与后台元素点击 | 在单窗口 AppKit 夹具通过 | 用户给宿主 AX 授权后找到了本轮随机标签的按钮；严格后台点击的 `effect` 是 `unverifiable`，夹具独立计数为 1。无权限的对照为 0 |
| 双窗口夹具的中文、滚动与拖拽 | 严格后台投递，独立后置条件通过 | 1.1.0 重授后按钮恰好触发一次，输入框为「原生窗口」，滚动与拖动分别改变夹具状态。干扰窗口按钮无点击。应用始终在后台，20 ms 采样期间未观察到物理鼠标移动 |
| 单窗口截图 | 通过像素与几何核验 | 只开 AX 时未请求像素；两项授权后针对同一 PID 和窗口号收到图像。未向模型或外部服务发送任何截图。扩展夹具为 320 × 227 点，2 倍缩放下图像 640 × 454 像素，目标窗口内的独立颜色样点匹配 |
| 光标 | 能读取 worker 光标状态 | 该读数只能证明接口可用。重授后返回了虚拟指针位置。跨 Space 和叠加层实际绘制需另验；焦点与物理鼠标有独立的夹具观察 |
| 升级与授权 | 同路径升级后两项都失效 | 测试应用标识始终是 `cn.piarc.spike.computer`，1.0.0 和 1.1.0 两次 ad-hoc 签名的指定要求不同。新版首次返回 AX false、录屏 denied，夹具未收输入。用户重授后两项均生效，真实操作恢复 |
| macOS x64 与 Windows arm64 | 已核验原生文件，设备行为待测 | x64 Mach-O 未在 Intel 机运行；Windows arm64 未在设备上构建与运行。Windows x64 的设备结果见下节 |
| 模型、性能与安全验收 | 尚无产品级结论 | 初始无授权、仅 AX、两项授权、升级未重授、升级重授五次独立运行的 SDK 握手分别为 29、67、54、35、30 ms。每组 1 次；此处不统计 P95。任务成功率、四项零容忍指标需另测 |

用户授权针对独立的测试应用。生产 PiArc 标识为 `cn.piarc.desktop`。两者的系统授权分别生效。用 LaunchServices 启动测试宿主后，宿主直接派生 Rust 客户端，由 SDK 派生 worker。Electron 和 worker 的 AX/录屏预检在不同授权组合下相符。上游返回的 `source.attribution=host` 单独不能证明权限归属。`direct_capture_status=not_checked` 指只读预检没有另做实时探针；窗口观察的 image 块单独记录。Apple 说明 ad-hoc 指定要求绑定具体版本。[Embedding](https://github.com/trycua/cua/blob/cua-driver-rs-v0.68.0/libs/cua-driver/rust/Skills/cua-driver/EMBEDDING.md) · [Apple TN3127](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements)

## Windows 11 x64 实机验收（2026-12-02）

Windows 11 Pro 26300、x64、单显示器 1920 × 1080 缩放 150%。按测试规范打正式包，用 Velopack 静默安装，以隔离数据目录启动安装版 PiArc，并配置用户自选的可调用工具的真实模型（OpenAI GPT-6.1 Sol，手动审批模式）。核心任务通过：在输入框选中 `@Windows 计算器` 后，首次读取被拒绝，计算器保持不变；新调用经主进程原生确认允许，模型以 `observe` 加 `query` 在本地定位按钮，后台点击数字 7 一次。收据为 `sent`/`confirmed`，账本状态 `confirmed`。独立观察器以 UIA 读到显示从 0 变为 7，干扰窗口没有收到事件，计算器始终未进入前台，投递前后 3 秒内物理指针未进入目标窗口。[原始结构化数据](evidence/computer-use/windows-x64.json)

验收中修复七项缺陷，均先补回归测试：

| 编号 | 现象 | 原因与处理 |
|---|---|---|
| W-CU-1 | Windows 上打包报自建 driver 源码树与锁定值不符 | Git for Windows 的 `core.autocrlf=true` 与 `core.eol=native` 把导出和打补丁后的文件改成 CRLF；构建脚本的 git 调用固定 LF |
| W-CU-2 | 带应用提及的消息被 Agent Host 拒收，各平台均受影响 | 协议包的 `inputMention` 不认应用提及；补上该分支 |
| W-CU-3 | 运行中的计算器返回 `appNotRunning` | UWP 应用的顶层框架属于 `ApplicationFrameHost.exe`。服务只信任 System32 下的框架宿主，按框架内 `CoreWindow` 找到应用进程核对身份，驱动按框架所有者操作；执行前复核框架仍承载同一进程 |
| W-CU-4 | 审批卡「仅本次允许」被 Core 拒绝 | 通用审批卡绕过了原生确认；桌面与环境卡片的允许统一经主进程确认 |
| W-CU-5 | 计算器数字按钮会被判越权 | Windows 按界面语言命名按钮（「七」、Seven）；规则改认本地化数字与运算名，本地别名让查询「7」命中「七」，名称仍不外发 |
| W-CU-6 | 成功的 UIA Invoke 点击记为 `possiblySent`，调用被中止 | 无障碍路线的成功调用记为已送达；计算器点击后显示区文本变化记为 `confirmed`，只比对本地哈希 |
| W-CU-7 | `@微信`、`@逸集控` 搜不到，运行中的微信只显示为 Weixin | 驱动按 `%ProgramData%`、`%APPDATA%` 扫描开始菜单，服务没有前者且把后者指向临时目录。worker 现在取得 Shell 已知文件夹给出的真实路径；私有 worker 中 `%APPDATA%` 只用于这项扫描，可写位置仍在临时目录。搜索同时匹配程序文件名 |

界面同步改为：桌面操作详情位于展开后的调用正文，候选行右对齐来源并显示应用图标（UWP 图标由服务在进程内读取），输入框与已发送消息的应用胶囊显示本窗口已取得的图标，应用目录按 30 秒缓存供搜索使用。

与测试规范的偏差：只有带 UAC 的管理员账户，PiArc、服务与 worker 运行在 Medium 完整性，独立普通账户未测；只有一台显示器，跨 DPI 移窗未测；Velopack Setup 1.2.161 处理 `-- <参数>` 时 panic，安装时改为只给 Setup 进程设隔离的 `LOCALAPPDATA`，安装位置不受影响；系统缺少 MSVC Spectre 缓解库时 driver 无法构建，已写入[自建配方](../../third-party/cua-driver/README.md)。Windows worker 在随机命名的目录中编译，同一源码两次构建摘要不同，以各自的 `build.json` 为准。其余未测项目和验收当日发现的依赖告警保留在证据文件中。

复现观察：在测试账号的桌面运行 `powershell -NoProfile -STA -File docs/research/scripts/computer-use/windows-observer.ps1 -Out <decoy.jsonl>` 与 `powershell -NoProfile -File docs/research/scripts/computer-use/windows-observer.ps1 -Display -Hwnd <计算器框架句柄> -Out <display.jsonl>`。前者显示干扰窗口并采样前台与指针，不调用 UI Automation；后者只读取该框架的显示区。两者每 5 秒写心跳，任一记录断档即视为该轮无效。计算器开着时，`cargo test ... --bin piarc-computer-service -- --ignored live_calculator` 复核框架解析与图标读取。

## 独立权限宿主与故障恢复（2026-12-01 至 12-02）

维护者委托选择 macOS 的授权归属后，选定独立随包权限宿主。Core 继续拥有操作审批、租约与停止权。以下实验分别回答操作系统归属、通道对端和故障账本三个问题，均使用真实进程和固定的本地夹具。

| 实验 | 结果 |
|---|---|
| 未授权控制应用通过 LaunchServices 启动已授权测试宿主 | 启动前后控制应用 AX/录屏均为 false；它直接启动的普通子进程两项也为 false。另起的操控宿主与 worker 两项均为 true，夹具产生一次点击且窗口像素采样匹配。使用公开的 NSWorkspace 启动 API，此处不调用私有的责任转移 API |
| 本地双向 IPC | 两个独立 ad-hoc 签名程序在 Unix 域流式连接上取得内核提供的 `LOCAL_PEERTOKEN`；用 Security.framework 根据 audit token 取得动态代码、验证预期 cdhash。正确配对完成往返，其他宿主及同标识的另一 Core 构建被拒。测试端的 pin 由准备程序固定，字符串 PID、bundle ID 和目录权限均不足以证明对端身份 |
| worker 异常结束 | 只针对测试程序拥有的真实子进程。在途只读请求返回 `ActionInterrupted(Unknown)`，后续请求返回 `Shutdown`，4 ms 内完成本次故障处理并观察到回收。没有重发请求 |
| worker 停顿且管道有在途请求 | SDK 关闭预算 500 ms，本机 505 ms 结束，原请求为 `Unknown`，关闭请求为 `NotStarted`。旧实例不可用，新 worker 正常返回版本 0.68.0。此处测试通信和回收，不能据此判定已输入字符会回滚 |
| 同一宿主内连接双向认证和 Driver | 已构建两个同版本独立 .app。控制应用仅发送固定的本机夹具请求；操控宿主在核验对端后才启动自己的 Rust SDK 客户端与 Driver。未授权对照已建立认证连接，夹具收 0 次点击。重授后首次运行图像和四类操作通过，夹具观察到前台切换，整个用例失败；未能归因。后续预定的 5 次独立运行全数通过，纳入仓库的复测入口又完整通过 5 次，观察器同时监听应用激活事件并以 8 ms 间隔采样，没有观察到切换。控制应用始终未授权。产品 AHP 与业务权限另验 |

复现入口为 [TCC 隔离测试](scripts/computer-use/check_isolation.py)、[本地 IPC 测试](scripts/computer-use/check_peer_auth.py)、[worker 故障测试](scripts/computer-use/worker_faults.py) 和[双应用串联测试](scripts/computer-use/paired_bundle.py)。对应 JSON 字段为 `independentTccHost`、`codePinnedLocalSocket`、`privateWorkerFaults`、`pairedHostBeforeGrant`。故障脚本只使用通过固定 SHA-256 校验的 macOS wheel；不会读取桌面内容。

## Driver 与发行组件

在公开 Rust SDK 中用 `CuaDriver::create_private_worker`。上游使用继承的 stdin/stdout、启动代、应答 ID 和关闭超时。PiArc 只依赖公开构造器，内部 IPC 是上游实现细节。进程内运行的 AppKit 叠加层需要主线程适配；可复连守护进程还需处理额外的客户端身份。SDK 的全量工具清单包括桌面、剪贴板、浏览器、文件、配置和扩展能力，不能直接转成模型工具。后台动作明传 `background`，省略值是 `BackgroundPreferred`，严格投递与默认投递在允许升级场景下有不同语义。[SDK 指南](https://cua.ai/docs/cua-driver/guides/use-the-sdk) · [执行模型](https://cua.ai/docs/cua-driver/concepts/how-cua-driver-works) · [平台边界](https://cua.ai/docs/cua-driver/concepts/platform-support) · [Driver 文档](https://cua.ai/docs/cua-driver)

从 PyPI 取固定版本 wheel，以索引 SHA-256 校验整个归档，再分别核验内部文件。wheel 只是上游提供的二进制载体；测试包中没有 Python。macOS 从 universal 可执行文件提取目标 slice，`codesign --verify --strict` 成功，保留 Cua AI 的 Developer ID 签名。实验中调用方静态链接公开 Rust SDK，未装入 Python/Node 版 SDK 动态库。[发布元数据](https://pypi.org/pypi/cua-driver/0.68.0/json) · [全部工件与 SHA-256](evidence/computer-use/macos-arm64.json)

| 目标 | 主驱动字节 | 另附文件，未选入候选包 |
|---|---:|---|
| macOS arm64 | 25,413,760 | universal SDK dylib 43,097,616 字节 |
| macOS x64 | 28,460,704 | 同一 universal SDK dylib |
| Windows x64 | 33,558,352 | SDK DLL 27,984,720、UIAccess helper 22,366,544 字节 |
| Windows arm64 | 28,765,008 | SDK DLL 23,802,192、UIAccess helper 19,487,568 字节 |

两个 Windows 主程序的 PE 清单均为 `asInvoker, uiAccess=false`。同包 `cua-driver-uia.exe` 清单含 `uiAccess=true`。PiArc 应仅分发主程序，验证受保护桌面和高完整性目标均拒绝，且不连接外部常驻 helper。无法保证后台投递的 WPF、WinUI 等路径需逐动作拒绝。上游发布目录中的文件不自动代表 PiArc 允许运行的组件。

另在当前机器已有的完整 PiArc arm64 release 包副本中嵌入主驱动，保留 Node 和其他嵌套代码签名，只重封外层。前后均用 `codesign --verify --deep --strict` 校验，使用相同 `hdiutil create -format UDZO -fs HFS+` 配置构建两个 DMG 并验证。安装后增量 25,414,004 字节，DMG 增量 12,285,654 字节。对照旧包的 Info.plist 为 `0.0.0`，实验未含正式 Core 适配器和新增许可证文件；结果不能当作当前版本的发布大小或性能预算豁免。真实运行的测试包另用 PiArc 的 release fuses、完整 ASAR 与分层签名构建。

### 分发前安全审计（2026-12-02）

0.68.0 可用于隔离 Spike，尚未满足 PiArc 的分发准入。上游构建工作流以 `--locked` 构建 macOS 和 Windows。使用本仓库的 cargo-audit 0.23.0 对锁文件扫描，再与主驱动在四个目标上的普通依赖图取交集。该结果说明依赖及版本存在，不能据此断言每个受影响函数都在 PiArc 的调用路径上。审计库提交 `de4a3c7e9234de943aab02d2def9a317873c6dc4`。[完整报告](evidence/computer-use/driver-supply-chain.json)

| 输入 | vulnerability | unsound | unmaintained | yanked |
|---|---:|---:|---:|---:|
| 0.68.0 上游主程序的目标图合计（去重） | 10 | 23 | 4 | 2 |
| 保留源码、只更新兼容依赖的本地构建 | 0 | 9 | 4 | 0 |

完整上游 workspace 锁文件有 21 条 vulnerability。表中 10 条来自四目标主程序的图，其中 zstd-sys 的一条公告明确只影响 wasm32，已保留平台限制。其余命中涉及 ctutils、rustls、url 和 zstd 系列。PyPI 稳定发布为 0.68.0；检查过的 GitHub 0.68.0 和 0.70.7 均标记为 prerelease，0.70.7 锁文件中的上述六个 crate 版本仍相同。[发布记录](https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.70.7) · [url 公告](https://rustsec.org/advisories/RUSTSEC-2026-0592.html) · [rustls 公告](https://rustsec.org/advisories/RUSTSEC-2026-0346.html)

临时 checkout 中只更新 `ctutils rustls@0.23.45 url zstd zstd-safe zstd-sys clipboard-win chacha20@0.10.1 tokio rustix@1.1.4 lru anyhow`。arm64 macOS `cargo build --locked -p cua-driver --bin cua-driver` 成功，原版 SDK 通过继承管道启动新的 worker、读取 0.68.0 元数据并回收。尚未对这个重建版本重复 GUI 验收。9 条 unsound 均属于 postcard 默认特性带入的 heapless 0.7.17，四个失维护组件是 chrono、chrono-tz、ttf-parser 和 unsafe-libyaml。后续另外尝试升级 postcard 与 fontdue；前者仍默认选用 heapless 0.7，后者升级到的 ttf-parser 0.25.1 也在全版本失维护公告范围。仓库的全局策略和例外均未修改。[chrono 公告](https://rustsec.org/advisories/RUSTSEC-2026-0543.html) · [ttf-parser 公告](https://rustsec.org/advisories/RUSTSEC-2026-0192.html) · [unsafe-libyaml 公告](https://rustsec.org/advisories/RUSTSEC-2024-0449.html)

复现命令为 `python3 scripts/ci/audit-computer-driver.py <上游或候选的Rust工作区Cargo.toml>`。需先按仓库约定安装 .tools 下的 cargo-audit。任何命中返回 1，工具失败或报告不完整同样不会视为通过。脚本只报告依赖准入，打包后的签名、完整性、运行时权限和真实行为分别验证。[审计入口](../../scripts/ci/audit-computer-driver.py)

### 许可证审计

维护者已同意随包路线采用逐组件审计与例外。四个目标使用标签内的 Cargo.lock，按 `cargo tree --locked -p cua-driver --target <triple> -e normal --prefix none --format '{p}|{l}'` 去重，macOS arm64/x64 为 333/335 个包，Windows x64/arm64 为 323/321 个包。清单包含过程宏等编译侧依赖，不能代替最终链接产物的 SBOM。检查上游 MIT 声明、Rust workspace 的 THIRD_PARTY_NOTICES、归档和分目标依赖图。实际分发前按版本带版权与源码说明，并核对二进制供应链。[逐组件清单](evidence/computer-use/driver-0.68.0-licenses.tsv) · [上游 notices](https://github.com/trycua/cua/blob/cua-driver-rs-v0.68.0/libs/cua-driver/rust/THIRD_PARTY_NOTICES.md)

| 组件 | 声明与处理 |
|---|---|
| Driver、contract、SDK、cursor-overlay 等 | MIT。随附上游版权声明及 Rust 第三方 notices |
| UniFFI 0.31.0 系列 | MPL-2.0。核对实际运行时与仅在构建期用到的宏，按组件提供相应版本的许可证与源码来源。省略 npm N-API 桥仍会遇到 Rust UniFFI |
| webpki-roots 1.0.10 | CDLA-Permissive-2.0。核实实际随主驱动携带的根数据与其声明 |
| clipboard-win 5.4.1、error-code 3.3.2、windows-win 3.0.0 | Windows 依赖，BSL-1.0，需逐项核对。是否向模型暴露剪贴板是独立的产品权限问题 |
| npm 版兼容桥、可选 perception 扩展 | 前者上游另列 MPL-2.0；后者包含 AGPL-3.0-only 检测模型。本次包里两者都未加入 |
| 其他 | 清单保留完整 SPDX 表达式，包括 MIT/Apache 选择、BSD、ISC、Unicode、Zlib 与组合许可。仓库原有的测试依赖例外不能自动沿用于运行时 |

## PiArc 对接审计

| 边界 | 当前实现与约束 |
|---|---|
| Harness、AHP | Pi 1.5.2。工具注册与 SDK 生命周期归 Agent Host。I/O 经 `agent-host/src/tools/core-io.ts`，协议单一来源 `crates/piarc-protocol`，经 `piarc-host` 的连接与会话路由。Computer 的工具与图片不需要另建模型循环 |
| 审批、Hooks 与中断 | `tool_io/policy/grants.rs` 的 claim 核对到同一连接及调用，`tool_io/browser.rs` 示范登记到会话 running、撤销和审计。Computer 还需逐动作核对目标、租约和披露。不能使用 Browser 的默认放行分类 |
| 任务与代理 | `piarc-core/src/tasks` 维护任务状态，`piarc-exec` 持有自有子进程树。驱动按需运行、禁遥测和自更新，安装包渠道沿用既有校验；模型网络仍经当前服务商配置 |
| Browser 与 TaskSpace | Browser Host 是沙箱 Chromium，主进程持有 Space/标签控制权，见 ADR-0089。JS、CDP、站点卡只对相应浏览器分区有效。桌面实例不能借用这份授权 |
| 事件、图片和会话 | `runtime/projector.ts` 投影，`harness/browser.ts` 给模型图片块，ADR-0093 把图写 session blob。Composer 和 Agent Host 检查视觉能力。桌面图像须先限定远端接收方、扩展、hooks、重放与留存范围，见 ADR-0121 |
| 目标提及 | `Composer.tsx`、`mention-plugin.ts`、`schema.ts` 共用文件与资源搜索、候选与 UTF-16 提及区间。Computer Use 设置启用后，在同一个输入器增加 `@应用名`。行为与验收见[设计增补](../architecture/addenda/computer-use.md#输入框的-应用名) |
| 系统隔离 | `crates/piarc-sandbox/src/seatbelt/agent-host.sbpl` 明确拒绝麦克风与摄像头。桌面 AX/录屏授权后的兄弟进程边界尚待验证。Windows 当前没有 Agent Host OS 沙箱（ADR-0057）。GUI 对 Shell、文件、网络的影响需在输入前决定 |
| 测试与打包 | L0–L4 分层、严格 mock 服务商、临时数据目录与发布包测试可以复用。macOS Forge 分层签名会重签新加的 Mach-O，需将固定摘要、保留上游签名的目录列入保留范围。Windows 需走现有 Velopack 目标布局 |

## 参考项目与评估方法

六个指定仓库均已存在。全部本地 checkout 的 origin、commit、根许可证文件与已跟踪源码目录见[清单](evidence/computer-use/reference-inventory.json)。下列 commit 是本机 remote 对应 checkout；Cua 的实际编译使用前述发行标签。来源仅作可追溯的行为研究，专有实现与提示词不复制。

| 本地目录 / remote | commit | 许可与实际参考范围 |
|---|---|---|
| [cua](https://github.com/trycua/cua) | `5328bc4d5c9f2cb393256fb13799453aabae1c51` | 根 MIT，子组件另审。Rust Driver、平台实现、契约、SDK、worker 生命周期 |
| [ZCode-CE](https://github.com/Zcode-CE/Zcode-CE) | `cf683c91083e9da719779138c194263e6b89b9ca` | Apache-2.0。电脑工具客户端、执行事件、停止和窗口收据；其 node_repl 入口不符合 PiArc 的权限归属。[设计说明](https://github.com/Zcode-CE/Zcode-CE/blob/main/docs/development/computer-use.md) |
| [UFO](https://github.com/microsoft/UFO) | `eae3c0a8d168c47cb10df0652e293e092eda1078` | MIT。UFO² UIA control detection 与 automator/puppeteer，参考不同原生控件的识别和验证 |
| [open-claudex-computer-use](https://github.com/OpenCodexLabs/open-codex-computer-use) | `ce313c1a292f0d737f26bfd8cd8837460e2d0a8d` | MIT。Swift Core、overlay 与 CLI/MCP；仅参考后台 AppKit 与可见指针行为 |
| [claude-quickstarts](https://github.com/anthropics/claude-quickstarts) | `4a4224bdf0e9cfb3332167b69c90457403813625` | MIT。图像缩放、任务确认与历史图像预算。演示的全屏和历史截图落盘不适用于产品默认值。[示例](https://github.com/anthropics/claude-quickstarts/tree/main/computer-use-best-practices) |
| [pi-agent-computer-use](https://github.com/alexshpunt/pi-agent-computer-use) | `a9fee69f503c593f5721f3c24486f4cbc2ed244d` | MIT。Windows 的动作验收与目标绑定；依赖自己的 Driver fork，其中的前台回退不能当上游能力 |
| [pi](https://github.com/earendil-works/pi) | `b4afdddf44e059c67ccf5097e5317d913521b470` | MIT。SDK 消息、工具与扩展；PiArc 集成以 lockfile 的 1.5.2 为准 |
| [codex](https://github.com/openai/codex) | `bda8fc3c042a6035e2349500e625633be0eeb454` | Apache-2.0。公开 feature/config、app-server 协议；不依赖产品私有 helper |
| [claude-code](https://github.com/claude-code-best/claude-code) | `963e0013184ecc1521289a0fc7d5da4bb6e45356` | 非官方复原仓库，根无 LICENSE，README 标注仅供研究。只作行为参照 |
| [ZCode](https://github.com/zai-org/ZCode) | `a4b4445141eb7d3b3e99eada9292775383bfc44e` | Apache-2.0，NOTICE 区分发行版与实际开源范围。参考桌面、CLI、适配层边界 |
| [PI-Desktop](https://github.com/vastsa/PI-Desktop) | `720bbe15de8d69aa4c921388cfae12e376151caf` | 根 LGPL v3 文本。仅参考 apps/desktop、apps/pi-host 与 crates/host-core 的责任分布 |
| [OpenClaudeDesktop](https://github.com/oleyyu/OpenClaudeDesktop) | `76fe0e1175d3a02929f91304d12c61ed61b789de` | 外层 MIT 不能代表提取的产品组件获得再分发许可；桌面设置与会话只作行为参考 |

### 开源 Codex 的 Harness 边界

以本地 `bda8fc3c042a6035e2349500e625633be0eeb454` 为高优先级 Harness 参考。该版本有稳定且默认启用的 `computer_use` feature。用户配置包含按 macOS bundle ID、Windows AUMID、发布者/产品名和可选 EXE 名区分的访问规则；托管要求另有限制锁屏使用及持久批准的字段。这些资料适合指导应用提及的身份消歧、策略配置与会话展示。显示名和图标仅用于选择。[feature](https://github.com/openai/codex/blob/bda8fc3c042a6035e2349500e625633be0eeb454/codex-rs/features/src/lib.rs) · [应用权限结构](https://github.com/openai/codex/blob/bda8fc3c042a6035e2349500e625633be0eeb454/codex-rs/config/src/computer_use.rs)

插件登记将统一 Computer Use 接入 `cua_repl`。协议识别该 MCP 工具，Guardian 整理有限的历史证据并视结果为不可信，TUI 对相邻的电脑操作分组，跨历史分页也测试了同样的投影。开源树中查到了这些协议和消费端，未找到独立封装 macOS 原生 AX、窗口截图与输入执行的完整驱动。不能仅凭 feature 默认开启断言独立安装 CLI 就有桌面操控能力。TUI 的 connector 提及属于已安装连接器，桌面产品选择本机应用的交互另以用户截图为准。[插件接入](https://github.com/openai/codex/blob/bda8fc3c042a6035e2349500e625633be0eeb454/codex-rs/plugin/src/bundled_hooks.rs) · [历史分组测试](https://github.com/openai/codex/blob/bda8fc3c042a6035e2349500e625633be0eeb454/codex-rs/tui/src/thread_transcript/computer_groups_tests.rs) · [桌面产品说明](https://developers.openai.com/training/walkthroughs/using-your-computer-and-browser)

OpenAI 的工具循环将动作执行放在调用方，要求限制环境并检查应用最终状态。Anthropic 的客户端工具由宿主执行，同样要求谨慎处理屏幕指令、敏感数据和有后果的操作。PiArc 将这些要求落到独立于模型的 Core 裁决与验收，使用现有多模型工具结果，不附加服务商专用循环。[OpenAI](https://developers.openai.com/api/docs/guides/tools-computer-use) · [Anthropic](https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool)

OSWorld 用可复现初态和应用级执行评估判任务成功。OSWorld 2.0 增加长程任务、部分得分和独立安全判定。Windows Agent Arena 提供真实 Windows 应用环境，OSWorld-MCP 把工具选择和 GUI 执行纳入同一评估。PiArc 应分别报告任务终态、步骤/耗时、未授权副作用、错误窗口、停止后输入及虚假成功。任务示例可让夹具独立读取编辑后的中文、滚动偏移或拖动后的对象位置。未运行这些公开榜单，未取得模型成功率。[OSWorld](https://arxiv.org/abs/2404.07972) · [OSWorld 2.0](https://arxiv.org/abs/2606.29537) · [Windows Agent Arena](https://arxiv.org/abs/2409.08264) · [OSWorld-MCP](https://arxiv.org/abs/2510.24563)

## 复现

从仓库根目录执行，需已安装项目锁定的 Node、Rust 与 macOS 命令行开发工具。Python 3.11+ 只用于开发者的打包脚本。新编译的 ad-hoc 包会获得不同的代码身份。固定已签名的测试包重启以验证授权变化。[Spike 源码](scripts/computer-use/)

```sh
mkdir -p tmp/computer-use-spike/upstream
git -C reference/cua archive cua-driver-rs-v0.68.0 libs/cua-driver/rust libs/cua/Cargo.toml libs/cua/Cargo.lock libs/cua/crates | tar -x -C tmp/computer-use-spike/upstream
driver_ws=tmp/computer-use-spike/upstream/libs/cua-driver/rust
mkdir -p "$driver_ws/crates/cua-driver-sdk/examples"
cp docs/research/scripts/computer-use/probe.rs "$driver_ws/crates/cua-driver-sdk/examples/piarc_probe.rs"
cargo build --locked --manifest-path "$driver_ws/Cargo.toml" -p cua-driver-sdk --example piarc_probe
cargo test --locked --manifest-path "$driver_ws/Cargo.toml" -p cua-driver-contract --lib
cargo test --locked --manifest-path "$driver_ws/Cargo.toml" -p cua-driver-sdk --lib worker::
```

取得 PyPI 元数据所指的 0.68.0 universal2 wheel 后，运行 `python3 docs/research/scripts/computer-use/stage.py <wheel> "$driver_ws/target/debug/examples/piarc_probe"`。脚本校验固定 SHA-256，并在临时目录输出新的测试包路径。用 `open -n -g -W "<测试应用>" --args --user-data-dir="<新建的空临时目录>"` 启动，读取目录内的 `spike-result.json`。测试包只记录夹具状态、权限与动作收据，既不写截图，也不选择个人窗口。上游契约单测 80 项通过，SDK worker 专项 18 项通过；两组结果均不计作真实 GUI 任务。

Windows x64 交叉检查使用仓库记录的 `CC_x86_64_pc_windows_msvc` 和 `AR_x86_64_pc_windows_msvc` C 占位入口运行 `cargo check --locked -p cua-driver-sdk --lib --target x86_64-pc-windows-msvc`，Rust 类型检查通过。在本机没有 Windows SDK 头文件的情况下，原生 C 编译在 zstd 的 `string.h` 处失败。此检查未链接或执行 Windows 程序。

Windows 11 交互桌面有单独的真夹具入口。在测试账号上用对应架构的 Python 3.11+ 运行 `py -3 docs/research/scripts/computer-use/windows_probe.py <本机架构的0.68.0-wheel>`。脚本校验固定归档哈希，只在临时目录解包，经官方 SDK 的私有 worker 操作自己启动的 WinForms 双窗口，并检查按钮计数和中文字段终态。未分发 UIAccess helper。这个探针仍待 Windows 实跑，覆盖范围仅为窗口发现、图片返回、元素点击与输入，不包含应用安装、真实模型、多 DPI、抢占和权限矩阵。

扩展版验收用 `python3 docs/research/scripts/computer-use/check_macos.py "<已经签名的测试应用>"`。程序每次启动新宿主，核对产物签名、夹具独立的输入与控件状态、像素采样以及前台观测。缺少对应结果时返回非零。同路径升级、尚未重授时返回 1，只通过了精确窗口发现、私有 worker 与回收三项。重授同一份 1.1.0 测试包后再次运行，退出码为 0，11 项均通过，握手 30 ms。两组记录分别保存在证据 JSON 的 `extendedQualificationAfterUpdate` 和 `extendedQualificationAfterRegrant`。

双应用串联测试可在仓库根目录用 `python3 docs/research/scripts/computer-use/paired_bundle.py stage "<已验证的 1.1.0 测试包>"` 创建一对固定签名的夹具，然后用 `python3 docs/research/scripts/computer-use/paired_bundle.py run "<输出目录>"` 检查。只对目录中的 `PiArc Computer Control Spike.app` 授予 AX 和录屏，同行的控制应用应保持未授权。`paired_bundle.py series "<输出目录>"` 顺序运行五次并保留每次退出码和独立前台观测；观察器只输出类别和相对毫秒。同一对构建重复运行时不重新 stage。本机未授权对照退出码为 1，夹具未收输入。授权后的 11 次结果（首次 1 次、固定复测两组各 5 次）完整保存在证据 JSON 的 `pairedHostAfterGrant`，包含首次失败。此结果支持开始驱动运行时开发；其他应用和失焦原因尚未经验证。
