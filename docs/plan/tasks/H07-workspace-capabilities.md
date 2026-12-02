# H07 按需识别项目和工具链

**依赖**　H01。接手[独立评分夹具](H01-outcome-eval-fixtures.md)，阅读[总计划](../plan.md)和[逐卡执行规范](../protocol.md)。

**推荐配置**　`gpt-6.2-sol`，推理深度 `xhigh`。本卡的难处在于区分 Git 拓扑、工具是否可用、版本是否兼容，以及本次执行实际会使用谁。

## 目标与源码起点

开发者从父仓库的子目录打开项目时，助手能使用所属仓库。开发者要求构建项目时，助手能识别已有工具链或 Wrapper，并能说明阻塞来自哪个事实。问一段代码含义时，新增探测次数应为零。

Core 的开场 Git 快照先检查目录拓扑，检测到非仓库就返回。会话记忆缓存了该字符串，途经的 Git 程序选择与正式命令环境还可能不同。因此单凭开场文字无法判断在空目录中能否运行 Git，更不能据此决定初始化。仓库已有纯元数据解析器、受限的 Git Reader 和命令侧 Git 查找。先复用这些入口，再补差异。[开场快照](../../../crates/piarc-core/src/tool_io/git_status.rs) · [会话记忆](../../../crates/piarc-core/src/tool_io/memory.rs) · [checkout 拓扑](../../../crates/piarc-git/src/checkout.rs) · [受限查询](../../../crates/piarc-git/src/repo.rs) · [命令环境中的 Git](../../../crates/piarc-core/src/tool_io/mod.rs)

普通命令的有效环境经 Core 的登录环境准入和缓存生成，shell 与 Windows Git 程序还各有缓存。测试注入临时环境，禁止读取或记录用户本机 PATH、凭据目录内容和完整环境。对话的动态信息沿既有提醒和工具结果进入模型。[执行环境](../../../crates/piarc-core/src/tool_io/exec.rs) · [变量准入](../../../crates/piarc-exec/src/env.rs) · [shell 探测](../../../crates/piarc-exec/src/shells.rs) · [会话提醒](../../../agent-host/src/harness/reminders.ts)

## 交付内容

1. 先给 H01 的工程夹具补一组独立观测点。分别记录本次任务请求的能力、触发原因、当前 cwd/checkout 身份、声明的版本范围、选中的来源和实测版本、观察时点、结果与限制。将“当前任务必须、建议、可选、无关”与“可用、不兼容、缺失、无法判定”分开。仅相关任务才能触发进一步探测。未开始的探测不能解释成缺失。优先在 Core 现有查询及工具执行通道提供最少字段，需要新增协议字段时配正反契约和旧响应测试。
2. 将 Git 拓扑与可执行性独立判断。覆盖普通仓库、位于上级目录的仓库、linked worktree 的工作树根与 common dir、未有首个提交、脏工作树、非仓库、Git 缺失、元数据不可读。元数据解析把子模块和 separate-git-dir 都归作 `Independent`，裸仓库自身也可能得到 `NotGit`。把其与空目录、坏 `.git` 文件作真实夹具。在读权限允许时用受限 Git 查询核实裸仓库、顶层与独立 gitdir。缺可执行文件或查询不确定时标为未知，并从可初始化目标中排除。仅向当前任务暴露足够的分支、脏状态或阻塞类别。上级仓库的根超出会话文件根时，它是拓扑事实，不能扩大读写范围。缺工具与坏配置应给不同反馈。
3. 做一个真正回到原任务的只读选择。读取项目已经声明的 Node 版本（如 `package.json` 的 `engines.node` 与明确版本文件）、Java 声明和 Maven/Gradle Wrapper 标记，分清“存在入口、版本已确认、可运行”。通过同一退出码语义、进程管理和权限规则选择兼容的现有可执行文件。Wrapper 本身可执行项目代码，发现时只读必要文件。运行 Wrapper、版本管理器 shim 或构建脚本均沿正式命令授权。若多个约束矛盾，呈现具体冲突。验证任务应优先可用的受信任项目入口。没有 Git 的纯只读提问仍然直接回答。
4. 把选出的事实接到真实会话。通过严格 mock 驱动一次“构建这个项目”，让下一步确实使用所选程序或 Wrapper，核对运行时观测到的路径与版本。按 checkout/工作目录和能力范围复用近期事实。cwd、声明文件、所选工具或一次已授权准备的结果发生变化时只重探相关项。两个 worktree、旧会话、重新打开、缓存不可用和路径有空格/中文都要可解释。保持原有系统提示稳定，避免每回合扫描整机或把环境指纹写进用户仓库。

## 验证与通过条件

- 先写红测。构造“空目录+合法 Git”“空目录+Git 缺失”两套受控环境，旧开场文本会把二者都报为非仓库。新增断言应分别看到相同目录拓扑与不同可执行性，且都没有新建 `.git`。再测父仓库子目录与 linked worktree，证明确实选择了各自的 cwd 和受限根。
- 用本地小型 Wrapper 记录调用次数，在项目已受信任、原任务要求构建时执行。在只问代码、项目未受信任、版本探测被拒绝时检查计数。测试应包含程序存在却启动失败、可运行但版本冲突、外部修改项目声明后旧事实过期。记录零误报和零额外探测分别覆盖了多少机会。
- 已有入口可在接手时运行。正式新增集成用例应接入 `piarc-testkit` 严格 mock，按卡中新建的场景名执行，并确认筛选器实际选中用例。

```text
cargo test -p piarc-git --test checkout --test worktree
cargo test -p piarc-core --test exec_commands
cargo test -p piarc-testkit --test scenarios -- exec-env-login-path --exact
cargo test -p piarc-testkit --test scenarios -- harness-workspace-capabilities --exact
```

- macOS 原生核对受控登录环境、可执行权限和符号链接解析。Windows 11 原生核对 PowerShell、Git Bash 缺失或后来可用、PATH 大小写/分隔符、`.cmd` Wrapper 和带空格目录。交叉编译只能记录为类型检查。若只在一端跑通，应把另一端的 fixture、命令和待验原因一起交接。

## 交接

向 [H08](H08-network-routes.md) 交付命令类别、实际运行上下文和可重建的本地测试目录。向 [H09](H09-scoped-preparation.md) 交付 Git 拓扑/程序两维的结构化证据和被拒后的状态。向 [H10](H10-isolated-toolchain.md) 交付 Node 版本判定与重探入口，向 [H11](H11-project-toolchains.md) 交付 Wrapper/JDK 的已观察范围。记录选中和误触发的样本数、两平台结果。本卡只发现与使用已有能力，首次创建仓库或获取工具链由后续任务承担。

## 执行提示词

请在 Harness 专项 worktree 执行 `docs/plan/tasks/H07-workspace-capabilities.md`。先读完整任务卡、`docs/plan/plan.md`、`docs/plan/protocol.md` 以及 H01 的夹具交接。从当前 Git 快照和真实命令环境写出两个空目录的失败对照，再接通 Git 拓扑、可执行性、版本和 Wrapper 的按需判断。驱动一次真实 Core/Agent Host 的选择与执行，保留只读问答和未受信任目录的负例。运行卡上定向命令，报告平台、路径/版本的脱敏证据、选中用例数和未验事项，只更新 H07 交接。
