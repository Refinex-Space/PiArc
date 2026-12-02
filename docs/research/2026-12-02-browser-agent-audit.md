# PiArc 侧边浏览器与 Agent 自验证评估

2026-12-02，macos/dev，提交 `87c9f3ab`。本报告供下一轮产品决策使用。实操环境是 macOS arm64、已有 Electron 开发构建、临时工作区、本机 HTTP 夹具和 mock provider。下文分别标注实际观察、源码行为和建议的验收目标。

**结论**：单个 Agent 已能在真实 Chromium 中启动或发现预览、操作页面、观察结果、保存证据，并让用户接手后回到原页。两个主会话在同一项目中能同时工作。最影响专业自验证的三个缺口是人工请求不能可靠地送达并说明原因，Space 的执行归属和测试数据隔离弱于用户对“自己的测试空间”的预期，以及工具运行成功与业务验收通过之间缺少可复查的连接。

## 实际走过的流程

| 步骤 | macOS 实测 | 对产品的意义 |
|---|---|---|
| 1. 从起始页启动开发服务 | 用既有 L4 启动配置、打开并停止进程树 | 项目可以提供可重复的预览入口 |
| 2. 单个 Agent 验证表单 | 脚本在自己的 p1 观察快照、填 City、点 Save、等到 Saved Paris、截图、结束 Space。另一个既有用例由 mock 模型通过完整 Browser 工具链获得截图，测试页是空白页 | 页面驱动与模型链路分别通过。固定脚本不能衡量模型面对未知业务的成功率 |
| 3. 两个主会话同时验证 | 同工作区、同源、同名目标。两个脚本在各自页面分别发出请求，服务器等两者到齐才响应。两者均通过。修改 A 的 document.title 不影响 B，两个会话原选中的用户标签都保持。A 写入测试购物车标记，B 从 localStorage 读到了相同值 | 能并行操作且有独立文档。同源应用状态共享。两位测试员分测买方和卖方需要额外的数据隔离 |
| 4. 用户打断 Agent | 在运行中停止脚本或主动接管，后续访问收到控制权错误。主动接管后 Agent 尝试自行收回被拒，用户交还后原 Space 又可用 | 停止本次调用、让人接管、关闭 Space 有不同语义，值得保留 |
| 5. Agent 主动请求人工再交还 | 用户停在自己的标签。Agent 在另一个 Space 打开模拟订单页并请求“Review the order total”。用户标签保持前台，交接条不可见。切到 Agent 标签后能见到交接条，但原因空白。用户点击测试页面上的确认按钮，再点“完成并交还”，mock 收到继续消息。独立的下一次 SDK 调用在原 p1 读到了人工确认后的订单状态 | 原页与人工结果保住了。用户发现请求、理解请求、精确唤醒原执行者仍需改进 |
| 6. 选元素和标注 | 分别核过 React 18/19、Vue、Svelte 开发元数据夹具；真实 Chromium 输入触发拾取，卡片显示对应源码。多选与评论进入同一消息。标注经过画图、编号、评论、撤销重做、发送，mock 收到编号和上下文 | 两条交付路径都可用；框架夹具无法代表所有构建工具或发布版页面 |

前四类既有旅程见 [Agent L4](../../apps/desktop/e2e/browser-agent.e2e.ts)、[服务 L4](../../apps/desktop/e2e/browser-devserver.e2e.ts)、[拾取 L4](../../apps/desktop/e2e/browser-picker.e2e.ts)、[标注 L4](../../apps/desktop/e2e/browser-annotate.e2e.ts)。同机补充探针和截图存于忽略目录 `tmp/evidence/BrowserAudit{Dec02,Extra,Parallel,Handoff,Context}/`。并行探针最初用相同请求地址等待另一页，发生超时，另一次前置标题等待超时；改为各页不同请求 URL 后服务器实际观察到双方同时抵达。同址并发超时原因未定位。

## 分层能力与完整度

| 能力 | 当前行为 | 边界 |
|---|---|---|
| 本地浏览与调试 | WebContentsView 原生页面、标签、历史、地址栏、工作区 HTML、设备模拟、Console、DevTools、截图、热重载与项目启动配置。菜单遮挡时有静帧替身。用户有独立标签和显式共享操作 | 人眼能用的 DevTools 功能不能等同于模型工具。窗口重开与应用重启也有不同保证 |
| 页面观察及动作 | 可访问性快照有视口、整页和子树，可按 ref、role、文本和 CSS 定位，支持原生输入、等待、弹窗、文件选择、上传下载、截图、有限 CDP。能在一次脚本里做多个动作 | 复杂画布视觉、跨框架页面、iframe、动态重绘时的成功率需要分场景测。WebKit、Firefox 和真机触屏仍需另设测试环境 |
| 开发服务 | `servers()` / `startServer(name)` 枚举和启动已声明服务。Core 的 `autoPort` 可以处理端口占用，按进程树识别监听。匹配已运行开发服务目录的前端改动可触发每回合一次的 `browserVerify` 提醒 | 本地端口分配、浏览器 Space 创建、业务账号或后台测试数据是三套独立的事情；其中一项成功不能证明另外两项就绪 |
| Harness 调度 | Agent Host 注册 Browser → Core 消费已批准的调用 → 桌面脚本宿主 → 限定 Space 的 SDK / CDP → 文字、错误和截图回到工具结果。单次脚本变量重置，Space 和页标签可跨调用复用。浏览器状态变化会在后续请求提醒模型。同一响应中的 Browser 调用按非并行安全工具调度 | 工具指引要求观测后操作、前端改动后验证和结束 Space。业务断言由模型或脚本编写；返回 ok 只能说明脚本执行成功。未见与需求、断言及复验结果绑定的持久验收记录 |
| Space 与资源 | 按主会话分组，按目标名创建或复用，初始页 p1，数字 ID 可续用。最多 4 个 Agent Space、20 个会话标签。运行中的隐藏 Agent 页保留计时，其他后台页可节流 | 任务名由模型提供。没有证据表明调度器会自动为每个子任务预留独占 Space、分配测试账号，或在进程重启后恢复未完成的任务 |
| 权限与控制 | 真实用户输入选择元素，页面内容与用户指令分开。外部站点、文件与已导入登录态有各自的处理；Agent 看不到普通用户标签的地址清单，用户可显式共享。人工接管时会提示页面执行过脚本 | 权限闸门保证获准操作的范围。隔离测试账号、避免临时购物车污染，属于额外的测试环境能力 |
| 诊断与证据 | 人可看 Console、DevTools 并附加信息。Agent 能观察页面、收集允许的 CDP 事件、截图、返回错误。超长文本可落盘，历史可显示截图；审计有运行摘要 | 产品里尚未看到把某条断言、当时页面、相关控制台错误和失败请求放在一起的结果页。已有 Playwright trace 是项目测试工具的产物 |

证据入口：[浏览器服务](../../apps/desktop/src/main/browser/service.ts)、[快照](../../apps/desktop/src/main/browser/snapshot.ts)、[操作指引](../../agent-host/src/harness/prompts/browser.ts)、[工具批次](../../agent-host/src/harness/tool-batches.ts)、[服务与自动复验提醒](../../crates/piarc-core/src/tool_io/dev_servers.rs)、[SDK 移植决策](../adr/0091-browser-sdk-from-ego-browser.md)。

### 测试证据的力度

- 定向运行 `npx vitest run apps/desktop/src/browser-host apps/desktop/src/main/browser apps/desktop/src/renderer/browser agent-host/src/harness/browser.test.ts`，68 个文件、1,004 项通过。
- Electron dev 运行 `npx playwright test -c apps/desktop/playwright.config.ts … --project dev --workers=1`，选中的 9 项已有交互用例通过，另跑 mock 模型端到端截图 1 项通过。并行、主动交接、跨页反馈另有三个本机探针。端口审批、导入 Chrome 登录、跨平台兼容等现状以源码和既有测试覆盖为依据，本轮未逐项重跑。
- 当前两份运行时提醒各有用途。`browserState` 描述已发生的控制权、页签变化，`browserVerify` 提醒模型在符合条件的改动后打开页面、等重载、看 console。这两种提醒均无“业务断言已满足”的含义。改动来自不同路径时也应核对提醒能否触发，尤其是 Bash 写文件或外部编辑器写入。[提醒文案](../../agent-host/src/harness/prompts/browser-notices.ts)

## 人机交接应优先处理

**已经跑通的部分。** 运行中有动作条、停止、接管，页面输入受到遮罩保护。用户主动接管以后，下一次 Agent 操作受阻，用户交还后可以继续。Agent 主动委托时，用户在同一个标签上完成步骤，保留导航和表单状态。交还触发 Core follow-up。手动抢占与受托办理使用不同的恢复规则，分别覆盖“先让我看一下”和“请替我完成一步”。

**原因在 SDK 丢失，用户界面没有发现这个错误。** Harness 告诉模型使用 `task.handOff(reason)`，SDK 实际公开无参 `handOff()`，绑定只发 Space ID，主进程将缺失的原因变成空字符串。测试中点开订单页后真实出现了只有前缀的请求。原有单测直接调用主进程方法并传入原因，覆盖不到这个接缝。修复应使用公有 SDK 到 UI 的测试断言具体文案。[Harness 指引](../../agent-host/src/harness/prompts/browser.ts)、[SDK 方法](../../apps/desktop/src/browser-host/sdk/page-model.ts)、[发送绑定](../../apps/desktop/src/browser-host/bindings.ts)、[接收绑定](../../apps/desktop/src/main/browser/host-bindings.ts)

**交给人之后缺少跨标签入口。** 实测停在用户自己的页面时，当前页保持，控制条不可见。主进程的 `handedOff` 回调为空，面板只根据当前标签所属 Space 展示操作条。建议保持焦点，在原对话和会话列表显示“需要你核对订单金额”，点击才定位该 Space；用户看完可选择完成、稍后或取消，并能回到之前的标签。[主进程装配](../../apps/desktop/src/main/main.ts)、[面板控制条](../../apps/desktop/src/renderer/browser/bars.tsx)

**交还事件没有精确指向原工作。** Agent 主动委托时，“完成并交还”发给父会话的消息只有“浏览器已交还，请继续”。同一父会话有两个待办，或发起者是子 Agent 时，这条消息没有指明该恢复哪个 Space、页、子任务或断言。用户主动抢占后交还则主要体现为控制权变化和后续状态提醒，没有同样的主动 follow-up。另一个区别是 Agent 主动委托后 SDK 允许主动收回，是否等到用户确认依赖指引；用户主动接管则有硬性拒绝。对需要确认的业务步骤，建议把显式完成作为恢复条件。对子 Agent 路由的结论来自实现，本轮没有运行两个真实子 Agent 做交接。[控制权](../../apps/desktop/src/main/browser/agent-spaces.ts)、[交还路由](../../apps/desktop/src/main/browser/agent-runtime.ts)、[状态提醒](../../apps/desktop/src/main/browser/state-reminders.ts)

## 并发调试的三层边界

1. **页面和前台选择**。两个主会话共享项目也可用同名 Space 并行验证。当前选中“我的标签”时，Agent 开新页和选页保留用户的活动页。源码中的保护条件专指用户自己的 Space；用户正在观看某个 Agent 页时，另一个 Agent 页的激活可改变主会话所选标签。建议让“我正在看这个页”和“跟随某个 Agent”成为可区分的意图。[前台选择逻辑](../../apps/desktop/src/main/browser/service.ts)
2. **同源测试数据**。Electron 分区键由 workspace 和存储模式生成。同项目主会话实测共享同源 localStorage。Cookie 与其他分区级存储遵循同一 Chromium 分区边界。共享登录方便协作，独立买家/卖家、已登录/访客测试则需要临时隔离上下文。建议保留用户主动选择共享登录的路径，另外为验证任务提供独立存储生命周期；服务端账号、数据库和测试夹具仍须分别准备。[分区](../../apps/desktop/src/main/browser/partitions.ts)、[Playwright 的测试隔离](https://playwright.dev/docs/browser-contexts)
3. **父子 Agent 的归属**。Core 保留真实调用会话用于权限和审计，同时发出根会话 ID。桌面用根 ID 查找 Space，记录 `agentType`，受控检查主要核对根会话与人/Agent 状态。当前分组标题显示 Space 名称，缺少具体执行者。建议父会话展示所有工作，Space 的实际执行权按发起子会话实例绑定，并显式转交。子任务结束、取消或崩溃时需要有确定的回收规则。父会话显示与子 Agent 独占执行可以同时成立。[Core 路由](../../crates/piarc-core/src/tool_io/browser.rs)、[桌面桥](../../apps/desktop/src/main/browser/agent-bridge.ts)、[Space 校验](../../apps/desktop/src/main/browser/agent-spaces.ts)、[分组标签](../../apps/desktop/src/renderer/browser/chrome.tsx)

重启另有断点。保存仅包含用户拥有且有有效 URL 的页，恢复时归到“我的标签”，选择最后一个页。尚在执行或等待人工的 Space 与内存账本不能支持可靠的跨重启续测。需要恢复的是“哪件事待完成、谁拥有它、应重新核对什么”。浏览器进程重建后应重新观察页面，尤其避免重放提交订单一类有副作用的动作。[保存与恢复](../../apps/desktop/src/main/browser/service.ts)

## 元素选取与圈点勾画

两者有合理的共享层。元素拾取依赖活动页面和 Chromium 的检查模式；它把 DOM、角色、名称、选择器、样式、位置、可用的源码和局部图交给模型。圈点处理冻结的截图，擅长指出留白、遮挡、两个元素之间的关系，也适用于没有合适 DOM 的图形。截图坐标不能保证页面刷新后还能定位；源码定位则取决于框架开发元数据和可用的 source map。两者都需要评论、编号、撤销或删除、图片和一次明确的发送动作。

**实际摩擦发生在连续取样。** 点一个元素后就冻结，在旁边展开包含十余项属性的卡片并聚焦备注。查看一个具体按钮时很有用。在窄侧栏里要比较三个按钮时，每次多一步“继续选取”，卡片占去页面的大块面积。建议普通点击先保留紧凑引用，允许连续点选，展开才显示完整属性；保留键盘主动打开详情、跳源码的路径。框画和序号适合空间关系，当前工具栏和就地卡片同时出现“加入对话”，首次使用者需分辨添加单项还是整组。截图中多枚色点看上去相同，实际画出的线有颜色；需按主题检查色样和选中态。已有工具条标签、快捷键和输入焦点，画布区域的完整键盘选择路径与读屏表现仍须实机验证。[拾取](../../apps/desktop/src/main/browser/picker.ts)、[冻结与切换](../../apps/desktop/src/renderer/browser/use-capture.tsx)、[标注画布](../../apps/desktop/src/renderer/browser/AnnotateCanvas.tsx)

**优先统一证据归属。** 拾取托盘按会话保留，可跨页面积累卡片，批量加入时取第一张卡的 URL；序列化的各元素项缺少各自的页面 URL。跨页收集时，模型可能把 B 页的选择器用于 A 页。补充 Electron 实测先选 Alpha 路由的按钮，再选 Beta 的同名按钮；mock 收到了两个元素的文字、Alpha 的 URL，但未收到 Beta 的 URL。建议每条证据携带页与导航版本、视口和采集时间，在一份反馈里可选加 DOM 锚点及截图区域；刷新后由 Agent 复核锚点。用户可以“指出这个按钮，再圈出它和标题之间的空白”，一次发送。[托盘](../../apps/desktop/src/renderer/browser/picks.ts)、[构造元素项](../../apps/desktop/src/renderer/browser/context-items.ts)、[对话序列化](../../apps/desktop/src/renderer/composer/browser-context.ts)

### 对视觉和无障碍的具体判断

1. 单选详情的源码链接、缩略图与备注框都在同一张卡，选中后备注自动得焦。React 19 夹具中只点了一个 46 × 22 的 Save 按钮，默认即展示字体、字重、行高、颜色、背景、边距等完整信息。对单次诊断有用，批量拾取时这些细节可以延后展开。
2. 标注冻结了用户看到的那一帧，编号、评论和图片可对应，撤销和打码值得保留。建议颜色附可识别的名称或提示，窄栏将次要工具分组；在视觉审查之外，增加仅键盘移动或选择目标、读屏确认当前目标和交接状态的旅程。
3. 当前 Space 分组用标签和状态点提示，代码中分组头是静态 span，与设计增补中“可折叠”的描述有差距。屏幕上存在多个同类子任务时，名称应同时说明工作、执行者和是否待人工。控制条不应依赖用户恰好打开待办所在的页。

本机实测截图：[拾取详情](../../tmp/evidence/BrowserAuditDec02/l4/browser-picker.e2e.ts-a-re-39041-d-a-same-origin-source-map--dev/picker-card.png)、[就地标注](../../tmp/evidence/BrowserAuditDec02/l4/browser-annotate.e2e.ts-an-c4fa8-mbers-and-goes-to-the-input-dev/annotate-card.png)、[人工交接条](../../tmp/evidence/BrowserAuditHandoff/l4/local-dec02-browser-audit.-9fa58-n-innocuous-manual-approval-dev/handoff-bar.png)。这些链接指向本机测试证据。

## 参考产品与适用范围

| 一手来源 | 值得采用的原则 |
|---|---|
| [ego-lite](https://github.com/citrolabs/ego-lite)，本地 SDK 源码 56589ea，本机 Ego Lite 0.6.4.22、指南 2.2.1 | 用临时 Space 实测创建、p1、控制权与结束，帮助公开无参 handOff()。指南把向用户解释人工动作和等待用户确认列为一部分。PiArc 内化了该版本 SDK 并自写 Chromium 快照和平台绑定；上游的原生浏览器实现和宣传性效率数字都不能当作 PiArc 的证据 |
| [ZCode 子会话设计](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/docs/browser-use/2026-07-16-subagent-browser-unavailable-spec.md)，[设计模式](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/docs/browser-use/2026-11-03-browser-design-mode-spec.md) | ZCode 区分普通子 Agent 的父会话展示与工作流子会话自己的 tab。人类点选可形成行内引用，深度编辑按页面能力出现。对 PiArc 最有借鉴价值的是展示归属、执行归属和操作深度可以分别设计 |
| [Playwright MCP](https://github.com/microsoft/playwright-mcp)，[Playwright Trace Viewer](https://playwright.dev/docs/trace-viewer) | 结构化快照适合操作定位；Trace 按动作关联 DOM、日志、请求和截图。PiArc 可为失败断言提供小型证据包，按需看细节并脱敏，避免把整段浏览历史送进模型 |
| [Chrome Inspect Mode](https://developer.chrome.com/docs/devtools/inspect-mode)，[Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp) | 前者将悬停提示和点击后的深度检查分层；后者将请求查询和性能分析作为有名字的任务能力。PiArc 可保留代码模式，只补高频诊断摘要和失败原因 |
| [React Grab](https://github.com/aidenybai/react-grab) | 快速点选后把组件与源码位置交给编码 Agent。PiArc 已有多框架上下文，改进空间在于减少点选到进入输入框之间的操作数 |

已有本地参考覆盖上述主要方向，本轮没有新增 clone。

## 单机性能结果

运行仓库现有探针 `node scripts/perf/probe-browser.mjs --form dev --lane nightly --out …`，再用 `--form packaged` 在同机开发打包版复测。每组延迟测 20 次取 P95，空闲 CPU 按探针定义采样 60 秒，包含 Electron 各进程与 Agent Host，100% 为占满一个核心。每种形态各一轮。

| 指标 | dev | packaged | 项目对照值 |
|---|---:|---:|---:|
| 1k 节点整页快照 P95 | 107.0 ms | 106.4 ms | 250 ms |
| 10k 节点整页快照 P95 | 1,417.5 ms | 1,370.6 ms | 1,500 ms |
| 视图遮挡后的静帧出现 P95 | 49.1 ms | 56.6 ms | 100 ms，暂定 |
| 主进程报告标签可见 P95 | 0.16 ms | 0.14 ms | 100 ms |
| 空闲 CPU，一个前台和两个隐藏页 | 13.10% | 14.91% | 5% |

两种形态的空闲 CPU 都超出预算。优先按进程拆分 CPU，再分别关闭隐藏测试页、预热脚本宿主和预览做归因。10k 节点快照在预算内但余量小，宜继续鼓励视口与子树观察。标签可见是主进程的放置标志，不能拿 0.14 ms 当成用户点击至屏幕呈现的延迟。现有探针也没有测“鼠标选中到卡片可输入”的 P95。电源状态与机器其他活动未作实验室控制，此次证据不足以推断生产用户整体耗电，或认定特定进程是成因。[探针实现](../../scripts/perf/probe-browser.mjs)、[项目预算](../engineering/performance.md)、[dev 原始记录](../../tmp/evidence/BrowserAuditExtra/performance.json)、[packaged 原始记录](../../tmp/evidence/BrowserAuditExtra/performance-packaged.json)

## 下一轮方案的验收依据

| 次序 | 建议验证的用户结果 | 可操作的验收场景 |
|---|---|---|
| 1 | 人能发现、理解、完成并交还任务 | 在另一个标签和另一个会话分别接到任务；可看到任务名、原因、目标页，点击才切换。做完模拟确认后，原请求者在原页重新观察，业务断言通过；重复点击交还只唤醒一次 |
| 2 | 不同 Agent 有自己的空间与可说明的数据边界 | 同项目两个主会话、同一父会话两个同类型子 Agent、两个 worktree 分别验。执行者不可误用兄弟任务的页，普通用户页不跳焦点；独立模式的同源购物车互不影响，共享模式经明确选择仍可复用登录 |
| 3 | 用户可快速指出同一个问题的元素和区域 | 在窄侧栏一次连续选三个元素、补一个区域，只发一条反馈；元素源码和区域坐标分别可解释。跨页同名按钮、刷新重排、无 source map 都能指明来源或要求重新定位。记录从首选到发送的点击数、时间和误选率 |
| 4 | Agent 可以出具可复查的验证结论 | 针对普通、错误、窄屏三种状态，输出预期、实际、通过/失败/待人工、最小证据。交接后新观察，断言再执行；请求失败时能看见动作、有关错误和脱敏请求摘要。待人工和无断言不计入通过率 |
| 5 | 长任务能恢复，复杂任务有实测质量指标 | 关闭预览、切会话、重启、页面崩溃、人工取消、服务重启分别验。固定一组未知页面任务，量化通过率、误报通过率、人工接手次数、用时和 token；两平台分别测，不能用单个平台的一组成功脚本推断整体能力 |

以上均为评估建议。改变存储分区、执行者所有权或恢复语义涉及架构决策，应在方案阶段按现有 ADR 流程取舍。此次未运行外部真实模型、真实账户登录、验证码、支付、Windows 实机或屏幕阅读器测试。
