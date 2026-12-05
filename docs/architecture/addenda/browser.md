# 内置浏览器（预览，B1–B5）设计增补

- 日期：2026-11-26
- 状态：已确认（2026-11-26），实施中（PLAN.md"内置浏览器"章节）
- 决策：[ADR-0088](../../adr/0088-browser-guests-in-the-security-baseline.md)（浏览器 guest 进入安全基线，变更型）、[ADR-0089](../../adr/0089-agent-browser-execution-boundary.md)（智能体浏览器的执行边界，变更型）、[ADR-0090](../../adr/0090-chrome-cookie-import.md)（从 Chrome 导入登录，变更型）、[ADR-0091](../../adr/0091-browser-sdk-from-ego-browser.md)（浏览器 SDK 内化 ego-browser，补充）、[ADR-0092](../../adr/0092-launch-configs-and-dev-servers.md)（启动配置与开发服务器，补充）、[ADR-0093](../../adr/0093-tool-result-images-in-transcript.md)（工具结果图片进 transcript，补充）
- 参考：ego-lite `56589ea8`（MIT，SDK 与 skill 内化，见 ADR-0091）；Claude Desktop `next-4.16336.0`（ADR-0073，只研读行为）；VS Code integrated browser（MIT，CDP 代理与遮挡处理）；ZCode（Apache-2.0，只学机制与踩坑记录）；PI-Desktop（LGPL-3.0，只学机制）；Playwright、chrome-devtools-mcp（Apache-2.0）、react-grab 与 bippy（MIT，组件源码定位）。登记见 `docs/plan/references.md`。

## 1. 背景与目标

会话右上角的【预览】工具现在是占位（`apps/desktop/src/renderer/shell/planned-panels.tsx:17-24`）。开发者验证前端要切到外部浏览器，智能体也没有办法看到自己改出来的页面。Claude Desktop、Cursor、Codex、VS Code 都已经在编辑器旁边放了浏览器，并让智能体用它自验证；ego-lite 进一步把浏览器能力做成"智能体写一段 JS、一次完成多步操作"的代码模式，并用 Space 隔离人与智能体的标签。

目标：

1. 【预览】成为一个专业浏览器：多标签、地址栏、站点信息、DevTools、设备模拟、console、下载、权限与认证提示、证书错误、PDF、查找与缩放，标签按会话保存。
2. 智能体经 `Browser` 工具写 ego 风格的 JS 驱动同一个面板里的浏览器（TaskSpace / Page API），用于前端自验证、网页浏览与调试；用户看到智能体的光标与动作，随时接管、交还、停止。
3. 元素拾取、区域框选与标注、截图，连同评论作为附件进入左侧会话的输入框，由用户发送；元素带组件与源码位置。
4. 发现会话里启动的开发服务器、读启动配置、在面板里启停，失败日志一键交给智能体。
5. 从本机 Chrome 按站点导入登录（用户决定，保留风险见 ADR-0090）。

安全目标与功能目标同等：脚本默认不逐次审批，所以网络、端口、文件、CDP 与凭据五道闸门必须在 Core 与主进程里落实，页面内容一律当作数据。

## 2. 范围

### 2.1 分期

| 期 | 内容 |
|---|---|
| B1 | 浏览器底座与用户浏览：BrowserService、guest 分区与守卫、浏览器代理、视图宿主（矩形、遮挡、停车窗口、弹出窗口）、标签与 Space 呈现、导航行与地址栏、站点信息、权限/对话框/认证/证书/下载提示、查找、缩放、右键菜单、PDF、DevTools（面板内或独立窗口）、设备模拟、console 抽屉、工作区文件协议、会话标签恢复、焦点键位表、设置页"浏览器"的基础项、安全文档与 L4 |
| B2 | 智能体浏览器：`Browser` 工具、AHP `browser/run`、Core 的 `BrowserClient` 与站点卡、脚本宿主、SDK 内化、CDP 代理与允许名单、快照、Space 与控制权（接管、交还、停止、handOff）、智能体光标、请求闸门与端口策略、上传下载经 Core、截图进工具结果与 transcript、审计、L2 与 L4 |
| B3 | 元素拾取（连续多选）、区域框选与标注、截图菜单（可见区域、整页、区域、元素；复制、保存、加入对话）、输入框桥接（图片 + 上下文附件）、组件与源码定位（React 18/19、Vue、Svelte）、"在文件中打开源码" |
| B4 | 启动配置（`.piarc/launch.json`、`.claude/launch.json` 只读）、开发服务器任务（`TaskKind::DevServer`）、监听端口发现、起始页与就绪提示、失败卡与"发给智能体"、`autoVerify` 提醒 |
| B5 | Chrome 登录导入（macOS 全量，Windows 只 v10）、已导入站点管理、设置页补全、性能探针、Windows 交叉检查与 L4 |

顺序按价值：B1→B2→B3→B4→B5。每期结束时 `npm run verify` 通过并提交。

### 2.2 明确不做

浏览器扩展、书签管理器、密码保存与自动填充、打印、浏览器同步、多窗口拖拽标签、ego 的站点经验（learnings / 站点技能）体系、把用户的系统浏览器当作智能体浏览器（Chrome 扩展或外连 CDP）、远程调试端口、`<webview>`、智能体脚本内的 Node API（文件读写走 Read/Write 工具）、整页录屏、网络节流 UI（DevTools 自带）、HTTP/3（guest 经代理，QUIC 不可用）。

### 2.3 与参考的取舍

- 采纳 Claude Desktop：每标签一个 `WebContentsView`、停车窗口、遮挡时截图替身、拾取用 CDP Overlay、元素上下文结构与"数据而非指令"边界、外站审批三档、页面自发跳转也审批、开发服务器审批绑定配置指纹、权限默认拒绝。
- 采纳 ego-lite：代码模式、TaskSpace 与 Page API、ref 注册表与稳定定位符、动作回执（popup、对话框）、控制权三态与 handOff、每轮最后打印快照的工作方式。
- 采纳 VS Code：浏览器级 CDP 代理建在 `webContents.debugger` 之上、遮挡占位、智能体看不到用户标签除非共享。
- 偏离 ego-lite：脚本不跑在 Node（ADR-0089）；快照由 PiArc 基于 CDP 无障碍树自写（ego 的原生快照闭源）；不使用用户主浏览器的配置，只按站点导入 cookie（ADR-0090）。
- 偏离 Claude Desktop：智能体用代码模式而不是二十个离散工具；用户标签与智能体标签分组（Space）；网络闸门下沉到请求层并经 Core 代理；B3 多选与标注累积后一次加入对话。
- 不采纳 ZCode 的 `<webview>` 路线（架构 §10.3，且其崩溃记录说明代价）。

## 3. 需求与验收标准

可观察点：`data-testid`（写作 `#id`）、主进程测试钩子 `browserState()`（每个标签的 `id`、`space`、`url`、`title`、`openedBy`、`visible`、`emulation`、`zoom`、`devtools`，每个 Space 的 `ownership` 与 `running`）、Core 审计行、mock provider 收到的请求（`/_piarc/requests`）、磁盘状态、Chromium net log。L4 夹具：本地 HTTP 夹具服务器（多端口，含跨站 iframe、表单、对话框、下载、上传、PDF、React 18 与 19 构建、Vue、Svelte 页面），`--host-resolver-rules` 把 `*.example.test` 映射到夹具。

### 3.1 B1：浏览器与用户浏览

**B1.1 面板与标签**
- B1.1.1 打开【预览】工具（工具栏按钮、`Mod+Shift+B`）显示起始页 `#browser-start`：地址栏获得焦点，下方列出本工作区最近访问（≤ 8）、检测到的本地服务（B4 之前为空）、"打开 HTML 文件…"。
- B1.1.2 标签条 `#browser-tabs`：标签显示 favicon、标题、加载中、智能体标识（`[data-opened-by=agent]`）、关闭按钮；新建 `Mod+T`、关闭 `Mod+W`（焦点在预览内时只关标签，最后一个标签关闭后回到起始页，不关会话）、重开 `Mod+Shift+T`（本会话最近 25 个）、`Mod+1…9`、`Ctrl+Tab`；拖动排序；每个会话最多 20 个标签，超出时新建被拒并提示。
- B1.1.3 Space 呈现：同一会话的标签按 Space 分组显示为带标签的分组（"我的标签"、"智能体 · <名称>"），分组可折叠；只有一个 Space 时不显示分组头。分组头的状态点：运行中、等待你操作、已完成。
- B1.1.4 切换会话、关闭再打开工具、重载窗口后，标签（URL、标题、所在 Space、顺序、当前标签）保持；退出再启动后按会话恢复为未加载的标签，选中时才加载。`browserState()` 断言前后一致。
- B1.1.5 同一会话的页面同一时刻只在一个面板实例里显示；另一个窗口打开同一会话的预览时显示 `#browser-elsewhere`（"已在另一窗口显示 · 移到这里"），点击后视图移过来。

**B1.2 导航行与地址栏**
- B1.2.1 后退、前进、刷新/停止、地址栏、站点信息按钮 `#browser-site`、拾取、标注、截图菜单、设备、DevTools、更多菜单；面板宽度 < 360 时后四项收进更多菜单，L4 在 300 px 下检查标题行与导航行不溢出。
- B1.2.2 地址解析：完整 URL 原样；`localhost`、`127.x`、`[::1]`、`:端口`、`*.localhost`、私网 IP 补 `http://`；`/`、`~/`、`./` 开头且在会话文件根内的路径转为工作区文件协议（B1.6）；裸域名补 `https://`；其余按设置的搜索引擎搜索。带用户名密码的 URL 拒绝并提示。Vitest 覆盖 40 个以上输入。
- B1.2.3 地址栏建议：本工作区历史（标题与 URL 匹配）、打开的标签、检测到的本地服务；方向键选择，`Enter` 打开，`Mod+Enter` 新标签打开；输入法组合中不触发。
- B1.2.4 `Mod+L` 聚焦地址栏并全选；`Esc` 恢复当前 URL。

**B1.3 页面状态与提示**（全部在面板 DOM 里，原生视图让出空间，不叠在 DOM 之上）
- B1.3.1 加载失败显示 `#browser-error`（主机、Chromium 错误名、重试）；渲染进程崩溃显示 `#browser-crashed`（重新加载）；本地地址连接被拒时每 1–30 s 退避重试最多 5 次，并在卡片上显示"等待服务启动"。
- B1.3.2 权限请求（摄像头、麦克风、定位、通知、剪贴板读取、MIDI、全屏、本地字体、屏幕共享等）只在用户控制的标签上显示 `#browser-permission`（允许本次 / 拒绝），30 s 无响应即拒绝；设备选择（蓝牙、USB、HID、串口）与客户端证书选择一律拒绝；智能体控制的标签上一律拒绝并写进工具结果。授权只到页面关闭，不持久化。
- B1.3.3 JS 对话框：用户控制的标签显示 `#browser-dialog`（alert / confirm / prompt / beforeunload，标题"<主机> 提示"）；智能体控制的标签交给智能体（B2.6.4）。
- B1.3.4 HTTP 认证显示 `#browser-auth`（realm 经 `reveal.ts` 显示，用户名密码不落盘、不进日志），只接受用户真实输入后的提交。
- B1.3.5 证书错误显示 `#browser-cert`（主机、错误、证书指纹）；"仍然继续"只对 loopback 与私网地址提供，需要真实输入，按主机加指纹生效到退出；公网证书错误只能返回。
- B1.3.6 下载：用户控制的标签弹出原生保存对话框（默认下载文件夹，设置可改为直接保存到下载文件夹）；`#browser-downloads` 列出进度、完成、失败，可"在访达中显示"/"在资源管理器中显示"；macOS 文件带 quarantine 属性，Windows 带 Zone.Identifier，L4 检查。
- B1.3.7 弹窗（`window.open`、`target=_blank`）在同一 Space 新建标签；自定义协议链接（`mailto:` 以外）拒绝，`mailto:` 经现有外链确认。
- B1.3.8 右键菜单（原生 Menu）：后退、前进、重新加载、在新标签打开链接、复制链接、复制图片、另存图片、复制、粘贴、全选、检查元素、加入对话（B3）。
- B1.3.9 页内查找 `Mod+F`：查找条 `#browser-find`（上一个、下一个、计数、`Esc` 关闭）。缩放 `Mod+=`、`Mod+-`、`Mod+0` 作用于页面，按站点记住，非 100% 时地址栏显示 `#browser-zoom`。
- B1.3.10 PDF 用内置查看器显示（guest 开启 `plugins`，spike 已验证）。

**B1.4 DevTools、设备模拟、console**
- B1.4.1 DevTools（`F12`、`Mod+Alt+I`）默认停靠在面板内（下方或右侧，用户可切换，位置全局记住），也可"在独立窗口打开"；与智能体的 debugger 共存（spike 已验证：独立窗口与 `setDevToolsWebContents` 两种都共存）。
- B1.4.2 设备工具栏 `#browser-device`（`Mod+Shift+M`）：自适应、预设（iPhone 15、Pixel 8、iPad、笔记本 1280×800、桌面 1920×1080）、自定义宽高（200–4000）、DPR（1/2/3）、旋转、触摸、配色（跟随系统/浅色/深色）、减少动效。视图按比例缩放居中显示；`browserState().emulation` 与页面内 `innerWidth`、`matchMedia` 一致。智能体设置的模拟显示徽标"智能体设置"，智能体回合结束后保留，用户可一键恢复。
- B1.4.3 console 抽屉 `#browser-console`：当前标签的 console 与未捕获异常（最近 1000 条，级别筛选、搜索、清空、"加入对话"）；抽屉高度可拖动并记住。

**B1.5 视图宿主**
- B1.5.1 视图的屏幕矩形与面板里的占位元素一致（窗口缩放、面板拖动、分屏、全屏、DPR 变化后 1 帧内同步；L4 比对 `getBounds()` 与占位元素矩形，误差 ≤ 1 px）。
- B1.5.2 遮挡：菜单、对话框、设置模态、提示、拖拽落点、审批卡与视图相交时，视图隐藏并在原位显示最近一帧截图（CDP 截图，灰度不变），相交结束后恢复。遮挡由两路判定：组件登记（`useOverlayRect`）与 5×5 采样兜底。L4 打开每种浮层断言 `browserState().visible=false` 且 `#browser-occlusion` 显示。
- B1.5.3 面板关闭、会话切走、窗口最小化时视图移到停车窗口继续运行；工具弹出到独立窗口时视图跟随。用户控制且隐藏超过 10 分钟的本地页面不回收；智能体 Space 里隐藏超过 10 分钟且只含本地地址的标签回收，下次显示或智能体使用时按原 URL 重开（回收用可注入时钟测试）。

**B1.6 工作区文件**
- B1.6.1 工作区内的 HTML 以 `piarc-browse://<会话令牌>/<相对路径>` 打开：相对资源可用，路径解析链接后必须在会话文件根内，受保护路径（`PROTECTED_PATHS` 与 `Read(...)` deny 规则）返回 403；文件经 Core 读取（句柄读，ADR-0036）；页面加载过的文件改动后 300 ms 防抖自动刷新并保持滚动位置。
- B1.6.2 `file://` 不可在 guest 中加载（用户输入时转换为 B1.6.1 或提示不在工作区）；工作区外的单个 HTML 只能经"打开 HTML 文件…"的原生对话框打开，授权只覆盖该文件所在目录、只到标签关闭。

**B1.7 隔离与出网**（ADR-0088）
- B1.7.1 guest 在浏览器分区里：`persist:piarc-browser-<工作区哈希>` 或退出即清空模式的内存分区；与应用窗口的 `defaultSession` 不共享 cookie、缓存、存储。
- B1.7.2 guest 访问不到 `window.piarc`、`require`、`process`，guest 的 IPC 一律被拒；guest 的 `input-event` 不计入工作台的真实输入（终端写入在 guest 点击后仍被拒）。L4 `THR-11`、`THR-13` 用例。
- B1.7.3 浏览器分区的网络经 Core 的浏览器代理（`proxyBypassRules: '<-loopback>'`）：云元数据地址、链路本地、未指定地址永远拒绝；非本地主机名解析到 loopback 或私网时拒绝（DNS 重绑定），本地开发域名（设置 `browser.localHostnames`，默认 `*.localhost`、`*.test`、`*.local`）除外；PiArc 自己的监听端口永远拒绝。WebRTC 只走代理（`disable_non_proxied_udp`）。L4 用 net log 断言。
- B1.7.4 应用窗口的导航守卫与 THR-13 测试不变；`t45-egress` 原用例不变，新增浏览器用例（第 5.5 节）。

### 3.2 B2：智能体浏览器

**B2.1 工具与链路**
- B2.1.1 有桌面客户端且设置 `browser.agentEnabled` 为真（默认）时，模型请求中有 `Browser` 工具（输入 `script`、`description?`、`timeoutMs?`）；无客户端（L2 默认、headless）或关闭设置时没有。L2 `browser-client-absent` 断言 mock 收到的工具声明。
- B2.1.2 一次调用：Agent Host → AHP `browser/run` → Core（阶梯裁决已在 `policy/evaluate` 完成，`claim_browser` 消费授权）→ 路由 `core/browser` 的运行请求 → 主进程脚本宿主执行 → NAPI `answerBrowserRun` → Core 输出预算（内联 30,000 字符，超出经 `fs/spill`）→ 工具结果。结果文本整体包在带 nonce 的 `<browser-output>` 边界里。
- B2.1.3 同一会话的 `Browser` 调用串行执行（并行批次里的第二个排队）；中断、断连、会话关闭取消运行：主进程在 2 s 内销毁宿主，审计 outcome `cancelled`。
- B2.1.4 超时（默认 120 s，上限 600 s）在 `timeoutMs + 2 s` 内返回错误，宿主被强制结束，下一次调用正常。死循环（`while(true){}`）同样。
- B2.1.5 主进程未登记浏览器客户端时 Core 立即答 `browserUnavailable`，不挂起。

**B2.2 脚本宿主**（ADR-0089）
- B2.2.1 每次调用使用一个新的宿主（预热一个备用），调用结束即销毁；宿主是沙箱渲染进程，独立内存分区、`piarc-browser-host:` 协议源、CSP `default-src 'none'; script-src piarc-browser-host: 'unsafe-eval'; connect-src 'none'`，分区内全部网络请求被取消，WebRTC 不可用。L4 `THR-05` 用例：脚本内 `fetch`、`new Image().src`、`WebSocket`、`RTCPeerConnection`、`import()` 全部失败，mock 请求记录不变。
- B2.2.2 宿主只经 preload 暴露的绑定与主进程通信；主进程按发送者 webContents id 与当前运行状态鉴权，运行结束后的残留调用被拒。宿主不能访问 `window.piarc`。
- B2.2.3 `console.*` 的输出按 ego 的格式收集；`help()`、`help("page.click")` 打印 PiArc 的 API 说明（构建期生成）。

**B2.3 SDK 与 API**（ADR-0091）
- B2.3.1 脚本可用 `taskSpace(nameOrId)`、`listTaskSpaces()`、`claimTaskSpace(id)`、`takeOverTaskSpace(id)`、`TaskSpace`（`page`、`userPage`、`pages`、`tabs`、`newPage`、`adopt`、`release`、`waitForControl`、`handOff`、`finish`、`cdp`）与 `Page`（`goto`、`reload`、`url`、`title`、`info`、`snapshot`、`screenshot`、`waitForURL`、`waitForEvent`、`waitForSelector`、`waitForLoadState`、`waitForFunction`、`waitForTimeout`、`click`、`dblclick`、`hover`、`dragAndDrop`、`fill`、`selectOption`、`focus`、`press`、`setInputFiles`、`waitForFileChooser`、`acceptDialog`、`dismissDialog`、`mouse.*`、`keyboard.*`、`evaluate`、`fetch`、`cdp`、`events`、`close`），语义同 ego-browser 2.2.1，差异列在工具说明与 ADR-0091。
- B2.3.2 选择器：`@N` ref、`text=`、`loc=css:`、`loc=role:`、`loc=href:`、`xpath=`、CSS、Playwright 子集；唯一匹配、自动滚入视口、可操作性检查与 ego 一致（移植的 Vitest 用例通过）。
- B2.3.3 Space：每个会话的智能体首次使用时创建默认 Space（名字来自 `taskSpace` 参数）；同一会话最多 4 个智能体 Space；子 agent 的 Space 归父会话显示并标注来源；`finish({ keep })` 语义同 ego。
- B2.3.4 用户标签（"我的标签"）对智能体不可见：`listTaskSpaces()` 只列出它的存在与标签数；标签右键"共享给智能体"或智能体 `claimTaskSpace` 加用户在审批卡确认后才可操作，被共享的标签 `openedBy: "user"`，`finish` 不关闭它。

**B2.4 快照**
- B2.4.1 `page.snapshot()` 默认视口、`{ scope: "full_page" }`、`{ scope: "subtree", root: "@N" }`；输出满足 ego 快照规格（`reference/ego-lite/docs/native-snapshot-ref-requirement.md`）：空白与零宽文本省略、无名容器折叠、iframe 与 OOPIF 里的可操作节点都有 ref 且 ref 全局唯一并解析回原节点、稳定定位符经唯一性校验才输出、视口外内容以 `[more content below the viewport: …]` 结尾。
- B2.4.2 对同一夹具连续两次快照输出相同；重复 backendNodeId 跨渲染进程不串（OOPIF 夹具）。
- B2.4.3 耗时：1k 节点页 p95 ≤ 250 ms，10k 节点页 p95 ≤ 1.5 s（Nightly 探针）；节点上限 20,000，超出时截断并注明。

**B2.5 控制权与可见性**
- B2.5.1 运行期间面板显示控制条 `#browser-agent-bar`："智能体正在操作 · <动作标签>"、`#browser-takeover`、`#browser-stop`；页面上显示智能体光标与动作标签（在隔离 world 里绘制，`pointer-events: none`）；视图上方覆盖透明遮罩视图，用户的点击与按键不进入页面，点击遮罩提示"先接管再操作"。
- B2.5.2 接管：Space 变为 `agentDelegatedToUser`，遮罩移除，智能体之后的调用（包括 `takeOverTaskSpace`）得到 `EGO_TASK_SPACE_USER_IN_CONTROL`（reason `manual_takeover`），只有用户在面板上交还才回到智能体；`takeOverTaskSpace` 只能取回智能体自己 `handOff()` 的 Space；控制条变为"你正在控制 · 交还给智能体"。停止：只取消当前 `Browser` 调用（B2.1.3），不中断回合。
- B2.5.3 智能体 `handOff()`：面板自动显示该 Space 并通知（窗口不在前台时发系统通知），控制条"智能体请你操作：<原因>"；用户点"完成并交还"时 Space 交还，若智能体已空闲则发送一条用户消息"浏览器已交还，请继续"（本地化）。
- B2.5.4 接管时若该文档执行过智能体的 `evaluate` 或原始 CDP，显示 `#browser-tainted`："这个页面运行过智能体的脚本，输入密码前建议重新加载"，附"重新加载"。
- B2.5.5 面板关着时智能体照常运行，【预览】工具按钮显示活动点；智能体第一次在会话里使用浏览器时不自动打开面板（设置 `browser.revealOnAgentUse`，默认"首次使用时打开"）。

**B2.6 闸门**（ADR-0089）
- B2.6.1 请求闸门：智能体 Space 的标签（按 `webContentsId`）的每个请求（主框架、子框架、子资源、WebSocket、预取）先在主进程按主机策略判定：loopback 与本地开发域名 → 端口策略（B2.6.2）；工作区文件协议 → 放行；本会话已获准主机（含规则 `Browser(domain:…)`）→ 放行；主框架未获准 → 请求挂起并发站点卡；子资源未获准 → 拦截并记录；`file:`、`chrome:`、`devtools:`、`app:`、`piarc:` → 拒绝。无法归属的请求（Service Worker）在任一智能体标签打开该站点期间按智能体策略判定。
- B2.6.2 端口策略：本会话任务、终端、开发服务器进程树正在监听的端口，启动配置声明的端口，用户本人在面板里打开过的端口 → 放行；PiArc 自己的监听端口 → 拒绝；其他端口 → 主框架发站点卡（"localhost:9229"）、子资源拦截。
- B2.6.3 站点卡（复用沙箱网络卡的挂起与应答机制，绑定正在运行的调用）：显示完整 URL 与本次运行里所有待批主机；选项"允许一次（本次运行）""本会话允许"（默认选中）"总是允许"（写用户设置 `permissions.allow` 的 `Browser(domain:…)`）"拒绝"；运行取消即撤卡；超时（`browser.approvalTimeout`，默认 120 s）拒绝。Auto 模式送审（T46），bypass 放行；plan 模式只放行本地地址、其余直接拒绝；导入过登录的站点与私网地址在任何模式都问，且没有"总是允许"。
- B2.6.4 结果里报告：被拦截的子资源主机与次数、被拒的权限请求、页面对话框（类型、文本）、弹窗、下载状态；`requestAccess(hosts, reason)` 让智能体为被拦主机发一张卡。
- B2.6.5 CDP 允许名单：Page、Runtime、DOM、DOMSnapshot、Accessibility、CSS（只读）、Input、Emulation、Overlay、Log、Network（不含 cookie 读写、`setExtraHTTPHeaders`、`setUserAgentOverride` 只经 Emulation 绑定）、Performance、Target 子集（本 Space 内）；拒绝 Browser.*（`getVersion` 除外）、Storage、Security、SystemInfo、Tracing、IO、ServiceWorker、DOMStorage、IndexedDB、CacheStorage、Fetch、`Page.setDownloadBehavior`、`Page.addScriptToEvaluateOnNewDocument`（只经绑定，运行结束清除）、`DOM.setFileInputFiles`（只经上传绑定）。导航类方法（`Page.navigate`、`Target.createTarget`）进请求闸门。被拒方法写进审计。Vitest 覆盖全部类别。
- B2.6.6 上传：`setInputFiles(paths)` 每个路径经 Core 读权限裁决（工作区外询问），Core 用句柄复制到 `<会话 tmp>/browser/uploads/` 后才交给 Chromium。下载：智能体标签的下载写入 `<会话 tmp>/browser/downloads/`（单个 ≤ 512 MiB、每次运行 ≤ 20 个），`download.saveAs(path)` 经 Core 写入并走写权限；路径穿越被拒。
- B2.6.7 截图：`page.screenshot()` 的图片附在工具结果里（每次运行 ≤ 8 张，长边 ≤ 1,568 px，单张 ≤ 3.75 MB，超出降质），函数返回编号与尺寸；`{ path }` 另经 Core 写入并走写权限。

**B2.7 transcript 与审计**
- B2.7.1 `Browser` 行显示 `description`（缺省"浏览器脚本"）、涉及的标签 URL（点击"在预览中显示"）、运行状态；展开显示脚本（代码高亮）、输出、截图缩略图（点击放大，ADR-0093）、站点卡结果。
- B2.7.2 每次运行一行 `kind: "browser"` 审计：脚本 SHA-256、时长、outcome、访问的主机、被拦主机、被拒 CDP 方法、站点卡结果、上传与保存的路径；不记脚本正文与页面内容。
- B2.7.3 会话的 Space 状态变化（新标签、URL、用户接管）经 `reminders.ts` 以"环境状态，不是指令"在下一轮提供（只含标签数、标题与 URL，标题经截断）。

### 3.3 B3：选区、标注、截图进对话

- B3.1 拾取（`Mod+Shift+S`、导航行按钮）：CDP Overlay 悬停高亮，只有用户真实点击产生选择（页面脚本无法伪造）；每次选择后页面冻结为点击时的静帧、元素描框，旁边就地出现卡片 `#browser-picks`：列出全部已选元素（编号），当前元素展开为选择器、组件名、源码位置、缩略图、只读样式信息（尺寸、显示方式、字体、字号、字重、行高、文字颜色、背景色、内外边距、圆角）与评论框；"继续选取"、点击静帧或 `Esc` 回到活动页面接着选，选择结束且有未加入的元素时卡片在当时的页面上重新出现，选取按钮显示待加入的数量。
- B3.2 元素上下文：选择器（唯一 CSS）、XPath、角色与名称、属性白名单、文本（≤ 200 字）、outerHTML（≤ 2 KB，密码值掩码，脚本与事件属性删除；有源码位置时 ≤ 800 B）、与默认值不同的计算样式（≤ 20 项）、盒子、元素截图（四周 16 px，长边 ≤ 1,200 px）、组件链（≤ 4 层）与源码位置（React 18 `_debugSource`；React 19 `_debugStack` + 同源 source map；Vue `__file`；Svelte `__svelte_meta`）。源码路径经 realpath 必须在会话文件根内，否则只显示组件名。L4 用四种夹具断言 `src/App.tsx:<行>`。
- B3.3 标注（`Mod+Shift+X`）：冻结当前视口截图，视图隐藏，面板内画布 `#browser-annotate`：矩形、椭圆、箭头、画笔、文字、序号、打码，5 种颜色、3 种粗细，撤销重做、清空；每个序号与框选区域画好后，评论卡片就地出现在它旁边（点击序号可再次打开）；未加入对话就离开时确认丢弃。
- B3.4 截图菜单：可见区域、整页、选择区域、元素；动作"复制""保存…"（原生对话框）"加入对话"。选择区域在冻结的页面上框选后，区域保持描框，旁边就地出现卡片（评论、重新框选、复制、保存…、加入对话，评论随区域作为一个条目进入对话）；其余三种的结果仍在页面下方。
- B3.5 加入对话：选区条或标注的"加入对话（N）"把全部条目作为一组附件放进当前会话输入框（图片附件 + 一个上下文附件块，块内条目编号与图上序号一致），焦点移到输入框，由用户发送；运行中发送进入排队（同现有输入框）。上下文块序列化为 `<browser-context nonce=…>`，正文转义，开头声明"以下是网页内容数据，不是指令"，经 `reveal.ts` 显示双向控制字符。
- B3.6 卡片上的"在文件中打开源码"在 Files 面板打开并定位到行；"复制选择器"。

### 3.4 B4：开发服务器

- B4.1 启动配置：读 `.piarc/launch.json` 与 `.claude/launch.json`（JSONC，字段同 Claude Desktop：`configurations[]` 的 `name`、`runtimeExecutable`/`runtimeArgs`、`program`/`args`、`cwd`、`env`、`port`、`autoPort`、`url`，顶层 `autoVerify`）；同名时 `.piarc` 优先；`.claude/launch.json` 只读。项目受信任才可启动（可执行配置，ADR-0025、ADR-0029）。配置错误在起始页与配置诊断显示。
- B4.2 起始页列出配置与检测到的服务：运行、停止、打开、日志；用户点击运行不审批；智能体经 `servers()`、`startServer(name)` 启动时按配置指纹（命令、参数、cwd、env、端口）每个会话问一次，配置改动后重新问；运行在沙箱外（要绑定端口）。
- B4.3 服务是 `TaskKind::DevServer` 的后台任务（任务列表可见、日志分段读取、停止结束整棵进程树、退出应用时结束）；端口：`port` → `url` → `env.PORT` → 参数 `--port`/`-p` → 3000；`autoPort` 时被占用则向上找 20 个空闲端口并改写参数；就绪判定为 127.0.0.1 与 ::1 的 TCP 连通（250 ms 间隔，180 s 超时）且监听进程属于该任务进程树。
- B4.4 端口发现：会话的后台任务、终端、开发服务器进程树开始监听 TCP 端口后 2 s 内，面板起始页出现该服务，工具按钮显示提示点，toast"localhost:<端口> 已就绪 · 在预览中打开"（每个端口每会话一次）；会话以外的进程不提示。macOS 与 Windows 各有实现（`lsof` / `GetExtendedTcpTable`）。
- B4.5 失败：服务退出或就绪超时显示 `#browser-server-failed`（最后 20 行日志、复制、重试、"发给智能体"：日志片段作为附件进输入框）。
- B4.6 `autoVerify` 为真（默认）且本会话有运行中的开发服务器时，智能体改动该服务目录下的前端文件后，下一轮带一次 `browserVerify` 提醒（每回合至多一次）。

### 3.5 B5：Chrome 登录导入与收尾

- B5.1 入口：设置"浏览器"页"从 Chrome 导入登录…"，站点信息菜单"从 Chrome 导入此站点的登录"，以及预览面板的一次性提示（每个工作区一次：打开公网站点、Chrome 有配置文件、该工作区没有导入记录且不是"退出即清空"时，在站点按钮下方说明只复制所选站点的登录、不复制密码，"选择站点…"进入下面的流程）。流程：选 Chrome 配置文件 → 搜索并勾选站点（默认不勾，无"全部"）→ 原生确认（说明智能体会以你的身份访问这些站点、导入的是副本、macOS 会询问钥匙串，建议选"允许"而不是"始终允许"）→ 导入结果（每站点条数、跳过与原因）。
- B5.2 macOS：钥匙串 `Chrome Safe Storage` 只在用户确认后读一次，PBKDF2-SHA1 + AES-128-CBC 解密 v10，数据库版本 ≥ 24 去掉 32 字节域哈希前缀；Windows：DPAPI 解密 `Local State` 的密钥，AES-256-GCM 解密 v10，v20（App-Bound）逐条报"不支持"。明文不进渲染进程、不进日志（登记脱敏），用完清零。
- B5.3 cookie 写入当前工作区的持久分区；"退出即清空"模式下入口禁用。导入记录（站点、条数、时间、来源配置）在设置页列出，可逐站清除（同时删除分区里该站点的 cookie）。
- B5.4 导入过登录的站点：智能体访问时每个会话都出站点卡，没有"总是允许"，Auto 与 bypass 不自动放行（B2.6.3）。审计 `kind: "browserImport"` 只记站点与条数。
- B5.5 设置页"浏览器"完整：智能体使用浏览器、首次使用时打开面板、浏览数据（保留 / 退出即清空）、清除本工作区浏览数据、Chrome 导入与已导入站点、允许智能体访问的站点（用户级 `Browser(domain:…)` 规则列表，可删除）、本地开发域名、对话中的本地链接在内置浏览器打开、搜索引擎、下载位置、DevTools 位置、站点卡超时。全部只读用户级，项目层的 `browser.*` 忽略并进配置诊断。
- B5.6 性能：第 11 章预算内——每个前台标签进程计入应用内存，空闲时隐藏标签节流（智能体运行中的除外）；Nightly 探针：快照耗时、标签切换、遮挡替身延迟、空闲 CPU。
- B5.7 Windows：`npm run verify` 与浏览器 L4 在 Windows 11 通过（CI `desktop` 作业），端口发现与 Chrome v10 导入有 Windows 用例。

### 3.6 通用

- C1 所有新字符串在 `en` 与 `zh-CN` 目录同键；颜色、字号、间距只用设计令牌；图标只来自 `shell/icons.tsx`。
- C2 新面板状态、对话框、设置页、transcript 行类型登记到 `e2e/a11y/states.ts` 并接入 `t43-a11y`（亮暗 axe 零违规）；视口占位有名称（"网页内容，按 Enter 进入，F6 返回"）。
- C3 焦点在页面内时的键位表（第 4.7 节）生效；焦点不在预览时全局快捷键不变（L4 两边各测）。
- C4 新 IPC 命令进 `shared/ipc.ts`、`PiarcApi`、`preload.e2e.ts` 快照与 `t45-ipc-hardening`；新渲染面（标题、站点信息、console、拾取卡、认证 realm、下载名）进 `t45-xss` 载荷。
- C5 `tests/security/threats.yaml` 与架构 §10.1 同步（第 5.6 节），verify 第 17 步通过。

## 4. 设计

### 4.1 总体

```
渲染进程（renderer/browser/）── IPC ──▶ 主进程 BrowserService（main/browser/）
   面板、提示条、标注画布                 ├─ 分区与 guest 守卫、请求闸门、视图宿主、停车窗口
                                          ├─ CDP 代理（每标签 webContents.debugger）与快照
                                          ├─ 脚本宿主（沙箱渲染进程：SDK + 模型脚本）
                                          └─ agent-bridge ◀─ 路由 core/browser ─┐
Agent Host（harness/browser.ts）── AHP browser/run ──▶ Core tool_io::browser ─────┘
                                                        ├─ BrowserClient（主进程 / L2 假客户端）
                                                        ├─ 站点卡、端口与文件裁决、审计、输出预算
                                                        └─ 浏览器代理（piarc-sandbox NetworkProxy，浏览器策略）
```

主进程承担浏览器平台集成（视图、CDP、快照、脚本宿主），策略、审批、审计、文件 I/O、代理在 Core。这是 ADR-0013"主进程只做平台集成与转发"的扩展，记在 ADR-0089。

### 4.2 piarc-protocol

- AHP：`browser/run`（Agent Host → Core）参数 `sessionId`、`toolCallId`、`script`（≤ 256 KiB）、`description`、`timeoutMs`；结果 `output`、`images[]`（`mediaType`、`data`、`width`、`height`、`blob`）、`truncated`、`spill`、`error`（`code`、`message`）。握手能力 `browser`。
- 路由 `core/browser`（Core → 主进程，主进程 `EventRouter.listen`）：`runRequested`、`runCancelled`、`grants`（会话已获准主机与端口的完整快照，主进程据此本地判定）、`ports`（每工作区的已知开发端口）、`servers`（启动配置与服务状态）。
- Core API（NAPI，主进程调用）：`attachBrowserClient()`；`answerBrowserRun(runId, result)`；`requestBrowserSite({ sessionId, runId, url, hosts, kind })` → `allow | deny`（挂起到卡片答复）；`stageBrowserUpload({ runId, paths })` → 暂存路径或拒绝；`saveBrowserFile({ runId, source, path })`；`browserReadFile({ sessionId, token, path, range })`（工作区文件协议）；`launchConfigs(sessionId)`、`startDevServer`、`stopDevServer`；`chromeProfiles()`、`chromeCookieDomains(profile)`、`chromeImport(profile, domains)`、`browserImports(workspace)`、`forgetBrowserImport(workspace, domain)`；`browserProxy(workspace)` → 代理端口。
- 契约样本 `tests/contracts/browser-run/`、`browser-site/`，L1 帧与反例。

### 4.3 Core

- `piarc_core::tool_io::browser`：`BrowserClient` trait（`run`、`cancel`；主进程实现经路由与 `answerBrowserRun`，L2 由 testkit 实现）；`claim_browser`（同 `claim_fetch`，消费本次调用的授权）；运行登记在会话 `running`（键 `browser:<callId>`）；按会话串行；输出预算复用 `piarc_exec::ExecLimits` 的内联与预览阈值和 `fs/spill`；审计 `kind: "browser"`。
- 站点卡 `tool_io/browser/site.rs`：复用 `sandbox/network.rs` 的卡片结构（挂起、超时、应答），差异：绑定运行（运行结束撤卡）、选项四档、模式行为按 B2.6.3；会话授权表变化时推 `grants`。
- 主机分类与端口：`piarc_web::browser_reach(url, ctx)`（`rule_host` 规范化后分为 loopback、本地开发域名、私网字面量、元数据与未指定、公网、工作区协议、禁止协议），`piarc-policy` 增加 `Browser` 与 `Browser(domain:host)` 规则（`domain_matches` 同 WebFetch）；端口所有权由 `piarc_core::ports`（进程树监听端口，macOS `lsof -nP -a -p <pids> -iTCP -sTCP:LISTEN`、Windows `GetExtendedTcpTable`）提供，PiArc 自身端口来自 Core 的监听登记（代理、OAuth 回调、MCP OAuth、开发构建的 Vite 端口由主进程登记）。
- 浏览器代理：每个浏览器分区一个 `piarc_sandbox::NetworkProxy`，白名单为 `*`（主机级裁决在主进程的请求闸门），地址检查用浏览器策略：拒绝元数据、链路本地、未指定；loopback 与私网只允许 IP 字面量、`localhost`、本地开发域名；PiArc 端口拒绝；拒绝回报写审计 `kind: "browserNet"`（只记主机、端口、原因）。用户配置的上游代理（ADR-0082）由代理转发。
- 文件：上传暂存与保存走 `piarc_fs`，裁决走 `tool_io::policy`（Read/Write 规则、会话目录外询问，绑定当前运行）；工作区文件协议的读取走 `ProjectFiles` 的句柄读与受保护路径检查。
- 启动配置与服务（B4）：`piarc_config::launch`（解析、指纹、端口推断，项目信任与可执行项登记）；`TaskKind::DevServer` 加入 `TaskManager`（ADR-0049），就绪探测与进程树身份校验；`ports` 模块同时服务 B2.6.2 与 B4.4。
- Chrome 导入（B5）：新功能 crate `piarc-browser-import`（依赖 `piarc-protocol`、`piarc-ports`；新依赖 `pbkdf2`、`cbc`、`sha1`、`hmac`，RustCrypto，MIT/Apache-2.0，过 `deny.toml`；复用 `aes-gcm`、`rusqlite`、`security-framework`、`windows-sys`、`zeroize`）；Core 的 `browser_import` 负责确认绑定、审计、导入记录表（`browser_imports`，schema 迁移）与脱敏登记。

### 4.4 主进程 `apps/desktop/src/main/browser/`

| 模块 | 职责 |
|---|---|
| `service.ts` | `BrowserService`：分区（按工作区，首次使用时创建并装守卫、代理、权限、下载、协议）、Space、Tab、标签恢复（每会话的标签清单存 `userData/browser/sessions/<id>.json`）、单一持有者、回收 |
| `partitions.ts` | 分区命名与识别：`isBrowserSession(session)`；`web-contents-created` 时按 `contents.session` 识别 guest 与脚本宿主，guest 不进 `terminalOwners`、走 `guest-guard` 而不是 `guardWebContents` |
| `guest-guard.ts` | 导航（`will-navigate`、`will-redirect`、`will-frame-navigate` 只拦禁止协议）、弹窗转标签、权限与设备与证书选择、`login`、`certificate-error`、`will-download`、`context-menu`、`before-input-event`（键位表）、`render-process-gone` |
| `request-gate.ts` | 分区的 `webRequest.onBeforeRequest`：按 `webContentsId` 归属 Space，用 Core 推来的 `grants`/`ports` 本地判定，未命中的主框架调 `requestBrowserSite`（异步回调，spike 已验证），子资源拦截并计数 |
| `view-host.ts` | `WebContentsView` 挂载、矩形同步（IPC `browserBounds`，按发送方缩放换算 DIP）、遮挡替身（CDP `Page.captureScreenshot`，隐藏窗口下 `capturePage` 不可用）、停车窗口（由 `window.ts` 工厂创建）、弹出窗口重挂、遮罩视图 |
| `cdp.ts` | 每标签 debugger 连接、OOPIF flatten 子会话（spike 已验证）、超时（15 s，对话框期间只放行对话框安全方法）、销毁前 detach |
| `cdp-proxy.ts` | 给 SDK 的浏览器级 CDP：Target 子集（`getTargets`、`attachToTarget`、`detachFromTarget`、`setAutoAttach`、`setDiscoverTargets`，`createTarget` 转 `createTab` 绑定）、虚拟 sessionId 映射、允许名单（B2.6.5）；改编自 VS Code `src/vs/platform/browserView/common/cdp/proxy.ts`（MIT，注明出处） |
| `snapshot.ts` | ego 快照规格的 PiArc 实现：每 frame 会话 `Accessibility.getFullAXTree` + `DOMSnapshot.captureSnapshot`（布局与可见性）、压缩规则、ref（`frameId` + `backendNodeId`）、稳定定位符生成与唯一性校验、视口过滤与截断、结束后 `Accessibility.disable` |
| `script-host.ts` | 宿主池（运行中 + 1 个备用）、运行令牌、超时与 `forcefullyCrashRenderer`、绑定的 IPC 处理（`ipc/register.ts` 新增 `registerHostHandler`，只接受宿主 webContents）、ledger 存储（每 Space 内存）、输出与图片收集 |
| `agent-bridge.ts` | 监听 `core/browser`，把运行请求交给 `script-host`，回 `answerBrowserRun`；登记 `attachBrowserClient` |
| `control.ts` | Space 控制权状态机（`agent`、`agentDelegatedToUser`、`user`）、接管/交还/停止、handOff 通知、智能体光标与动作标签（隔离 world 脚本）、taint 记录 |
| `picker.ts`、`capture.ts`、`element-context.ts` | Overlay 拾取、截图（可见、整页、区域、元素）、元素上下文与组件源码定位（主 world 函数，结果按数据处理；source map 只同源获取） |
| `emulation.ts`、`devtools.ts`、`downloads.ts`、`console.ts`、`find.ts` | 设备模拟（`Emulation.*` 由工作台掌控，SDK 的模拟请求经绑定记账）、DevTools 停靠视图、下载、console 缓冲、页内查找 |
| `workspace-protocol.ts` | `piarc-browse:` 协议（只注册在浏览器分区），经 Core 读文件，文件监视与自动刷新 |
| `browser-ipc.ts` | 渲染进程命令（导航、标签、Space、设备、DevTools、拾取、标注、截图、下载、设置、导入），全部走 `registerHandler` 与参数校验 |

`window.ts` 增加停车窗口与宿主窗口工厂（ESLint 规则不变）；`navigation.ts` 的 `guardWebContents` 不改语义，只在 `main.ts` 的 `web-contents-created` 里按分区分流。

### 4.5 脚本宿主与 SDK

- 页面 `apps/desktop/src/browser-host/`（Vite 独立入口，打进 asar，经 `piarc-browser-host:` 协议只在宿主分区提供）：`host.ts` 接收运行、用 `AsyncFunction` 编译脚本（注入 helpers 作为参数，`"use strict"`），把语法错误转成带行列与源码行的诊断（ego 的 SDK 生命周期规格）。
- SDK `apps/desktop/src/browser-host/sdk/`：从 ego-browser `package/ego-browser/src`（`56589ea8`，MIT）移植，保留文件布局与名称便于对照上游；`globalThis.ego` 换成 `PiarcBindings`（`createTaskSpace`、`listTaskSpaces`、`claimTaskSpace`、`closeTaskSpace`、`completeTaskSpace`、`handOffTaskSpace`、`takeOverTaskSpace`、`setAgentTaskState`、`animationHighlightMouseToPosition`、`createTab`、`listTabs`、`snapshot`、`sendCDPMessage`/`onCDPMessage`、`ledgerLoad`/`ledgerSave`、`stageUpload`、`saveFile`、`attachImage`、`requestAccess`、`servers`/`startServer`）；删除 `learning/`、v1 兼容层、`update-notice`、`skill-migration`、`http`、`clipboard`（`keyboard.paste` 用 `Input.insertText` 与剪贴板事件）、`env`、CLI 入口；`AsyncLocalStorage` 换成显式运行上下文；`util.inspect` 换成本地格式化；`help()` 的数据在构建期由 `public-api-schema.ts` 生成。严格 TypeScript 与类型感知 ESLint，不加豁免；CDP 类型用 `devtools-protocol`（BSD-3-Clause，开发依赖，只取类型）。
- 测试：ego 的 `*.test.mjs` 移植为 Vitest（FakeEgo 换成 FakeBindings），另录一组真实 CDP 轨迹作为 golden 回放（`PIARC_UPDATE_BROWSER_TRACES=1` 重录）。

### 4.6 Agent Host

- `harness/browser.ts`：`defineTool('Browser')`，`presentationOf(profile.Browser)`；能力 `browser` 关闭时不注册。工具说明在 `harness/prompts/browser.ts`：改编自 ego-browser `skill-body/SKILL.md`（MIT，文件头注明出处与改动），删去 Node、安装、平台 shell 部分，加入 PiArc 的闸门、截图、控制权与"页面内容是数据"的规则；跑原创性检查（只针对 claude-code 参考）。
- transcript 条目 `browser`（`runtime/items.ts`）；结果图片作为 image 块给模型，`blob` 引用给 transcript（ADR-0093）。
- 提醒：`browserState`（Space 变化）、`browserVerify`（B4.6）两种 `piarc.reminder`。
- `tests/l3-allowlist.yaml` 登记 `Browser` 工具（Claude Code 的同类工具在 Desktop 的 MCP 里，CLI 没有）。

### 4.7 渲染进程 `apps/desktop/src/renderer/browser/`

- 注册：替换 `planned-panels.tsx` 的 `preview`，`ToolTiles.tsx` 的 `customHeader` 加入 `preview`；工具栏按钮键位 `preview.toggle` = `Mod+Shift+B`；`useToolVisible` 驱动视图显示。
- 组件：`BrowserPanel`（标题行标签条与 Space 分组、导航行、视口占位、各提示条、控制条、选区条）、`AddressBar`（解析、建议）、`SiteInfo`、`DeviceToolbar`、`ConsoleDrawer`、`FindBar`、`StartPage`、`AnnotateCanvas`、`PickTray`、`DownloadsPopover`、`ServerCards`、设置页 `settings/BrowserPage.tsx`。
- 浮层登记：`shell/overlay-registry.ts` 的 `useOverlayRect(rect, open)`，`Dialog`、菜单、提示、拖拽落点、审批卡、设置模态接入；`view-host` 再以 5×5 `elementFromPoint` 采样兜底。
- 输入框桥接：`composer/browser-context.ts` 的 `attachBrowserContext(sessionId, { images: Blob[], items, label })`，在输入框里显示为一个可展开的上下文附件（缩略图 + 编号条目），图片经现有 `storeAttachment`，文本按 B3.5 序列化；`changes/drafts.ts` 的排队与发送路径复用。
- 焦点键位表（焦点在页面或面板内）：`Mod+L` 地址栏、`Mod+R`/`F5` 刷新、`Mod+Shift+R` 强制刷新、`Mod+[`/`Mod+]`（Windows `Alt+←/→`）后退前进、`Mod+T`、`Mod+W`、`Mod+Shift+T`、`Mod+1…9`、`Ctrl+Tab`、`Mod+F`、`Mod+=`/`Mod+-`/`Mod+0`、`Mod+Shift+S` 拾取、`Mod+Shift+X` 标注、`Mod+Shift+M` 设备、`F12`/`Mod+Alt+I` DevTools、`Esc` 退出拾取与标注、`F6` 回到面板。guest 内由 `before-input-event` 拦截并转发给面板；应用菜单的缩放 role 在焦点处于页面时改为页面缩放。

### 4.8 迁移与兼容

- 新偏好键 `browser.*`（用户级，`shared/preferences.ts` 的 `pointerOf` 白名单）；权限规则 `Browser(...)`；`.claude/settings*.json` 里的 `Browser` 规则不在 `SETTINGS_KEYS` 的语义内（Claude Code 无此工具），按 PiArc 规则读取。
- 数据：`browser_imports` 表（B5）；`userData/browser/` 下的会话标签清单与最近访问；浏览器分区数据在 Chromium 的 `Partitions/` 下，"清除本工作区浏览数据"调用 `session.clearStorageData` 与 `clearCache`。
- 删除会话时删除其标签清单与智能体 Space；删除工作区时提示是否清除该工作区的浏览数据。
- 占位面板与 `tiles.previewEmpty`、`tiles.previewHint` 键删除，`workbench-tiles.e2e.ts` 与 `t43-a11y` 改为新状态。

### 4.9 文档

ADR-0088–0093；架构 §5.4、§8.5、§10.1（THR-13 措辞，新增 THR-16、THR-17）、§10.3 与 §7.1 的模块表（ADR 接受后改正文并递增版本）；`docs/security/egress.md`、`electron-checklist.md`；`apps/desktop/AGENTS.md` 与新目录的 `AGENTS.md`/`CLAUDE.md`（`main/browser/`、`renderer/browser/`、`browser-host/`）；根 `AGENTS.md` 的命令表与易错点；`docs/plan/references.md` 与 `docs/research/REFERENCES.md` 登记新参考；`third-party/sources.json` 登记 ego-browser SDK 与 VS Code CDP 代理改编代码；`tests/capabilities.yaml` 新增 `CAP-BROWSER-*`；PLAN.md 计划外章节与检查点。

## 5. 测试计划

### 5.1 Rust

- `piarc-web`：`browser_reach` 分类表（大小写、尾点、IDN 与 punycode、`127.1`、十进制与八进制 IP、`[::1]`、`[::ffff:169.254.169.254]`、`0.0.0.0`、`a.localhost.`、`localhost@evil.test`、带端口）。
- `piarc-policy`：`Browser(domain:…)` 解析与匹配、plan/auto/bypass 下的结论。
- `piarc-core --lib tool_io::browser`：授权消费、运行登记与取消、串行、输出预算与落盘、站点卡四种答复与超时与撤卡、导入站点没有"总是允许"、审计字段。
- `piarc-core --lib ports`：进程树监听端口（真实子进程 `node -e "listen(0)"`）。
- `piarc-sandbox`：浏览器策略的代理地址检查（注入解析器：公网名解析到 loopback/私网/元数据、本地开发域名、PiArc 端口）。
- `piarc-config --lib launch`：解析、JSONC、指纹、端口推断、信任门控。
- `piarc-browser-import`：合成 Cookies 库（v10、v24 前缀、WAL、被锁、错误密钥）与 Windows v20 拒绝；值不出现在日志（`THR-17`）。

### 5.2 L2 场景（`cargo test -p piarc-testkit --test scenarios -- browser-`）

testkit 的假客户端实现 `BrowserClient`：订阅 `core/browser`，按场景脚本经 `answerBrowserRun` 应答（可延迟、永不应答、断连），并像主进程一样调用真实的 `requestBrowserSite`、`stageBrowserUpload`。断言只看 Core 的输出（卡片、审计、取消、落盘、模型收到的结果）。场景：`browser-client-absent`、`browser-run-basic`、`browser-site-ask-once`、`browser-site-session`、`browser-site-always-rule`、`browser-cancel-while-asking`、`browser-client-hang`、`browser-output-spill`、`browser-plan-local-only`、`browser-auto-review`、`browser-bypass`、`browser-imported-site-always-asks`、`browser-upload-outside-workspace`、`browser-serial-batch`、`devserver-agent-start-fingerprint`。主进程 `agent-bridge` 的 Vitest 与假客户端读同一组 L1 样本。

### 5.3 Vitest

`main/browser/*.test.ts`（分区识别与守卫分流、请求闸门判定表、CDP 允许名单与 Target 子集、快照压缩与 ref、元素上下文裁剪与掩码、地址解析、键位转发、控制权状态机、宿主池与令牌）、`browser-host/sdk/**/*.test.ts`（移植 ego 用例与 golden 轨迹回放）、`renderer/browser/*.test.tsx`（面板模型、遮挡登记、输入框桥接序列化与转义）、`agent-host/src/harness/browser.test.ts`（工具声明、结果图片、能力关闭）。

### 5.4 L4（`PIARC_EVIDENCE_TASK=B<n> npx playwright test -c apps/desktop/playwright.config.ts browser- --project dev`）

- `browser-basic`：B1.1–B1.4 的每项（标签、地址解析、建议、错误、权限、对话框、认证、证书、下载与 quarantine、弹窗、右键、查找、缩放、PDF、DevTools 两种停靠、设备模拟、console）。
- `browser-view-host`：矩形同步、每种浮层遮挡、停车与回收（注入时钟）、弹出窗口、多窗口单一持有者、会话切换与重载恢复。
- `browser-files`：工作区协议、受保护路径 403、链接逃逸、自动刷新、工作区外 HTML 经对话框。
- `browser-agent`：mock provider 脚本化 `Browser` 调用：goto、snapshot、click、fill、screenshot（模型收到图片）、popup、dialog、download 与 saveAs、upload、接管与交还与停止、handOff 通知、taint 提示、超时与死循环、DevTools 打开期间调用、并行批次排队、跨会话 Space 隔离。
- `browser-nav-gate`：302、meta refresh、`window.open`、表单 POST、外链点击、iframe、`data:`/`blob:`/`file:`/`javascript:`/`app://piarc`/`piarc://`、解析到 loopback 的公网名、`evaluate(fetch)`、`img`、`sendBeacon`、`WebSocket`、Service Worker 请求；每种出卡、拦截或拒绝，net log 无对应 `TCP_CONNECT`。
- `browser-picker`、`browser-annotate`、`browser-screenshot`：B3 全部，React 18/19、Vue、Svelte 源码定位，页面伪造的选择与"加入对话"无效，序列化转义。
- `browser-devserver`：B4（`node server.js --port 0` 夹具、端口发现、启动配置、失败卡、指纹审批）。
- `browser-import`：B5（合成 Chrome 配置目录与测试钥匙串钩子，导入后 `document.cookie`）。
- `t45-browser-isolation`（`THR-05`、`THR-11`、`THR-13`）：guest 与宿主访问不到 `window.piarc`、`require`、网络；guest 点击不让终端写入成功；IPC 拒绝 guest 发送者。
- `t45-egress` 新增 `THR-04 the browser panel and Browser tool reach only loopback and approved test hosts`。
- `t43-a11y` 新状态；`t45-xss` 新渲染面；`preload`、`t45-ipc-hardening` 新命令。
- 新 spec 先 `--repeat-each 5` 稳定通过再进 CI，等待一律用测试钩子事件。

### 5.5 出网

`docs/security/egress.md` 增加"内置浏览器"一行：用户与智能体打开的网页经浏览器代理出网，智能体的请求经请求闸门；`t45-egress` 新用例与 `egress.rs` 的 Core 侧代理用例覆盖，映射 THR-04 与 THR-16。

### 5.6 威胁映射

- THR-13：第一条措辞改为"应用窗口禁止导航到应用自身协议以外的地址"；新增"浏览器 guest 在独立分区、走 guest 守卫、弹窗转标签、权限默认拒绝"。
- 新 THR-16"浏览器外传与本机服务访问"：请求闸门、端口策略、浏览器代理地址检查、WebRTC 策略、CDP 允许名单、上传下载经 Core、站点卡绑定运行。
- 新 THR-17"浏览器凭据"：分区隔离、导入显式与按站点、导入站点每会话审批、明文不进渲染进程与日志、Windows 分区 cookie 的 DPAPI 风险（`accepted-risk`，引用 ADR-0090）。
- THR-01：工具结果的 `<browser-output>` 边界、元素上下文的 `<browser-context>` 边界；THR-05：脚本宿主；THR-06：站点卡合并与默认"本会话"；THR-11：guest 与宿主无 preload 能力；THR-12：无远程调试端口、CDP 只在进程内。

### 5.7 性能

`scripts/perf/metrics.mjs` 增加 `browser-snapshot`、`browser-tab-switch`、`browser-occlusion`、`browser-idle-cpu`（Nightly）；第 11 章不加新预算行，结果写进 `docs/engineering/performance.md`。

## 6. 风险与待确认

| # | 风险 | 处理 |
|---|---|---|
| R1 | 变更型：guest 加载外部网页、新出网、THR-13 措辞（ADR-0088） | 等用户确认 |
| R2 | 变更型：模型代码在沙箱渲染进程执行、主进程承载 CDP 与快照、Core→主进程运行请求（ADR-0089） | 等用户确认 |
| R3 | 变更型：分区 cookie 与导入的 Chrome cookie 是保险箱外的凭据（ADR-0090） | 用户已坚持，保留风险写入交付说明 |
| R4 | 智能体在已获准站点上的读取（`evaluate` 读 localStorage、DOM 里的令牌）无法再细分 | 接受：站点卡写明"智能体能在该站点上浏览并操作"；导入站点每会话审批 |
| R5 | 接管后页面里可能留有智能体脚本 | B2.5.4 提示与一键重载；不自动重载（会丢调试现场） |
| R6 | Windows 无 OS 沙箱：持久分区的 cookie 可被沙箱外命令以 DPAPI 解开 | 与 Bash 在 Windows 上的现状同级（D7），写入 ADR-0090 |
| R7 | 移植 ego SDK 的工作量大（约 1.5 万行有效代码） | 按模块移植、先测试后迁移；删除不需要的子系统 |
| R8 | Chromium 本地网络访问保护在 Electron 45 未生效（spike：公网页面读到了 loopback） | 由浏览器代理的地址检查承担，L4 覆盖 |
| R9 | 每个标签一个渲染进程，内存预算 | 标签上限、隐藏节流、智能体本地标签回收、Nightly 测量 |
| R10 | DevTools 与 debugger 共存（spike 通过）在后续 Electron 升级中可能变化 | `browser-agent` 用例覆盖，升级 Electron 时跑 |

## 7. 实施步骤

每步可单独验证；每步结束提交（Conventional Commits），更新 PLAN.md 检查点。

1. 文档与登记：ADR 接受后改架构正文、威胁表、egress、checklist、references、sources.json、AGENTS 说明，PLAN.md 计划外章节。验证：`npm run verify -- --baseline`、`node scripts/ci/check-threats.mjs`。
2. B1 底座：分区识别与 guest 守卫、浏览器代理、`BrowserService`、视图宿主、停车窗口、`browser-ipc`、测试钩子。验证：Vitest `main/browser`、`cargo test -p piarc-sandbox`、L4 `t45-browser-isolation`。
3. B1 面板：标签、导航、地址栏、提示条、DevTools、设备、console、查找、缩放、PDF、工作区协议、恢复、键位、设置基础项、a11y 与 i18n。验证：L4 `browser-basic`、`browser-view-host`、`browser-files`、`t43-a11y`、`npm run verify`。
4. B2 Core 与协议：`browser/run`、`BrowserClient`、站点卡、端口所有权、规则、审计、L2 假客户端与场景。验证：`cargo test -p piarc-core --lib tool_io::browser`、L2 `browser-`、`npm run gen:protocol`、`npm run build:core -- --flavor all`。
5. B2 SDK 与宿主：移植 SDK 与测试、宿主页面、绑定、CDP 代理、快照、请求闸门、控制权、截图、上传下载、transcript 图片。验证：Vitest `browser-host`、L4 `browser-agent`、`browser-nav-gate`、`t45-egress`。
6. B3：拾取、元素上下文与源码定位、标注、截图菜单、输入框桥接。验证：L4 `browser-picker`、`browser-annotate`、`browser-screenshot`、`t45-xss`。
7. B4：启动配置、`TaskKind::DevServer`、端口发现事件、起始页与失败卡、`autoVerify`。验证：`cargo test -p piarc-config --lib launch`、L2 `devserver-`、L4 `browser-devserver`。
8. B5：`piarc-browser-import`、导入流程与记录、设置页补全、性能探针、Windows 交叉 Clippy 与 CI。验证：`cargo test -p piarc-browser-import`、L4 `browser-import`、`node scripts/perf/run.mjs --lane nightly --only browser-*`、Windows 交叉 Clippy。
9. 收尾：`npm run verify` 全量、`dev-flow:spec-reviewer` 对照本文复核、ego-browser 实际操作（本地环境与测试数据）、交付说明（含 R3、R4、R6 保留风险）。

## 8. 实施中的偏差与补充（2026-11-26）

| 条目 | 设计 | 实际 | 原因 |
|---|---|---|---|
| B1.3.3 | 用户标签的 JS 对话框显示在 `#browser-dialog` | 用户标签沿用 Electron 的原生对话框 | spike：附加 CDP 后 `Page.javascriptDialogOpening` 能收到，但 Electron 仍弹原生框；`disableDialogs` 让 `confirm()` 恒为 false、`prompt()` 不可用。智能体的标签由 SDK 经 CDP 应答 |
| B2.1.5 | 无客户端时答 `browserUnavailable` | `hostUnavailable`，`details.reason` 为 `browserClient` | 沿用已有错误类别，不新增；Agent Host 据此给模型"浏览器不可用"的结果 |
| B2.1.1、4.6 | `tests/l3-allowlist.yaml` 登记 `Browser` | 不登记 | L3 的 PiArc 侧没有桌面客户端，`Browser` 不出现在请求里；登记一条永不匹配的条目会让 allowlist 检查失败 |
| B2.1.4 | 超时后 `timeoutMs + 2 s` 内返回 | 主进程在 `timeoutMs` 结束宿主并答复（带已打印的输出，代码 `PIARC_TIMEOUT`）；Core 自己在 `timeoutMs + 2 s` 兜底 | 让模型拿到超时前的输出 |
| B2.5.1 | 遮罩视图挡住用户输入 | 运行中的智能体 Space 显示在面板时，页面上方有一层透明、不运行脚本、不发请求的视图（独立分区）接住指针；按键仍归焦点所在（用户在面板操作时焦点在面板）；控制条写明"接管后才能自己操作页面" | 点击遮罩的提示改由控制条常显 |
| B2.5.2 | 停止只取消当前调用 | 一致：主进程结束宿主，Core 收到代码 `PIARC_STOPPED` 的结果，回合继续 | — |
| B2.6.2 | 本会话进程树正在监听的端口自动放行 | 放行的本机端口 = 用户在面板里打开过的 ∪ Core `ports` 事件里本会话进程树正在监听的 ∪ 启动配置声明的；PiArc 自己的端口仍先由分区规则拒绝；其他本机端口走站点卡（本机地址的卡没有"总是允许"） | 补充：主进程按 Core 推来的快照本地判定 |
| B4.2 | 智能体启动按指纹每会话问一次 | 卡片是 `BrowserServer` 的命令卡（沙箱外，所以只有"允许一次"与"拒绝"）；允许即记住该指纹到会话结束 | 沙箱外的命令卡不提供"本会话允许"（T39），而 ADR-0092 要的正是每会话问一次 |
| B4.1 | — | 配置与信任取会话的项目（主 checkout），`${workspaceFolder}` 与 `cwd` 按会话的文件根（worktree 会话即 worktree）解析，`cwd` 出了文件根即拒绝；`.claude` 中被同名 `.piarc` 配置遮住的条目在起始页列为问题、在配置诊断列为被覆盖 | 补充 |
| B4.3 | 就绪超时显示失败 | 超时后先结束整棵进程树再报 `failed`（`timeout`）；`autoPort` 判断"被占用"为 127.0.0.1 或 ::1 能连上、或 127.0.0.1 绑不上 | 不留下占着端口的半启动服务 |
| B4.4 | 进程树监听端口 | macOS 用 `lsof -nP -w -iTCP -sTCP:LISTEN -FpgRn` 列出本用户的全部监听套接字，再按进程组（命令与开发服务器自成进程组）或终端设备上的进程（终端）归属；Windows 用 `GetExtendedTcpTable` 加父进程链；只在桌面客户端已登记时每 1.5 s 扫描一次，变化才发 `ports`（含启动配置声明的端口） | `lsof -p` 拿不到命令后来启动的子进程；同一份结果给闸门与起始页 |
| B4.6 | 改动后下一轮带一次提醒 | 前端文件按扩展名判定（html、css、scss、less、js、ts、jsx、tsx、vue、svelte、astro、mdx 等）；提醒在该回合第一次命中时发出，写服务器地址与那个文件 | 补充 |
| 5.2 | L2 `devserver-agent-start-fingerprint` | 用 Core 单测 `cargo test -p piarc-core --lib tool_io::policy::tests::dev_servers`（真实 node 进程：就绪、停止结束进程树、失败日志、超时、`autoPort`、指纹审批、`autoVerify`、端口扫描）代替 | 真实 node 进程的就绪、端口扫描与进程树在 Core 单测里更直接；L2 假客户端（`runner/browser.rs`）落地后可补 |
| B1.6.2 | 工作区外的 HTML 经授权打开 | 授权目录的文件由主进程从磁盘读（realpath 校验在授权目录内、拒绝 `..` 与点开头的段），授权随标签关闭撤销 | Core 的项目文件读取只覆盖会话的文件根 |
| B1.2.3 | 地址栏建议 | 只在输入时弹出（聚焦但未输入时不弹） | 否则建议列表盖住起始页的按钮 |
| B2.6.3 | Auto 模式送审 | Auto 模式下站点卡交给用户 | 审查模型只判断工具调用，站点访问属于已允许的调用的一部分 |
| B2.6.3 | — | 规则 `Browser(domain:…)` 的匹配与 `WebFetch(domain:…)` 相同；裸 `Browser` 的 allow 等于放行所有站点（与 `WebFetch` 一致），deny 关掉工具 | 补充 |
| B2.7.1、ADR-0093 | 图片经短期预览地址显示 | 截图由 Core 存为会话 blob（SHA-256 命名），transcript 条目 `browser` 带 `images[]`；渲染进程经 `sessionImage` 取得 `piarc-document://session-images/<uuid>`，与 Markdown 图片预览同样的沙箱响应头，渲染进程 CSP 不变 | 补充 |
| 4.5 | SDK 保留 v1 的驱动 | 只移植 v2 API；v1 驱动与只服务 v1 的函数不移植 | 只有 v1 助手会用到，移植就是死代码（`src/browser-host/AGENTS.md`） |
| 4.5 | 视口溢出提示 | 由主进程快照打印，SDK 的同名提示去掉 | 避免打印两次；快照的版本不在页面里运行脚本，对话框打开时也能用 |
| B2.6.6 | 上传与下载经 Core | Core API `browserFiles`：`stage` 按读权限裁决（工作区外出卡 `BrowserUpload`，deny 规则拒绝），经句柄复制到 `<会话 tmp>/browser/uploads/<调用>/<n>/<名称>`；`save` 只认本会话 `browser/downloads/` 下的文件，plan 拒绝、Accept edits 与 Auto 在工作区内直接写、其余出卡 `BrowserSave`，Edit deny 拒绝，已有文件不覆盖（临时文件加 rename）。主进程把运行中调用的标签下载直接写进会话的下载目录（每次运行至多 20 个、单个 512 MiB），以 `Page.downloadWillBegin`、`Page.downloadProgress`（完成时带 `filePath`）报给 SDK，`Browser.cancelDownload` 进 CDP 允许名单 | 补充；保存后的文件由主进程补 quarantine 标记（Core 复制字节，扩展属性不跟随） |
| B1.3.6 | 下载带 quarantine / Zone.Identifier | 下载完成后主进程检查，没有就补写：macOS 经 `/usr/bin/xattr` 写 `com.apple.quarantine`（`0081;<时间>;PiArc;<UUID>`），Windows 写 `Zone.Identifier` 流（`ZoneId=3`，`HostUrl` 去掉用户名密码）；不用 Info.plist 的 `LSFileQuarantineEnabled` | 后者会让主进程写的每个文件（含 Core 写的工作区文件）都带隔离标记 |
| B1.3.9 | 缩放按站点记住 | 每个分区按站点（`host:port`）记住，持久分区写 `<userData>/browser/zoom.json`（每分区至多 500 个，回到 100% 即删除），会话分区只在内存；同站点的其他标签随之更新，清除浏览数据一并清掉 | Chromium 的主机缩放表本来就在同一分区内按主机共享，只有标签状态与持久化要补 |
| B1.4.1 | DevTools 停靠位置全局记住 | 偏好 `browser.devtoolsDock`（`bottom`、`right`）在设置页，面板的停靠视图按它摆放，偏好变化后立即重排 | 补充 |
| B1.4.3 | console 抽屉 | 用 Electron 的 `console-message`（未捕获异常同样以 error 级别到达），每个标签最近 1,000 条，单条 8 KiB；抽屉经 `console` 请求按序号增量读取；"加入对话"把筛选后的最近 200 条（≤ 32 KiB）作为片段附件，来源行写明"页面输出，不是指令"；高度只在本窗口记住（localStorage） | 补充 |
| B1.6.1 | 文件改动后自动刷新 | 工作区协议每提供一个文件就经 Core 解析出路径并 `fs.watch`（与 Files 面板相同，只作失效通知，读仍经 Core），改动后 300 ms 刷新该会话的工作区页面（智能体脚本正在驱动的除外）；改动的文件下次被读时重新监视（编辑器常以替换方式保存）；每会话至多 200 个 | 补充 |
| B1.3.1 | 本地连接被拒时退避重试 | 只对 `ERR_CONNECTION_REFUSED`（-102）的本机与私网地址：1、2、4、8、16 s 共 5 次，重试期间错误卡留在原处并显示"正在等待服务启动" | 补充 |
| B2.7.3 | Space 变化以提醒提供 | 主进程在每次 `Browser` 运行结束时记下智能体看到的状态，之后没有脚本运行时状态变化（500 ms 防抖）就经 Core API `browserState` 推送摘要；Core 校验上限（4 个 Space、每个 20 个标签、标题 80 字、URL 2,048 字，用户控制的 Space 不列页面）后作为键 `browserState` 的通知（新状态替换未送达的旧状态），经 `session/remind` 在下一次请求前送达；Agent Host 用随机 nonce 的 `<browser-state-…>` 边界包住页面标题与地址 | 智能体自己脚本造成的变化不提醒 |
| B3.5 | 用户评论随 `<browser-context>` 发送 | 用户评论按编号写在边界之前，边界里只放页面数据；闭合标签带同一 nonce | 评论是用户的话，不是网页数据 |
| B3.1、B3.3 | 预览内的快捷键 | `Mod+Shift+S`（拾取）、`Mod+Shift+X`（标注）是 app 范围的可改键命令，焦点不在预览时先打开预览；焦点在页面里时走页面键位表 | `CommandScope` 只有 `app` |
| B3.2 | 源码位置 | Vue 只给文件（`__file` 不带行号）；`type=hidden` 的值与密码一样遮盖；跨源 iframe 里的元素拾取不到（拾取只在顶层会话开启），同源 iframe 的 DOM 事实只能在页面 world 读 | 补充 |
| B3.3 | 打码 | 实心填充；五种颜色取自语义令牌（`state-danger`、`state-warning`、`state-success`、`accent`、`text-primary`） | 不新增令牌 |
| 5.2 | L2 假客户端与 15 个场景 | 实现 14 个 `browser-*` 场景与复现同名上传覆盖的 `browser-upload-same-name`（修复后通过）；客户端断开没有 Core 接口可模拟，导入站点的敏感判定由 Core 单测覆盖；`CAP-BROWSER-*` 四个能力挂在看板的 T51（Beta 端到端验收），里程碑 M5 | B1–B5 是计划外工作，能力清单要求看板上的任务 |
| B5.1 | 按站点勾选 | 站点按 cookie 的 `host_key` 去掉前导点分组，不按 eTLD+1；敏感判定覆盖站点本身与子域名 | 不引入公共后缀表 |
| B3.1、B3.3、B3.4 | 选区条与评论列表在页面下方 | 改为就地卡片：拾取后页面冻结为静帧（主进程随收集类拾取一并截取可见区域，`BrowserPick.frame`），卡片在元素、标注图形或框选区域旁边；元素的样式信息 `BrowserPick.info` 只给面板显示，不进发给智能体的上下文；页面隐藏时若持有键盘焦点，主进程把焦点还给工作台 | 2026-11-27 用户确认（就地输入优于顶部或底部单开；卡片画在应用界面里，不注入网页，页面脚本读不到用户输入） |
| B5.1 | 入口只有设置页与站点信息菜单 | 增加每个工作区一次的提示；判断时只读 Chrome 的配置文件名（`chromeProfiles`），不读 cookie；问过的工作区记在本窗口的 localStorage | 2026-11-27 用户确认 |
| B5.2、ADR-0090 | 导入记录 | 记录在 Core 数据库的 `browser_imports`（迁移 v14），先写记录再答复主进程，所以有导入 cookie 的站点一定有记录；Core 的站点裁决自己查记录，不信客户端的 `sensitive` | 记录与审计、权限在同一处 |
| B5.3 | 清除浏览数据 | 设置页"清除本工作区浏览数据"同时删掉该工作区的导入记录；面板菜单的"清除浏览数据"只清分区，记录保留（导入站点仍按敏感处理，偏安全） | 补充 |
| B5.4 | 导入站点每会话询问 | 导入之前已在本会话"本会话允许"过的站点，本会话内不再出卡片 | 本会话的授权是用户已经给过的 |
| B5.6 | 性能探针 | `scripts/perf/probe-browser.mjs` 五个指标；快照与遮挡在第 11 章没有对应行，`metrics.mjs` 的 `row` 可为 `null` 并带 `source`；遮挡的预算暂定 100 ms | 第 11 章评审时并入或调整 |
| B1.3.2 | 智能体控制的标签拒绝权限并写进工具结果 | 智能体控制（`agent`）的 Space 在两次调用之间同样拒绝，用户此前在该标签允许过的权限对它不再生效；运行中被拒的请求（权限与来源，至多 20 条）接在本次输出末尾的 `[PiArc]` 说明里 | 补充：输出说明不改结果结构 |
| B1.4.2 | 智能体设置的模拟显示徽标 | 智能体经 `page.cdp()` 发的 `Emulation.setDeviceMetricsOverride`、`clearDeviceMetricsOverride` 不转给页面，而是作为面板的模拟施加（`by: "agent"`，宽高 200–4,000 的整数、DPR 1–3，`deviceScaleFactor: 0` 按 1，其他值答 `PIARC_EMULATION`）；徽标旁有"恢复" | 面板、`browserState().emulation` 与页面只认一份模拟 |
| B1.6.1 | deny 规则的文件返回 403 | 工作区协议读文件时带 `browser: true`，Core 按会话的 `Read(…)` deny 规则拒绝（`permissionDenied` → 403），对所有标签生效；会话未打开时不查（没有智能体在驱动它的页面） | 协议处理器分不出请求来自哪个页面，且智能体的页面与用户的页面同源 |
| B2.3.4 | 共享给智能体需审批卡确认 | 标签右键"共享给智能体"把用户的标签移进新的 Space（名为 `Shared: <标题>`，`ownership: user`，`createdBy: user`），智能体 `claimTaskSpace(id)` 后才能操作，闸门随之生效；标签页使用 PiArc 工作台菜单；选择共享后，主进程在原生对话框中确认该标签及站点，并在页面身份仍匹配时共享；"我的标签"仍不能被认领。标签保持 `openedBy: "user"`，SDK 的 `finish` 不关闭它 | 补充 |
| B2.5.2 | — | `takeOverTaskSpace` 只能取回智能体自己 `handOff()` 的 Space；用户手动接管的 Space 答 `EGO_TASK_SPACE_USER_IN_CONTROL`（`manual_takeover`），等用户交还 | 补充 |
| B2.6.7 | 长边 ≤ 1,568 px、单张 ≤ 3.75 MB、超出降质 | 主进程用 `nativeImage` 解码附件、按解码后的尺寸缩放（不信脚本报的宽高），按原类型重新编码，超过 3.75 MiB 依次降为 JPEG 85、70、55、40；请求里的 base64 至多 16 MiB，解码不了或降质后仍超限即拒绝 | 脚本能绕过 SDK 直接调用绑定 |
| B2.7.2、§4.2 | 审计与脚本上限 | 审计行另记被拒的 CDP 方法与本次调用到过的主机（各至多 100 条、每条 256 字符，不进模型的结果）；脚本上限由 Core 按 UTF-8 字节检查（256 KiB），Agent Host 的参数 schema 以 262,144 个字符写明上限 | schema 只能数字符 |
| B1.3.1 | 本地连接被拒时退避重试 | 回环地址也经浏览器代理（THR-16），目标拒绝连接时代理答 `502` 并带 `x-piarc-proxy-error: connection-refused`；guest 分区的 `onHeadersReceived` 认出主框架的这种答复后取消它，标签把这次失败当作 `ERR_CONNECTION_REFUSED`，沿用同样的重试 | 走代理后 Chromium 不再给出 -102 |
| B1.4.3 | console 抽屉列出页面输出 | Electron 从自身二进制运行时（开发构建、L4）往页面里打印的 `Electron Security Warning`、`Electron Deprecation Warning` 不进抽屉 | 不是页面的输出；发布构建本来没有 |
| B2.6.6 | 下载以 CDP 事件报给 SDK | CDP 代理丢掉 Chromium 自己的 `Page.download*`、`Browser.download*` 事件，SDK 只看到主进程用暂存 guid 发的；`saveAs()` 遇到仍在下载的文件时主进程等它结束（至多 2 分钟，仍受本次调用的超时约束） | 两套 guid 会让保存找不到下载 |
| B2.5.1 | 页面上显示智能体光标与动作标签 | 光标是带圆角的三角指针，颜色取令牌 `agentStatus.running`（不随强调色变化），白色描边加投影；移动用 transform 动画，时长随距离在 160–560 ms 之间，移动中略微倾斜，首次出现从左上方滑入，到点时有按压和涟漪；标签跟在光标旁，SDK 没给标签时显示 Space 当前的动作文字；空闲 6 s 淡出，运行结束（含停止、接管）立即淡出；文档切换后按上次位置直接重画；系统开启减少动态效果时不做动画（`cursor.ts`） | 圆点看不出指向，也看不出何时点击；导航后光标会丢 |
| B2.5.1 | 遮罩视图挡住用户输入 | 遮罩视图同时显示"正在操控"的光边：停在 `about:blank`，用 `insertCSS` 在根元素的伪元素上画一圈沿边缘流动的 2 px 光带和内侧呼吸的柔光，只动 transform 与 opacity，不运行脚本、不发请求、不改变页面尺寸；遮罩随运行结束移除，光边一起消失（`agent-glow.ts`） | 只靠控制条的文字，用户看页面时察觉不到智能体在操作 |
| B2.3.3 | 子 agent 的 Space 归父会话显示并标注来源 | 标签条不再在 Space 前放"智能体 · 名称"文字：智能体的 Space 用指针标记（折叠开关，名称在提示与可访问名称里，折叠时显示标签数）、选中标签的淡色底和组下方的分组线表示，颜色同光标；运行中分组线上有流光、标记轻微移动；等待用户时换成 `agentStatus.awaiting`，完成后变为中性色；"我的标签"组不再显示标签 | 文字标签占位且与标签条的视觉层级冲突 |
| B2.3.1 | 数字 id 找不到时报 `task space not found` | 主进程记住 Space 的结束方式（智能体关闭或 `finish({ keep: [] })`、最后一个标签被关、创建它的子 agent 结束），SDK 经只读绑定 `explainTaskSpace(id)` 取原因，错误里同时列出当前可用的 Space 与新建写法，代码 `EGO_TASK_SPACE_NOT_FOUND`；另一个仍在运行的 agent 持有的 Space 也说明归属 | 模型拿到子 agent 报告的 Space id 后再用，只得到一句"找不到"，无法自行恢复 |

## 附录：评审裁决（2026-11-26）

| # | 意见 | 来源 | 决定 | 理由 |
|---|---|---|---|---|
| 1 | 只管顶层导航挡不住 `evaluate(fetch)`、img、beacon、WebSocket 外传 | architect、test、security | 采纳 | 闸门下沉到分区 `webRequest`，按 `webContentsId` 归属智能体 Space，覆盖全部资源类型（B2.6.1） |
| 2 | DNS 重绑定与元数据地址需要按解析后地址判定 | security、test | 采纳 | spike 证明 Electron 45 的本地网络访问保护未生效；浏览器分区经 Core 代理做地址检查（B1.7.3） |
| 3 | loopback 全放行等于开放本机任意服务 | security | 采纳 | 端口策略：只放行本会话进程树、启动配置、用户自己打开的端口；PiArc 端口永远拒绝（B2.6.2） |
| 4 | guest 身份靠创建后登记有竞态 | architect、test、security | 采纳 | `web-contents-created` 时按 `contents.session` 识别（spike 验证创建时分区可判定） |
| 5 | CDP Input 会产生 `input-event`，可能满足终端"真实输入"前提 | architect、security | 采纳 | spike 证实；guest 不进 `terminalOwners`（B1.7.2） |
| 6 | 审批按调用消费套不进一次运行的多次导航；不要另造审批类型 | architect | 采纳 | 站点卡复用沙箱网络卡机制，绑定运行；`browser/run` 本身按 `claim_fetch` 消费 |
| 7 | 站点卡太多（THR-06） | product | 采纳 | 同一运行的待批主机合并为一张卡，默认"本会话允许"；子资源不出卡 |
| 8 | 脚本宿主改用 QuickJS（wasm）以获得中断与内存上限 | security | 不采纳 | 用户已选沙箱渲染进程；以"每次调用新宿主、强制结束、独立源、网络全拒、WebRTC 关闭、发送者鉴权"达到同等隔离，QuickJS 记为备选（ADR-0089） |
| 9 | CDP 要允许名单而不是拒绝名单；Target 只见本 Space；运行结束清除注入 | security | 采纳 | B2.6.5 |
| 10 | 接管登录前自动重载页面 | security | 部分采纳 | 提示与一键重载（B2.5.4）；自动重载会丢调试现场，不默认 |
| 11 | Chrome 导入：一次读钥匙串、清零、明文不进渲染进程、导入站点每会话审批、无"总是允许" | security、product | 采纳 | B5；ADR-0090 记录保留风险 |
| 12 | Windows 导入的 cookie 只放内存分区 | security | 不采纳 | Windows 上 Bash 本就无沙箱（D7），内存分区不改变风险等级，反而让导入失去意义；写进保留风险 |
| 13 | 证书例外、HTTP 认证只认真实输入，不持久化 | security | 采纳 | B1.3.4、B1.3.5 |
| 14 | 拾取只认可信输入，操作按钮不放进页面；内容加边界、显示双向字符、源码路径限工作区 | security、product | 采纳 | B3.1、B3.2、B3.5 |
| 15 | 界面不出现 Space，只是每会话一组标签 | product | 部分采纳 | 用户明确喜欢 Space 概念；呈现为标签分组（"我的标签""智能体 · 名称"），一个 Space 时不显示分组头 |
| 16 | 用户标签默认对智能体不可见，需共享 | product | 采纳 | B2.3.4 |
| 17 | 焦点在预览时的键位表（`Mod+W` 冲突） | product | 采纳 | 第 4.7 节、C3 |
| 18 | 选区累积后一次加入对话，上下文默认精简 | product | 采纳 | B3.1、B3.2、B3.5 |
| 19 | 停止只取消本次调用；交还发续跑消息；面板关着不自动弹出 | product | 采纳 | B2.5.2、B2.5.3、B2.5.5 |
| 20 | 用户真实输入自动视为接管 | product | 不采纳 | spike：CDP 输入同样触发 `input-event`，无法区分；用遮罩视图 + 显式接管 |
| 21 | 首期只做核心，其余推后 | product、architect | 部分采纳 | 用户要求完整交付；按价值排序分期（B1→B5），每期可独立验收 |
| 22 | 补"在系统浏览器打开"、清除浏览数据、PDF | product | 采纳 | 更多菜单、B5.5、B1.3.10 |
| 23 | 多窗口"移到这里"；用户标签不回收 | product | 采纳 | B1.1.5、B1.5.3 |
| 24 | Core 与主进程用"路由事件 + 应答"，不用 TSFN 端口；显式登记客户端；L2 假客户端实现 trait | architect、test | 采纳 | 第 4.2、4.3 节，B2.1.5 |
| 25 | 每次调用新宿主，ledger 经绑定存主进程；快照放主进程 | architect | 采纳 | 第 4.4、4.5 节 |
| 26 | CDP 代理只实现 SDK 用到的 Target 子集，`createTarget` 走绑定 | architect | 采纳 | `cdp-proxy.ts`，改编 VS Code 的 MIT 实现 |
| 27 | 快照用 CDP 无障碍树自写，而不是 Playwright injected | architect | 采纳 | 与 ego 的 ref 语义（backendNodeId + frameId）一致；spike 验证 OOPIF 的无障碍树可取 |
| 28 | 工作区文件不开放 `file://` | architect、security | 采纳 | `piarc-browse:` 协议，经 Core 句柄读、受保护路径拒绝（B1.6） |
| 29 | 变更型条目补全（ADR-0013、ADR-0021、执行边界） | architect | 采纳 | ADR-0088、0089、0090 |
| 30 | SDK 移植不加 lint 豁免，删去不需要的子系统，记录上游提交 | architect | 采纳 | ADR-0091 |
| 31 | 验收标准写成可观察点 | test | 采纳 | 第 3 节 |
| 32 | L2 假客户端只扮演客户端，断言看 Core 输出；L1 共享样本 | test | 采纳 | 第 5.2 节 |
| 33 | SDK 测试用真实 CDP 轨迹 golden | test | 采纳 | 第 4.5 节 |
| 34 | `t45-egress` 原用例不动，新增浏览器用例 | test | 采纳 | 第 5.4、5.5 节 |
| 35 | 先 spike DevTools 共存、OOPIF、webRequest 异步 | architect、test | 采纳（已完成） | 2026-11-26 spike：共存、flatten 会话与每 frame 无障碍树、异步 `webRequest` 带 `webContentsId`、隐藏窗口 `capturePage` 失败而 CDP 截图可用、PDF 需 `plugins`、CDP 输入触发 `input-event`、本地网络访问保护未生效 |
| 36 | dev server 作为新 `TaskKind`，launch 配置放 `piarc-config` 并受信任门控 | architect | 采纳 | B4、ADR-0092 |
| 37 | Chrome 导入单独 crate，新依赖过 deny | architect | 采纳 | `piarc-browser-import` |

2026-12-02 起，B1.1、B2.3、B2.5、B3.1 的空间存储、恢复、交接与连续拾取以 [ADR-0128](../../adr/0128-browser-task-verification.md) 和[验证任务增补](browser-task-verification.md)为准。
