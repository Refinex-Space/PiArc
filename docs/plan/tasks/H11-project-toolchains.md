# H11 缺少 Git、已有 JDK 与项目 Wrapper 的处理

**依赖** H10。**推荐配置** `gpt-6.2-astra` · XHigh。工具链版本约束、平台安装边界及实际进程可见性需要一起判断。

## 开发者场景

在 macOS 或 Windows 11 上分别准备三个项目，第一个缺可用 Git，第二个有 Maven Wrapper 及兼容 JDK，第三个已有 Python 虚拟环境但缺一个锁定依赖。第一种可能需要准备，后两种应尽量复用已有资源。任务以用户原来要完成的工程检查为终点。起点是 [命令环境](../../../crates/piarc-exec/src/env.rs)、[Core 命令解析](../../../crates/piarc-core/src/tool_io/exec.rs)、[Git 读取实现](../../../crates/piarc-git/src/repo.rs) 及 [Git 发现](../../../crates/piarc-core/src/tool_io/git_status.rs)。沿用 H07–H10 的事实、授权、路由、验证与恢复。

## 交付内容

| 条件 | 产品行为 | 必须能观察到 |
|---|---|---|
| 实际命令环境缺 Git，任务需 Git | 先找获准的现成安装。若用户选择安装，只支持已核对来源、版本及副作用的路径。macOS 优先处理已存在的可信包管理器或系统安装界面，Windows 11 使用可用且支持相应行为的受信任软件源/系统界面 | 软件标识、来源、作用域、依赖、是否可能要求系统权限。拒绝后可降级。原用户态执行上下文重新定位 Git 并执行最小真实仓库操作 |
| 已有兼容 JDK，项目带 Maven/Gradle Wrapper | 按项目约束、Wrapper、可用 JDK 顺序验证。检查 Wrapper 来源/信任与可能的首次下载 | 调用项目本身的入口并完成指定测试。没有另装 Maven，也没有改用户全局 `JAVA_HOME` |
| JDK 与项目不匹配 | 先尝试已安装兼容版本，以本次调用的作用域选用。没有受支持的私有制品时给出明确的准备或人工路径 | 不兼容的可观测依据、缺失验证项、交还后的重新检测。已获准项目私有安装只能使用与 H10 等价的来源和校验 |
| Python 虚拟环境缺一个锁定依赖 | 用项目解释器实际导入。可与用户已授权范围匹配时，使用项目固定来源与摘要的 wheel 在该虚拟环境补齐，再运行原测试。缺可信来源时报告阻塞。用本地合成 wheel 覆盖正反例 | 程序记录解释器身份、依赖版本、安装范围与测试结果，相邻项目和全局包集无改动 |
| Node 兼容，但 npm 的实际版本与项目要求冲突 | 分开探测 Node 与包管理器版本，解析项目声明和 lockfile，优先复用项目指定且可信的管理器。缺可支持的版本时按 H09 展示原因和替代 | 实际运行的包管理器和版本可证实。无需改 Node 的夹具中，额外 Node 安装次数为 0 |

为 Git 的每个受支持系统至少落实一条能走到安装结束及再验证的路径。自动执行只限 Core 能约束来源、参数、安装范围与网络的适配器。包管理器的依赖脚本、全局写入或系统提升超出这些条件时，走**显式人工交接→原会话重检**。手动完成与 PiArc 自动安装分项计数。系统界面缺失、用户拒绝、代理失败或目标平台没有对应制品，保留已能交付的工作并报告剩余条件。

## 验收与交接

1. 先用临时 PATH、假安装器、锁定的回环下载源及调用计数器运行正反例。夹具覆盖陈旧 PATH、两套 JDK、Wrapper 缺失/不可信、包含空格和中文的路径、子进程看见另一版本、拒绝后再次打开同一任务。沙箱/Windows 约束沿用 ADR-0131/0132 的最终决定。
2. 包管理器或安装器的调用验证包括失败后未留误导性成功标记，权限提示交还用户，同目录原文件保留，工具成功而项目编译失败显示两个结论。Windows 已启动进程可能持有安装前 PATH。只清缓存或重开 PowerShell 仍可能找不到 Git。先从可信位置重定位，在正常项目进程中验证。需要重启应用时保存原任务与待验状态，重启后重探。若系统级安装不可避免，在可回收的干净 VM 和测试账号核验。个人开发机的已有全局工具不能充当缺失场景。
3. 先跑 `cargo test -p piarc-git --test checkout`、`cargo test -p piarc-exec`。在本卡新增的 L2 场景按精确 ID 执行，断言调用、副作用、实际工具版本、原任务测试结果与交接次数。把命令、实际平台、包管理器/软件源版本、自动/人工/未运行记录到报告。H12 和 H15 复用同一组实例。
4. 验收按场景判定。显示一次建议仅通过建议步骤，真实安装与重新执行需各自留证。列明下一批适配器进入维护范围的证据门槛，包括支持的来源/架构/版本、兼容性测试和退出办法。

## 执行提示词

读取 `docs/plan/plan.md`、`docs/plan/protocol.md` 和完整 H11 卡。沿实际 checkout 的 Core 路径复用 H10，交付 Git 缺失的受控安装或明确人工交接、JDK/Wrapper 与 Python 环境复用。用隔离夹具先验证分支，再在获准的干净原生系统证明所宣称的支持范围。以原工程任务的真实验证收尾，只交接 H11。

## 本卡交接（2026-12-03）

**macOS ARM64 已从原会话验证 Git、Maven、Python 和 npm 四条工程路径。** 基线为本专项的 `007526fa` 工作树。两端协商 `projectToolchains` 后，模型可以查询 `packageManager`，以及提出 `obtainGit` 和 `installWheel`。较旧的 Core 保留此前已协商的动作。所有改变环境的决定仍经 H09 一次授权。机器级 Git 安装留给开发者和系统安装界面。额外付费模型调用为 0。

| 工程 | 原会话的观察与实际结果 |
|---|---|
| Git | 空的命令 PATH 真实退出 127。机器上已有可信安装时，`git.program` 仍说明原 PATH 的结果，`git.installed` 提供已运行版本探测的绝对路径。Git 面板与 H09 初始化也能复用该安装。固定位置也缺失时，`obtainGit` 留下绑定 checkout 的手动交接，开发者可以拒绝，重复提议沿用决定，独立文件审阅可以继续。未安装时点击重检仍为同一张 `pending` 卡。实测关闭 Core、恢复同一会话，在测试系统候选处接入真正的 Apple Git 2.50.1 后重新定位。原 PATH 仍然找不到 Git，以获准的绝对路径执行 `ls-files --error-unmatch tracked.txt` 取得真实的受控文件。自动机器安装 0 次，夹具人工接入现有二进制 1 次，原生系统安装 0 次 |
| Maven + JDK | 已确立信任的 Maven/Gradle Wrapper 报告入口、工作目录、属性文件、可识别的发行主机和声明摘要。属性声明用于提醒首次运行的下载风险。项目约束优先，Core 只读 JDK 的 release 声明。原选择不匹配时，枚举受保护的系统 JDK 目录，同时保留原选项。`declaredCompatibility` 表示元数据比较，`availability` 保持 `unknown`，真实版本及可用性由下一次获准的工程命令确认。实际使用官方 Maven Wrapper 3.3.4、Maven 3.9.12 与独立公共仓库缓存。原项目用 Temurin 25 编译，运行项目测试退出 1。重新选择 Zulu 17 后，在独立的下一次命令审批中设置本次进程的 `JAVA_HOME`，同一项目重新编译并执行通过，生成 class，测试 JVM 自报的 Java home 与选择一致。两个 `./mvnw -o` 均使用隔离设置，随后重新检查正常命令环境，仍为 JDK 25。额外 Maven/JDK 安装 0 次。真实 Gradle 发行物启动留待另测 |
| Python | macOS 开发者工具 CPython 3.9.6 的真实项目 venv 首次导入报 `ModuleNotFoundError`。受信任 checkout 根的 `requirements.lock` 仅含一项 `name==version --hash=sha256:…`，Core 从 `wheelhouse/` 读取固定版本的本地纯 Python wheel。原生确认展示锁定摘要、源、项目解释器和目标目录，重验后在该 venv 安装标准模块与 `.dist-info`。原项目通过 `importlib.metadata` 核实版本，以实际解释器执行两组工程，收到安装成功＋项目通过、安装成功＋项目失败两种独立收据。相邻 venv 与系统解释器均未发现测试包。正常安装后亦用本 venv 的标准 pip 卸载，确认导入已不可用。损坏 RECORD、启动钩子成员、被占用路径和新增 Edit deny 均拒绝，原文件保留。缺摘要的 L2 返回 `invalidLock` |
| npm | 套件实物 Node 24.22.3 与 npm 11.19.1 分别核对。Core 读取已辨认的 npm 发布包内有界的 package.json，实际 npm 版本由正常受权命令核验。`package.json` 中的 `engines.npm`、`packageManager` 以及实际 lockfile 和格式版本进查询结果。项目要求 8.19.4 且无兼容本地 npm 时，真实 `npm --version` 与 Core 的不兼容结论一致，额外 Node 安装 0 次。另一项目含事先放入的 npm 10.9.4，获准普通命令先核实该入口的版本，再真正以该入口运行 `npm test`，原项目核对 `npm_execpath`、版本和断言。受信任项目的脚本型管理器由普通受权命令运行 |

### 权限、重检和退出

- Git 交接卡给出软件标识、官方来源、附带组件、机器写入与可能的提升。系统安装器提供当时可选的包与安装范围，最终 Git 版本以同会话的实际重检为准。macOS 的已安装 Apple 开发者工具可直接复用，系统启动器本身不会用作缺失时的执行探针。本机 Homebrew 7.0.11 仅做版本盘点，未运行安装命令。Windows 固定位置取自只读 HKLM 的 Program Files 根，重新定位 Git for Windows 后检查实际二进制与版本，保留已有进程环境。未识别的便携安装、失效代理、系统源不可用或拒绝提升时，可保留文件工作、等待人工处理后重检。对原仓库的写操作仍需原有授权。
- Python 自动路径限单个纯 Python 模块或只有 `__init__.py` 的包，且带受支持的 METADATA、WHEEL 和完整 RECORD。Core 校验外层 SHA-256、成员清单、RECORD 的每项路径/大小/摘要、项目解释器身份和私有 `.venv` 的纯包目录，仅创建先前不存在的文件。安装阶段离线，不执行 wheel 代码和 pip。复杂包、平台轮子、构建、额外依赖和无可信摘要的来源交还开发者。若发布中断，保留 `unknown` 供核实实际文件，禁止重放旧审批。正常退出或删除使用 venv 自身的工具，保留项目源文件。
- 私有 JDK 制品、系统范围自动安装和通用包管理器安装器尚未纳入维护。下一项自动适配器需要给出来源和许可、每种 OS/架构的固定版本和完整性验证、执行与网络边界、更新及移除手续、恢复和冲突用例，并通过真实原工程进程。需要写系统目录、运行依赖脚本或提升的步骤仍进入人工交接。复用其他受信任项目脚本依旧经过其正常命令审批。

### 复验入口与平台范围

原始日志、脱敏收据及截图放在 `tmp/evidence/harness/H11/`。H12 可复用 `manual-git.json`、`official-maven-wrapper.json`、`wheel-project-passed.json`、`wheel-project-failed.json`、`npm-conflict.json` 与 `npm-project.json`。H15 可复用同目录契约和下面的离线用例。Rust 使用锁定工具链，macOS 设 `PIARC_GHOSTTY_VT_OFFLINE=1 CARGO_INCREMENTAL=0`，Host 及前端使用项目 Node 24.22.2。

| 实际命令 | 已观察结果 |
|---|---|
| `cargo test -p piarc-git --test checkout`、`cargo test -p piarc-exec` | Git checkout 2 项。命令库 57 项和真实终端登录环境入口 1 项通过。另一个标记 ignored 的终端辅助用例由该入口在 PTY 中运行 |
| `cargo test -p piarc-core --test exec_commands workspace_capabilities`、`cargo test -p piarc-testkit --test sessions git::preparation::` | 能力组 8 项通过，含独立丢失 PATH 及可信系统位置。H09 真实协商、拒绝、越界和中断恢复 12 项通过。`git-red.log` 记录相同 PATH 下缺少可复用的已有安装。`jdk-scope-red.log` 记录开发中绕过普通授权执行 JDK 版本探测的失败，对照最终实现只读声明、无运行时间戳 |
| `cargo test -p piarc-testkit --test sessions git::h11:: -- --nocapture` | 实物 npm 复用测试额外设 `PIARC_H11_PROJECT_NPM` 为干净的公开 npm 10.9.4 安装目录，套件使用已暂存的 native Node+完整 npm。5 项测试覆盖多个成功、拒绝及工程失败分支，严格 mock 不产生费用 |
| `cargo test -p piarc-testkit --test sessions git::h11_wrapper:: -- --nocapture` | 官方 Maven Wrapper 工程 1 项通过。从空目录运行 `python3 crates/piarc-testkit/tests/sessions/git/h11-maven/prepare.py <隔离目录> <JDK17>` 可核对官方发行物并填充公开依赖缓存。`PIARC_H11_MAVEN_ASSETS`、`PIARC_H11_JDK17`、`PIARC_H11_OTHER_JDK` 指向隔离公共资产与两个实物 JDK。未提供材料会打印 NOT RUN |
| `cargo test -p piarc-testkit --test scenarios -- harness-project-git-handoff --exact` 与 `… harness-project-wheel-source --exact` | 每个 ID 各实际运行 1 项通过，分别覆盖拒绝去重、独立工作，以及无可信摘要时零安装。全 L2 280 通过，4 个 Windows 专项按平台跳过，219/219 项能力有映射 |
| `npm run gen:protocol`、`node scripts/ci/check-contract-samples.mjs`、`node scripts/ci/check-protocol-drift.mjs`、`npx vitest run agent-host/src/tools/shell.test.ts agent-host/src/harness/core-reminders.test.ts packages/protocol` | 245 个契约有样本，生成物无漂移。Host 与协议定向 Vitest 1,105 项通过。沿用 H09 的持久 JSON 计划和回执，既有记录的新增可选字段可缺省，未增加数据库表 |
| `node scripts/dev/check-prompt-originality.mjs` | 3,533 份参考文件，受检 12,143 词，连续 10 词匹配为 0 |
| `npm run typecheck`、`npm run lint`、`cargo fmt --all -- --check` | 全库 TypeScript 类型与 ESLint 通过，Rust 格式无漂移 |
| `cargo test --locked -p piarc-protocol -p piarc-store`、`cargo clippy --locked -p piarc-core -p piarc-host -p piarc-protocol --all-targets -- -D warnings` | Rust 协议与存储 98 项通过，Core、Host、Protocol 全目标 Clippy 通过 |
| `cargo clippy --locked -p piarc-testkit --test sessions -- -D warnings` | 保留前序已登记的两个超长测试诊断，位于 `sessions/environments.rs:60` 和 `sessions/input.rs:142`。本卡新增的正常入口用例无诊断。Windows x64 的 `-p piarc-core -p piarc-testkit --lib` 交叉 Clippy 通过 |

macOS ARM64 是上述原会话和进程验收的平台。Windows 11 x64 仅在 macOS 上做 Rust 交叉类型与 Clippy 检查，使用仓库的 C 占位编译器。Windows 11 x64/ARM64 的实际安装界面、UAC、普通用户进程、PowerShell、原生 JDK/Python 文本及路径行为，以及干净 macOS 上的系统 Git 安装均为 `NOT RUN`。应在可回收的干净 VM 或测试账户完成，分别记下安装前缺失、人工安装完整过程、原 PATH 未刷新时重新定位和原工程的退出状态。Intel Mac 原生同样待验。

桌面使用原生 macOS ARM64 的开发包，Electron 的 dev 与 packaged 各 5 项，共 10/10。定向 UI Vitest 40/40。真实路径覆盖缺 Git 后重检、拒绝、wheel 原生确认后由项目解释器导入，以及两种交接卡的明暗主题 axe。Ego 在隔离本地页面实操键盘焦点、420 px 中文布局、受控官网链接和只读重检。Windows 文案布局在 macOS 上验证。人工 Git 交接跨十分钟后等待用户操作。红绿对照在 1.5 秒观察窗内从 16 次轮询降为 1 次。第一次 Git axe 夹具的环境被套件级设置覆盖，恢复独立空搜索路径后原断言通过。官方人工入口和资产说明见 [Git 的 macOS 安装页](https://git-scm.com/install/mac)、[Windows 安装页](https://git-scm.com/install/windows) 和 [Apache Maven Wrapper](https://maven.apache.org/tools/wrapper/)。

## 本轮收口

本机已跑过原会话 Git 重检、真实 Maven/JDK、venv wheel 和项目 npm。机器级 Git 安装留给维护者在可回收的干净系统中操作。Windows 的 UAC、PowerShell 和目标解释器按 Windows 提示词继续。[收口报告](../../research/harness-closeout.md) · [Windows 设备提示词](../windows-harness-handoff.md)

## Windows 11 x64 原生验收（2026-12-03）

`git::h11_wrapper` 在候选 `7f7997fb` 上放开到 Windows，经 Git Bash 运行 1/1。官方 Wrapper 3.3.4 与 Maven 3.9.12 离线构建，在 JDK 21 上原测试失败，在本机明确选择的 JDK 17 上通过，之后普通会话的 `JAVA_HOME` 仍是 JDK 21。本机的 JDK 17 不在 Program Files 厂商目录，Core 只报告 `JAVA_HOME` 的 JDK 并标为不兼容，机器级 JDK 发现为 `NOT RUN`。Maven 审批等待放宽到 120 s，因为前一步是真实构建。打包版 H11 3/3：Git 仍不可用、重检成功、拒绝三条路径，以及 wheel 由真实 `.venv\Scripts\python.exe` 导入。干净 VM 中的 Git 安装、UAC 与机器级安装、Rust 会话模块 `git::h11`（仅 macOS）、Windows 11 ARM64 为 `NOT RUN`。[Windows 一节](../../research/harness-closeout.md#windows-11-x64-原生验收) · [机读摘要](../../research/harness-windows-qualification-index.json)
