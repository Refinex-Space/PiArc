# Harness 合并验收

2026-12-03。维护者将本轮原生验收范围确定为当前 Apple Silicon 开发机。原生 Intel Mac 按维护者决定接受，实机运行次数为 0。Windows 11 x64 已在一台 Windows 设备完成原生验收，见[下节](#windows-11-x64-原生验收)；Windows 11 ARM64 仍待对应设备。每一个真实运行、失败和外部条件都保留自己的记录。[逐卡状态](../plan/plan.md) · [Windows 接力提示词](../plan/windows-harness-handoff.md)

## 版本与证据

夜间主试验固定 v1.2.0 的 `c96793d2` 和专项产品候选 `c2afadd2`。终验记录在 `16978377`。收口时主线已发布 v1.2.2（`a60c9afc`），先将它合入专项核对，保留发布版本、锁文件和驱动构建修正。本轮模型试次单独登记；夜间 36 对的原始通过率、留出划分与区间均沿用原报告。[冻结终验与复现入口](harness-qualification.md)

| 产品与入口 | 模型、试题和实测结果 | 解释范围 |
|---|---|---|
| 已安装的 PiArc 1.2.2，正式应用的“模型与服务商”及普通会话 | xAI 订阅 `grok-4.3` 的连接测试返回成功，界面显示 1,262 ms。在独立的 `invoice-compat` 工程中编辑了两份 SQL。界面如实保留一次 SQLite 命令失败；独立评分器以实际文件在 SQLite 中检查不同客户、排序和空账户余额，7/7 通过，两次重评相同 | 证据属于正式 1.2.2 和这份工程。只给临时项目操作，拒绝工作区外的规则导入。会话正常结束后已归档，临时项目已从侧栏移出 |
| 原生 Codex CLI 0.172.0，现有 ChatGPT 登录 | 请求 `gpt-6.2-sol`，在同题独立初态实际执行命令并修好两份 SQL。完整试次的 7 项断言与重评全部通过 | 原生客户端有独立的订阅入口。第一次采集因缺少 CLI 二进制身份而未生成有效清单，随后在新目录补录完整试次。不能由此推定 PiArc 能使用相同的订阅共享额度 |
| Pi 的独立 OAuth 注册 | OpenAI 订阅共享请求返回额度耗尽；xAI 的本地 Pi 凭据刷新返回 `invalid_grant`。两条都未获得模型输出 | 使用与 Agent Host 相同的系统代理路径后核对了上述答复。PiArc 自有 xAI 账号已由正式 PiArc 应用单独验证。恢复 OpenAI 共享额度或在独立候选测试账户授权后，可补相同模型的产品对照 |

真实订阅测试使用既有账户，未启用按量 API 或购买额度。独立模型调用的原始回复、账号标识和凭据均不进入持久索引。原 H15 的三家 Pi SDK 适配器各通过相同三道严格 mock 工程；真实云推理的覆盖按产品、账号和任务读取。[适配器检测实现](../../scripts/harness-eval/qualification/providers.mjs)

## 第二个本地工具调用模型

从发行清单核验 5 个文件后，在独立的环回 Ollama 0.40.17 服务运行 Qwen3 8B，快照 SHA-256 为 `500a1f067a9f782620b40bee6f7b0c89e17ae61f686b92c24933e4ca4b2b8b41`。关闭云端回退。所有工程均为冻结的开发题，新模型的分数只计入这个快照；本轮未使用已揭盲题作新的独立留出。[官方模型包](https://ollama.com/library/qwen3:8b) · [试次身份和重评索引](harness-closeout-index.json)

| 试验 | 观察 | 决定 |
|---|---|---|
| v1.2.0 与专项产品候选 | 每侧 3 道题各 1 次，全部正常结束。两侧都完成了配置只读问答和正确报告失败的实际审计。候选还用原 Wrapper 完成工程，旧版该题失败。两侧各 3 次工具动作，总计 **旧版 2/3、候选 3/3** | 该模型能通过正常工具入口交付。三个开发题的配对差区间覆盖 −100 到 +100 个百分点，样本用于诊断 |
| H13 单处编辑提示 | 合并 H01 与附加工程判据，旧提示和试验提示均 **2/4**，4 对打平。两侧实际动作分别为 7 和 6，符合“编辑片段不唯一”条件的机会都是 0 | 单处编辑提示保留为试验 |
| H13 工具配置 | 默认 **3/6**，保守 **2/6**。有明确技能请求的成功次数为 1 和 0。6 对中有 1 对保守配置失败、默认成功。H13 共 20 次已启动、可评分，19 次正常结束；默认配置的一次重复题触及原共享批次时限 | 保留可使用 Skill 的默认配置和用户的显式覆盖 |
| H14 编排 | 直接执行、轻量 Todo、只读委派引导分别 **2/4、2/4、2/4**，12 次均正常结束。三组主请求分别 8、10、7 次，Todo 组写过 2 次清单。真实模型发起子会话 0 次，辅助请求 0 次 | 沿用直接执行默认。只读子代理的受限执行路径已有严格 mock 验证，这一批真实模型未实际触发委派 |

三组使用原评分器和真实 Core/Agent Host。三道题的新旧版本比较采用 H02 的普通受限测试配置。候选可声明较新版的环境发现与准备工具，授权仍限于合成工程；原冻结夜评则对两侧显式禁用了这两个工具。这里比较整套版本的行为，不能将一次成功差异归因于某一工具。H13、H14 使用各卡冻结的产品构件，v1.2.0 与专项产品比较使用 `c96793d2` 和 `c2afadd2`。本轮 6、20、12 个试次分别归档。索引保存每个新计划的实验定义、模型摘要、产品映像、`pairId` 与清单摘要，原件可以再次重评。费用为本机推理 0 元。

## 本机复核

- `cargo clippy --locked -p piarc-testkit --all-targets -- -D warnings` 先在两个会话测试的函数长度上失败。提取原有断言和合成输入后全目标通过；两个原会话测试实际运行 2/2。修复提交 `d019fe2a`。
- 完整中英文目录的格式化用例发现，H12 收据新增的 `outcome`、`skipped`、`cancelled` 缺少测试值。补齐后逐键验证，另与 ICU 的实际结果比对纯文本目录项。每个只包含字面文本的条目都与原 ICU 格式器对照。Ego 在本地隔离页面打开中英文过期收据的详情，核对 1 通过、1 跳过、0 取消，并确认“查看原工具步骤”将键盘焦点移至源项。
- Windows 入口核对实际 Windows 11 客户端与处理器架构，每组 Cargo 和 Electron 用例需实际运行。两种协议的项目都要有运行中 Electron 架构、原测试未改和退出码从 1 到 0 的收据。macOS 已验证入口拒绝、架构判别和收据校验，Windows 原生结果由对应设备生成，x64 的结果见[Windows 11 x64 原生验收](#windows-11-x64-原生验收)。[自动入口](../../scripts/harness-eval/qualification/windows.mjs)

原生 Intel Mac 的维护者验收与 Rosetta 的观测分别登记。既有 Rosetta 包使用原测试时限，两轮共 0/10。收口又用原生 arm64 Playwright 驱动同一份 x64 应用，五项仍超时。独立观察确认 x64 窗口可见且有焦点，初始 4 秒内出现超过一秒的渲染帧间隔。此前从 x64 包加载的 Core/Host 已两次完成 7/7 项工程断言。更换驱动不能将转译结果记作 Intel 实机通过。[原平台索引](harness-native-qualification-index.json)

## 打包与启动

本地开发包由 `npm run package:desktop -- --flavor development --arch arm64` 构建。正式应用和新开发包的身份分别记录。与先前专项包逐字节核对，新包的 Core 模块 SHA-256 和 Agent Host 分块清单 SHA-256 相同，桌面资源与应用版本发生变化。

可信的 `app://piarc` 工作台模块启用 Chromium 的 V8 代码缓存，字面量菜单标签直接取目录值，含 ICU 语法的标签继续经格式器。两份包分别使用新的临时用户目录各启动 4 次。旧包的 V8 缓存中找到 0 个工作台资源键，新包找到 10 个，共 2,187,537 字节。该观测验证了磁盘缓存确实生效，用户实际等待时长仍以独立启动探针为准。

原 `m1-max-32g` PR 档每个指标测 5 组。冷启动为 **799 ms**，旧基线 464 ms，相对门槛未过；工作区就绪为 **677.7 ms**，旧基线 944.7 ms，通过。冷启动指标实测值在 1,000 ms 绝对预算内。未改门槛、基线或 100 个会话实际出现在侧栏的验收条件。

另行预登记 5 个交错组，每侧每组 5 次新进程。两份包的五组中位数再取中位数，改动前为 **826 ms**，改动后为 **806 ms**；五对中两对变快、三对变慢，不能据此断言在其他机器上有稳定的时长收益。作为环境诊断，同版裸 Electron 仅创建窗口和 100 行静态 DOM 的 10 次中位数为 **388.5 ms**，该对照省略 Core 和工作台。历史 PR 红项保留，两个对照均不替代它。[逐组观测及实际包身份](harness-closeout-index.json)

**本地合并裁定。** 维护者将可接受范围交由专项负责人决定。本次接受已有的冷启动相对偏差并单列跟踪。25 次正式探针实测均在 1,000 ms 内，最大值 904 ms，工作区就绪达标。保留 464 ms 基线、10% 相对阈值和原始失败退出码。后续桌面性能专项在同机、接电、无并行构建的条件下重跑原五组探针；当前基线对应的相对通过线为 510.4 ms。此次接受只适用于本次 Harness 本地合并。[性能门禁](../../scripts/perf/gate.mjs) · [验收与发布决策](../adr/0123-agile-release.md)

## 合并树的检查结果

| 入口 | 实测结果 |
|---|---|
| `npm test -- --maxWorkers=2`（仓库锁定 Node 24.22.2） | 401 个文件，3,681 项通过，1 个 Windows 路径用例按平台跳过 |
| `cargo test --locked -p piarc-testkit --test scenarios`、能力覆盖与威胁映射 | L2 共 288 项，284 通过、4 项 Windows 场景按平台跳过。219 项 active 能力均有覆盖；20 条威胁、88 项对策的映射检查通过 |
| `cargo test --locked -p piarc-core --test harness_network_routes`、会话目标的 `recovery:: verification:: orchestration::` | 真实网络路由 14/14，恢复、证据与编排会话 23/23 |
| ARM64 打包版 Playwright，一次实际运行 7 个相关文件 | **27/27**。两种模型协议的原工程检查均从退出 1 变为 0；原测试文件保留，各有 4 个受控请求。其余覆盖 Git、私有 Node、wheel、后台与浏览器等路径 |
| `npm run typecheck`、`npm run lint`、`npm run audit:deps`、Quick check 的发布契约 | 均退出 0，发布契约测试 17/17。应用版本继续是 1.2.2 |
| `cargo check --locked --target x86_64-pc-windows-msvc -p piarc-testkit --test sessions` | 在 macOS 使用仓库的 C 占位编译器通过类型检查。原生 Windows 链接、执行与 GUI 仍由 Windows 提示词接续 |

## Windows 11 x64 原生验收

2026-12-03，在 Windows 设备上按[接力提示词](../plan/windows-harness-handoff.md)执行。增量包 `PiArc-harness-main-7cb23d2e.bundle` 的 SHA-256 与提示一致，`git bundle verify` 通过，头为 `refs/heads/main` → `7cb23d2e`，与已推送的 `origin/main` 相同，前提 `v1.2.2`（`a60c9afc`）本机已有。验收在独立 worktree `test/harness-windows` 进行，本机原有分支未动。自动入口的候选为 `7f7997fb`，即 `7cb23d2e` 加两个修复提交；分支末端 `3617d2b0` 又修正了 harness-eval 脚本的 Git 配置，与入口步骤无关。[机读摘要](harness-windows-qualification-index.json)

| 项 | 实际值 |
|---|---|
| 系统 | Windows 11 专业版 26H2，build 26300，CIM `ProductType=1`（客户端） |
| 机器与 CPU | HUAWEI KLVG-XX 笔记本（物理机），13th Gen Intel Core i5-1340P，16 逻辑处理器，15.7 GB；CIM `Architecture=9`（x64） |
| 驱动与工具链 | 官方 Node 24.22.2 x64 解压到项目 `.tools/`（未改全局 nvm），npm 11.19.1；Rust 1.99.1 `x86_64-pc-windows-msvc`；Git 2.56.0.windows.3；Python 3.14.3 |
| 打包产物 | `PiArc-win32-x64` 开发包，Electron 45.3.2 x64，内置 Node 24.22.2，非转译运行。本次没有使用仿真程序 |

**自动入口。** `node scripts/harness-eval/qualification/windows.mjs` 在 `7f7997fb` 上得到 `automated-checks-passed`，证据目录 `tmp/evidence/harness/windows-x64-I7nLFW`（`summary.json` SHA-256 `d8e8ba34…2e21`）。除打包外，11 组实际执行 58 项，全部通过，跳过 0：路由 10、恢复 10、验证收据 9 三组 Cargo，以及打包 Electron 的 Windows shell 2、R2 2、H09 3、H10 4、H11 3、H12 7、浏览器验证 7、WebFetch 代理 1。路由测试另有 4 项 Seatbelt 用例按 `cfg(target_os = "macos")` 不在 Windows 编译。Anthropic Messages 与 OpenAI Chat Completions 两份修复收据都记录 `win32`/`x64` 的运行中 Electron、原测试未改、4 次受控请求，项目退出码从 1 变为 0。

**第一次失败与修复。** 原始失败目录均保留。

| 证据 | 提交 | 失败 | 处理 |
|---|---|---|---|
| `windows-x64-cpyIrf` | `7cb23d2e` | 打包下载锁定的 sherpa-onnx 运行库时 `ECONNRESET` | 网络问题。改用按锁文件复核 SHA-256 的本机缓存后重跑 |
| `windows-x64-S36Kp4` | `7cb23d2e` | 验证收据 8/9：旧会话夹具把 `canonicalize` 的 `\\?\` 路径写入 Pi 会话头，Pi 生成的目录名含 `?` | 单独复现后，按 Pi 实际记录的 `process.cwd()` 写法修正夹具（`7f7997fb`） |
| 同上 | `7cb23d2e` | H10 1/4、H12 6/7：私有 Node 安装卡一律显示“目录已变化或被占用”，损坏归档也看不到 SHA-256 错误 | 产品缺陷。`DirectoryBinding::remove_empty` 通过克隆的句柄删除暂存目录，Windows 打开目录时不带删除共享，原句柄未关就报 os error 32；`cleanup` 的失败又覆盖了原本的结果。新增 `piarc-fs` 跨平台用例先复现 2/2 失败，改为消费最后一个句柄后 2/2 通过，原 H10/H12 套件 11/11（`f88e7d4f`） |
| `windows-x64-v4SzDf` | 修复中的工作树 | H10 3/4：新增的第二 checkout 断言在同一测试中复用严格 mock 场景 | 测试自身问题，改用已有的 `h10-node-offer` 场景 |
| `windows-vitest` | `7f7997fb` | `npx vitest run scripts/harness-eval` 35/36：评分器夹具把 `GIT_CONFIG_GLOBAL` 设为 `os.devNull`，即 Windows 上的 `\\.\nul`，Git for Windows 2.56 打不开，每次 git 调用都退出 128 | 与 Core 一致，Windows 上改用 `NUL`。共用常量放在 `scripts/lib/repo.mjs`，覆盖评分器、批次与两个资格脚本；harness-eval 与 lib 82/82（`3617d2b0`） |

**平台独有行为。** 临时目录 `TMP`/`TEMP` 指向一个同时含空格和中文的路径；会话夹具本身也带空格和中文。

- H06：`background_tasks` 4/4，KillShell 结束子进程和孙进程且保留输出，其他会话停不了；`terminal_windows` 2/2；`exec_commands` 12/12；`piarc-exec` 54/54；会话层 `tasks::` 2/2，Agent Host 被杀后后台命令继续，退出时结束整棵进程树；打包版 `agent-host-kill` 1/1。前台取消与停止 Monitor 后私有监听全部关闭，计数为 CONNECT 2、GET 2、关闭的适配器 2。
- H08：路由用例在 Windows 上经普通完整性的 PowerShell 运行 node 和 npm，10/10。普通 Node 经所选上游 CONNECT 1、源站 1；npm 项目里的代理设置无法替换命令适配器，所选上游 CONNECT 1、项目代理 0、TLS GET 1；Node 使用不受信任的 CA 时 CONNECT 1、TCP 1、GET 0；下载遇 407 时 CONNECT 1、源站 TCP 0；证书名不符时源站 GET 0；PAC 的拒绝不会退回 DIRECT。Windows 系统 PAC 与机器级代理设置未运行。
- H10：打包版 4/4。私有 Node 24.22.3 的 PE 机器类型为 x64，与运行中 Electron 一致，位于用户数据目录内；原项目的通过、失败两种结果都实际得到，每次安装只下载 1 次。同一应用里另开第二个 checkout 时，它得到自己的待批准安装卡，项目测试没有运行，下载仍为 1 次。损坏归档在激活前报完整性失败，拒绝安装时不下载。替换时文件被占用的情况未运行。
- H11：`git::h11_wrapper` 放开到 Windows 后经 Git Bash 运行 1/1。官方 Wrapper 3.3.4 与 Maven 3.9.12 离线构建，在 JDK 21 上原测试失败，在本机明确选择的 JDK 17 上通过，之后普通会话的 `JAVA_HOME` 仍是 JDK 21。本机 JDK 17 不在 Program Files 的厂商目录下，Core 只报告 `JAVA_HOME` 的 JDK，并标为与声明不兼容；机器级 JDK 发现未运行。打包版 H11 3/3：Git 交接卡先报告仍不可用、重检后成功，另有拒绝路径；wheel 获原生确认后，由真实 `.venv\Scripts\python.exe` 导入。
- 未运行：Windows 11 ARM64；在可回收的干净 VM 中缺 Git 后由用户经官方界面安装、重检并继续原任务（本机没有这类 VM）；UAC、机器级安装、系统 PAC；仅限 macOS 的 Rust 会话模块 `git::toolchain`、`git::h11` 与 `harness_toolchain`，Windows 上由打包桌面套件提供对应证据。

**真实模型。** 这个候选没有在独立测试配置里登录模型，本次没有动用户日常配置里的账号，云模型对照未运行，费用 0。

**本机检查。** `cargo fmt --all -- --check`、`cargo clippy --locked -p piarc-fs -p piarc-testkit --all-targets -- -D warnings`、`npm run typecheck`、改动文件的 ESLint 与 Prettier 均通过；`piarc-fs` 91/91。在 `3617d2b0` 上用 `vitest run --maxWorkers=2` 跑完整套件两次，结果相同：401 个文件，3,680 通过，2 跳过（macOS 专用的更新替换辅助脚本），0 失败。改动的 Rust 测试与脚本未在 macOS 复跑。

## 复现和补证

从[收口索引](harness-closeout-index.json)取某份 `definition` 存为 JSON，经 `node scripts/harness-eval/run.mjs --plan <definition.json>` 重新冻结。按 H02 的离线配方准备对应产品映像，`PIARC_EVAL_OLLAMA` 指向实际持有上述快照的独立本地服务。再运行 `--run <frozen-plan.json>`。H13、H14 的每组冻结计划使用定义的 `name` 命名，放入同一研究目录后可分别使用 `development.mjs --run/--regrade` 与 `orchestration.mjs --run/--regrade`。新运行使用自己的 ID。已有原件只需 `--regrade <trial-manifest.json>`，两个同计划批次可用 `--compare <左侧批次> <右侧批次>`。安装版与原生 CLI 的 SQL 试次保留了可供评分的文件快照。[评分器](../../scripts/harness-eval/run.mjs) · [H13 工程配方](harness-tool-prompt-study.md) · [H14 工程配方](harness-orchestration-study.md)

三家独立云服务商在同一候选、同组任务上的成功率仍需对应服务商的实际授权和配额。要补 OpenAI 产品路径，可在共享额度恢复后从候选的独立测试配置进行；原生 Codex 的 ChatGPT 登录可用性单列。Windows 和干净系统上的安装按维护者指定的设备继续。本轮的验收范围和复现材料允许在本地合并，发布、签名和远端推送另行安排。
