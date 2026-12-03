# H10 隔离安装并实际使用项目的 Node 工具链

**依赖**　[H08](H08-network-routes.md) 的受检下载路线与代理夹具、[H09](H09-scoped-preparation.md) 的范围化确认和操作对账。阅读[总计划](../plan.md)和[逐卡执行规范](../protocol.md)。

**推荐配置**　`gpt-6.2-astra`，推理深度 `xhigh`。需要将完整性校验、各平台安装布局、执行环境和中断后的恢复串成一条用户能走通的路径。

## 目标与基线

在一个声明兼容 Node 版本、当前执行上下文却没有可用 Node 的项目里，开发者从正常对话批准一次具体的准备操作。Core 获取同一份可核验的官方发行物，只对该 checkout 的获准项目命令激活它。助手在原会话继续运行项目检查，分别报告工具安装结果与项目验收结果。

仓库已经固定 Node **24.22.3** 的四个发行物，包括 URL、字节数、SHA-256、归档根目录和平台/架构。计划编写时已将四个摘要与 Node.js 官网公布的相同版本清单逐一核对。macOS arm64/x64 是 tar.gz，Windows arm64/x64 是 ZIP。开发预取脚本只为打包流程分发 Agent Host 所需文件。运行产品时的安装权限与目录须由 Core 单独管理，沿用该份锁定数据与现有下载器。若主线锁已经升级，先记录差异，逐目标验证新来源及 H07 兼容条件再更新本卡交接。[仓库锁文件](../../../third-party/binaries.lock.json) · [构建期预取](../../../scripts/dev/fetch-binaries.mjs) · [Core 下载原语](../../../crates/piarc-web/src/download.rs) · [官方 24.22.3 摘要](https://nodejs.org/dist/v24.22.3/SHASUMS256.txt) · [Node.js 官方签名密钥](https://github.com/nodejs/release-keys)

**决策关口**　[ADR-0131](../../adr/0131-harness-network-routes.md) 与 [ADR-0132](../../adr/0132-scoped-environment-preparation.md) 涉及出网与环境准备的授权。两项决策均已接受，先完成锁元数据、无副作用的对照夹具与归属设计。运行时安装、激活、实际项目写入按已接受的条款实施。

## 交付内容

1. **从原任务进入。** 使用两个受控 checkout。第一个项目的版本声明与官方固定版本兼容、当前命令确实缺失 Node，原任务有可观察目标，例如运行自带测试、检查其输出文件。第二个 checkout 同时打开，用来检查作用域。在第一个会话由 H07 返回缺口，H09 展示准确版本、来源域名、归档类型、下载大小、写入范围、路由、预期验证与清理方式。已存在兼容版本、声明不兼容、用户拒绝时，各走相应的复用或阻塞路径。
2. **Core 获取并验证。** 只从该平台和架构对应的受信任锁记录构造下载。项目文件仅提出所需版本，来源/摘要以随产品分发的元数据为准。按 H08 的目标/跳转准入和有效代理，经既有 Downloader 在暂存位置下载，限制实际字节数、校验固定 SHA-256，再处理归档。源站动态返回的“当前最新”或随下载一起给出的校验值不能覆盖锁。更新锁元数据时另走正常审查并复核官方来源或签名。407、TLS 失败、取消、大小或摘要不匹配须保留具体阶段，禁止启动该二进制。
3. **隔离并原子激活。** 用规范化 checkout、平台/架构、锁定版本和发行物摘要标识 Core 管理的私有目录。PiArc 的准备与激活不能跨 checkout 选择或覆盖工具。Windows 普通进程共享当前用户身份，此目录名本身无法抵挡同用户的其他进程改写文件。只解出竖切所需的官方成员，限制展开总量、目录边界与链接。处理 Windows ZIP、macOS 模式位、不同体系结构、带空格和中文的路径。暂存与最终目录同卷。以同一目标互斥并先复查，完整验证后原子提交，已有同名用户文件必须停手。中断的自有暂存可识别，用户文件与其他会话正在使用的版本不能纳入回滚。项目中的 PATH、用户 shell 配置、系统注册和包内 Agent Host 运行时都不是本次安装目标。
4. **用原任务验证。** 每次激活先核对已安装成员的可信身份和内容摘要，发现目标被替换、移动、链接改指或摘要不符即失效并停止。由 Core 为 H09 操作绑定的 checkout 选择真实可执行路径，或仅在本子进程的受控前置目录生效。让新建的真实项目命令进程使用获准的私有 Node。检查实际 `process.execPath` 归属、`process.versions.node` 和小型运行测试，再通过原调用的命令权限/沙箱执行项目验收。多个命令之间的 PATH 与选择变化均须有据可查。不要只在安装器自己的进程里调用 `--version`。保留全局登录环境缓存，按 checkout 刷新 H07 的相关事实。同一会话的新命令即时可用，用两个 checkout 的同名文件及不同选中版本作交叉测试，另验证 Agent Host、MCP 和相邻项目的 Node 解析不被改变。若首卡只交付 Node 可执行文件与内建 `node --test`，须如实列出 npm 等未验入口。[普通命令与缓存](../../../crates/piarc-core/src/tool_io/exec.rs) · [已有命令包装](../../../crates/piarc-core/src/tool_io/exec/launch.rs) · [沙箱准入](../../../crates/piarc-core/src/tool_io/sandbox.rs)
5. **重启与清理。** 复用 H06/H09 已发布的执行标识、检查点和失效规则。在下载中断、校验完成但尚未激活、已激活但回执丢失、两个会话同时申请等情况下分别对照现实状态。只在来源、目标、版本和有效授权仍匹配时继续适用步骤。验证阶段可重做只读观测，已执行的变更不能因断连自动重放。若原命令是多步的、其前半段可能已产生副作用，应让模型依据当前事实选择已授权的后续动作。回填 H05 的验证收据，旧版本或其他 checkout 的通过证据不转移到本次任务。

## 验证与通过条件

- 先建立真实失败。准备有 `node --test` 检查的小工程，注入不含可用 Node 的**项目命令环境**。测试框架自身可使用 Node。旧路径应无法运行用户的检查，且没有查看或更改用户的全局工具。模拟审批由开发测试钩子处理，不接入生产账号或机器级包管理器。
- 在受控本地 HTTPS 源与代理中测许可前零下载/写入、拒绝后不重复询问、代理拒绝后源站计数、损坏摘要、错误架构、超界归档、中途取消、分区满等代表性失败，以及已有目标内容、同一目标并发。断言实际操作次数和激活记录，失败项不能出现在可用能力清单。受控小发行物可用于故障注入。至少另跑一次**该平台实际官方发行物**，在正常会话完成下载或使用已核验的同版本试验副本、验证、激活、原项目检查的全流程，明确区分本地网络夹具与真实远端下载。
- 两个 checkout 分别核验可执行文件归属。另用一个故意保留失败断言的工程，证明安装成功后仍能报告原任务检查失败。进程崩溃后打开原会话、执行一次对账，验证不会二次激活或把另一次执行误作恢复。
- 下列第一个命令是已有下载器回归。后两个是本卡新建的 Core 集成和 L2 严格 mock 入口。实施后确认各自确实发现测试。若修改 AHP，执行协议生成与契约正反例，再复跑下列路径。

```text
cargo test -p piarc-web --test download
cargo test -p piarc-core --test harness_toolchain
cargo test -p piarc-testkit --test scenarios -- harness-toolchain-resume --exact
```

macOS 原生检查实际 Node 运行、文件模式和沙箱项目测试。Windows 11 原生检查普通完整性、实际 `node.exe`、PowerShell 路径和正在使用的文件。按 OS/架构逐栏报告实际运行、只校验归档、交叉编译和 `NOT RUN`。单个平台的四份摘要核验不能代替四种原生执行。

## 交接

向 [H11](H11-project-toolchains.md) 交付一条可重跑的真实安装旅程、能力选择/失效入口、来源校验和两类退出收据，作为评估后续适配器的标准。向 [H12](H12-delivery-experience.md) 交付拒绝、下载失败、部分完成、已安装但项目仍失败四种开发夹具与可披露字段。向 [H15](H15-qualification.md) 交付实际覆盖的系统、架构、校验摘要及平台缺口。

## 执行提示词

请在专项 worktree 执行 `docs/plan/tasks/H10-isolated-toolchain.md`，先通读完整卡、`docs/plan/plan.md`、`docs/plan/protocol.md`、H08/H09 的交接与两份已接受的 ADR。从当前项目命令缺 Node 的失败工程入手，沿真实会话走完确定版本、范围化授权、校验官方固定发行物、checkout 私有激活、实际命令验收与重启对账。重用同一锁、下载与审批路径，保留拒绝、代理错误、并发以及项目验收失败的对照。运行卡上定向命令，分清模拟发行物与原生官方二进制，记录待验平台和 H11/H12 所需证据。本次只执行 H10。

## 工程交接（2026-12-03）

基于 `204a8937` 的工作树已跑通 macOS ARM64 原会话的私有 Node 安装。安装前真实项目的 `node --test` 以 127 退出。一次原生同意后，原项目新进程的 `process.execPath` 等于计划中的 checkout 私有路径，`process.versions.node` 为 24.22.3。通过工程的 H05 收据记为 1 项通过、进程退出 0，故意保留失败断言的工程记为 1 项失败、进程退出 1。两者的准备收据均为 `succeeded`，各自的受控 HTTPS 源只收到 1 次请求。

### 授权、选择与恢复

- 会话先经 H07 读取实际命令环境与项目声明。正常的 `PrepareWorkspace` 在双方协商 `checkoutNodePreparation` 后可提出 `installNode`。更早的 Core 仍只接收原有 Git 动作。兼容的既有运行时返回已观察路径和版本。未声明、不可读、不兼容和自定义解析不发起安装。根与子会话复用 H09 的专门权限、连接、有效期、checkout、空闲检查、指纹、拒绝去重与原生输入。模型无法指定下载 URL、安装命令或全局配置。
- 同意界面显示锁版本、目标架构、完整源地址、归档类型、字节数、SHA-256、目标目录、路由类别、清理与项目验证范围。手动代理的具体选择进入指纹，网络请求使用同意时复核的路由；每一跳继续经过 H08。归档摘要来自原有四目标锁，新增四个从已核验官方归档中独立计算的成员摘要。H08 仍支持既有下载调用，H10 传入独占创建的文件句柄将传输固定到本次暂存，不按路径重开或删除其他文件。
- Core 数据目录的 `toolchains` 下按规范化 checkout 身份、平台、版本和发行物摘要派生目标。每次同意使用自己的暂存目录。macOS 的 `bin/node` 与 Windows 的 `node.exe` 按固定成员选取，归档文件名不参与目标路径计算。展开总量上限 600 MiB、成员 160 MiB、条目 40,000。目录与文件句柄绑定设备和文件索引，只发布单个核验成员。最终目录在同卷独占创建，文件独占改名。已有文件和其他 checkout 的安装保持原位。
- 安装后可在同一 checkout 的获准 Bash/PowerShell 调用里使用字面形式的 `node --test`、单个 JS 测试文件（含 TAP/spec）、运行单个 JS 文件、查询版本或 `process.execPath`。Core 用原沙箱和命令环境直接启动选定程序。每次启动前复核当前 checkout、声明和文件身份，并在 H05 收据准备完成后校验实际成员 SHA-256。普通命令继续使用既有路径；工作区的 MCP、Agent Host、终端和登录环境没有增加私有 PATH。复合 shell 命令不自动改写或重放。npm、npx、任意 CLI 参数、自动更新及卸载管理不在本卡的产品验收范围。
- 数据库第 25 次迁移增加 `checkout_nodes`，关联 H09 的持久派发与 H05 的 attempt。验证包含两次真正的子进程退出，两处均保留未结束的派发记录。恢复原会话后，`unknown` 配合 `observedInstalled: false` 表示完整归档已校验、尚未发布，`true` 表示曾发布的确切目录、成员身份及内容仍然匹配。替换成另一文件后观察转成 false。两种情况均只清理能确认归属的暂存，不补发下载、发布或原项目检查；旧许可不恢复。文件系统操作与 SQLite 记录无法构成跨资源事务，若崩溃发生在文件创建与身份记录之间，无法确认归属的残留需要人工检查。
- 同用户下具有写权限的外部进程仍能更改或移动文件。已覆盖在下一次启动前发生的变化。哈希检查与操作系统按路径启动是两步，无法据此保证抵御同用户进程恰好在两步之间替换文件。Windows 普通进程的实际沙箱边界遵循 ADR-0057。

### 复现与覆盖

从仓库根目录运行。普通开发机可用打包缓存的原生归档；设置 `PIARC_H10_ARCHIVE` 可指定已核验的本平台官方归档，`PIARC_H10_SECOND_NODE` 指向不同兼容版本的可执行文件。四归档检查的 `PIARC_H10_ARCHIVES` 是包含四个原文件名的目录。缺少实物的专项用例输出 `NOT RUN`，本次实测已提供所需文件。将 `PIARC_H10_EVIDENCE` 指向已创建的临时目录可导出以下脱敏收据。

| 检查 | 本次证据 |
|---|---|
| `cargo test -p piarc-web --test download`；`cargo test -p piarc-core --test harness_network_routes` | 下载器 8 项通过。H08 路线 14 项全部通过（测试内另启动过一个仅筛选 1 项的子进程）；覆盖代理 407 后未绕过、TLS 校验、目标/跳转限制、取消、校验不匹配 |
| `cargo test -p piarc-core --test harness_toolchain` | 3 项通过。真实缺 Node 的 Bash 项目进程，以及同一目标独占发布、外来文件保护、源成员身份变化、同目录无关文件保留 |
| `cargo test -p piarc-core --lib tool_io::preparation::artifact -- --nocapture` | 6 项通过。四份真实官方发行物均走生产 Rust 解压器；另用小归档或受控写入端检验链接、越界成员、展开超限、错误二进制和磁盘满。磁盘满通过写入失败注入，未填满机器实际磁盘 |
| `cargo test -p piarc-testkit --test sessions git::toolchain:: -- --nocapture` | 6 项通过，使用真实 Core、Host、本地严格模型和环回 TLS。含成功与失败项目、下载中断、并发点击与两个会话、声明不符、预先占用和拒绝策略、两个 checkout 的实际不同运行时、独立 Host/MCP，以及原地改字节、同内容换 inode、改为符号链接、移动目标目录和变更声明后的拒绝。两次分别在校验后、发布后中止独立 Core 进程，重启后从原 SQLite 和文件系统读取原派发。核心收据在 `project-passed.json`、`project-failed.json`、`verified-before-publication.json`、`lost-publication-receipt.json` |
| `cargo test -p piarc-testkit --test scenarios -- harness-toolchain-resume --exact`；全量 `-- --results <报告>` | 精确发现 1 项，实际缺 Node → H07 → H09 → 拒绝 → 独立结果文件。全量 278 通过、4 个 Windows 场景按平台跳过。能力清单 218 项均有覆盖 |
| `cargo test --locked -p piarc-protocol -p piarc-store`；`npm run gen:protocol`；`node scripts/ci/check-contract-samples.mjs`；`node scripts/ci/check-protocol-drift.mjs` | Rust 协议与存储 98 项通过，空库与重复迁移一致、拒绝未来版本 26。245 个契约都有样本，修订的输入与结果另有正反例，生成物无漂移 |
| `cargo test -p piarc-testkit --test sessions git::preparation::`；定向 Agent Host Vitest、typecheck 与提示词检查 | H09 真实 Git 回归 12 项通过，Host 工具及提醒 Vitest 18 项通过；项目类型检查通过，3,533 份参考文本连续 10 词匹配为 0 |
| `cargo test --locked -p piarc-core --lib tool_io::policy -- --test-threads=1 --nocapture`；`cargo test -p piarc-testkit --test agent_host -- tools::` | 全部 125 项策略用例通过，自动裁决的 1,000 次测量 P95 为 1.43425 ms，预算 2 ms。首轮与 L2 和打包并行时 P95 为 4.350166 ms，124/125；待其他负载结束后复测，未改变预算或断言。Host 侧真实握手与工具组回归 5/5 |
| `npm run audit:deps`；Core/FS/Web/Store/Protocol 全目标 Clippy；`npm run lint` | 依赖审计通过，分发许可证 369 项通过。H10 改动的 Host TS 定向 ESLint 通过。Testkit 的 sessions 全目标 Clippy 仍报告 H09 已登记的 environments.rs 与 input.rs 两个旧超长用例，H10 没有新增诊断。全库 ESLint 仍报告 H08 的两个独立 CJS 夹具未进入 TypeScript project service，见 `lint.log` |

同一份 macOS ARM64 开发包的 Electron dev、packaged 各通过 5 项，共 **10/10**。每种形态均验证原项目检查成功、原项目实际断言失败、拒绝时零下载、损坏摘要失败，以及展开详情时亮暗两主题 axe 均通过且对话内容仍可读。相关桌面 Vitest **37/37**。原始记录为 `supervisor-electron-final.log`。

断点读回的 `observedInstalled` 为真或为假时，两份卡都保留 `unknown`，均无再次批准入口。ego-browser 在本地的 420 × 640 暗色窗口实测详情区高 243 px、纵向滚动、键盘操作和焦点，展开完整发行物信息时操作按钮保持可见。首次 axe 复现展开详情挤走会话内容，修复后同时核验会话内容和无障碍树。L4 的 mock 启动器曾在每个用例重复经 Cargo 寻址而与并行构建争锁，独立测试提交 `43990cda` 让它复用全局准备阶段构建的同一可执行文件，保留 60 秒与原业务断言。

首个真实命令失败和旧 Host 不接收该专门意图的记录为 `project-red.log`、`l2-red.log`。完整归档下载使用仅信任测试 CA 的环回 HTTPS 服务，返回的内容来自官方分发缓存；未将该试验称作从生产源站下载。官方 `SHASUMS256.txt` 与四份外层摘要的独立对照、文件头及内层摘要在 `official-distributions.json`。真实代理与断线报告、完整模型请求的受限结构、各平台的专项日志统一放在 `tmp/evidence/harness/H10/`。额外付费模型调用为 0。

| 平台 | 覆盖 |
|---|---|
| macOS ARM64 | 原生官方 Node 24.22.3，原工程命令、文件权限、沙箱和真实进程验收。另一个同时打开的 checkout 使用 24.22.2 |
| macOS x64 | 官方 tar 与 Mach-O 核验，同机经 Rosetta 2 真实查询版本和可执行路径。Intel 硬件原生产品旅程 `NOT RUN` |
| Windows 11 x64 | 官方 ZIP、生产提取器、PE 机器类型与摘要核验。macOS 上 Windows x64 Rust 交叉 Clippy。原生 PowerShell、执行 `node.exe` 和占用文件 `NOT RUN` |
| Windows 11 ARM64 | 官方 ZIP、生产提取器、PE 机器类型与摘要核验。ARM64 Windows 交叉编译与原生运行 `NOT RUN` |

H11 从 `workspace_capabilities.rs`、`tool_io/preparation/node.rs` 及上述两张独立收据接手，新的适配器需要各自的声明、来源和激活验证。H12 可复用桌面的 `h10-node-offer`、`h10-node-test`、损坏发行物夹具和断进程得到的 `unknown` 两态；对外展示版本、来源、路由类别、动作结果以及原项目退出码。H15 应补做 Windows 11 真机的普通权限、PowerShell 及在用文件检查。

## 本轮收口

四个发行归档和内部可执行文件已核验。macOS ARM64 另有原项目运行和拒绝、摘要损坏的对照。Windows 上的 PE 执行和文件占用随原生验收移交。[收口报告](../../research/harness-closeout.md) · [Windows 设备提示词](../windows-harness-handoff.md)

## Windows 11 x64 原生验收（2026-12-03）

首轮打包版 H10 1/4：Windows 打开目录时不带删除共享，`DirectoryBinding::remove_empty` 删除暂存目录时报 os error 32，每次安装都显示“目录已变化或被占用”，损坏归档的 SHA-256 错误也被这条提示覆盖。`f88e7d4f` 修复后，候选 `7f7997fb` 打包版 4/4。私有 Node 24.22.3 的 PE 机器类型为 x64，与运行中 Electron 一致，位于用户数据目录内，原项目的通过、失败两种结果都实际运行到；第二个 checkout 得到自己的待批准卡，未运行项目测试，下载仍为 1 次；损坏归档在激活前报完整性失败。替换时文件被占用、Rust 会话模块 `git::toolchain`（仅 macOS）与 Windows 11 ARM64 为 `NOT RUN`。[Windows 一节](../../research/harness-closeout.md#windows-11-x64-原生验收) · [机读摘要](../../research/harness-windows-qualification-index.json)
