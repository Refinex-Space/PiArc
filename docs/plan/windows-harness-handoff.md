# Windows 11 Harness 实机验收提示词

将下面整段提示词交给 Windows 设备上的 Codex 或 ChatGPT 编程会话。在项目根目录运行。Windows x64 与 ARM64 分别记录，维护者可先使用手头那台机器。

```text
请负责 PiArc Harness 的 Windows 11 原生验收，完成实测、必要修复和证据回填。先读根 AGENTS.md、docs/plan/plan.md、docs/research/harness-closeout.md、docs/plan/tasks/H15-qualification.md。只使用合成项目、隔离测试目录和测试账号。

1. 核实代码来源。如果维护者已推送本次合并，取包含收口提交的 main。若收到 piarc-harness-main.bundle，在已有 PiArc 克隆中运行 git bundle verify "<bundle 路径>"、git bundle list-heads "<bundle 路径>"。若列出 refs/heads/main，可执行 git fetch "<bundle 路径>" refs/heads/main，随后从 FETCH_HEAD 创建独立验收 worktree，例如 git worktree add -b test/harness-windows ../PiArc-harness-windows FETCH_HEAD。该增量包以 v1.2.2 为前提；缺少该提交时先从项目远端取得 v1.2.2，再验证 bundle。保留本机现有分支和工作区。记录待验提交 git rev-parse HEAD。

2. 确认 Windows 11 实际版本、机器和原生 Node/Rust 架构。按仓库约定准备 Node、Rust、Visual Studio Build Tools、Windows SDK、Git for Windows、Python。npm ci --ignore-scripts 后运行 node node_modules/electron/install.js。需要项目锁定的包时按 AGENTS.md 安装到项目目录。Windows ARM64 使用原生 ARM64 Node 和 Rust；若同时测了仿真程序，给该程序单独注记。

3. 在该验收 worktree 运行 node scripts/harness-eval/qualification/windows.mjs。保留它输出的 tmp/evidence/harness/windows-<架构>-*/summary.json 和阶段日志。入口会打开发包，运行真实 PowerShell/Node/npm 路由、Core 恢复和验证收据、Git Bash 与 PowerShell、两种适配器修好原项目、Git 批准/拒绝、私有 Node、手动 Git 重检、wheel、后台和浏览器验证。每组要有实际执行的测试；核对打包 Electron 的架构与两个原工程测试从 1 到 0 的收据。遇到红项保留第一次失败，先复现再修复，重跑原用例。记录跳过数、依赖缺失、系统限制；未运行的项目单列。

4. 核对 H06/H08/H10/H11 的平台独有行为。用有空格和中文的临时目录，记录前台/后台进程取消后整棵子进程树和工作区状态。对普通完整性的 PowerShell/Node/npm 使用本地可计数代理，核对 CONNECT、源站命中、拒绝和证书失败。检查私有 Node 的 PE 架构、checkout 范围和原项目通过/失败两个结果。对 wheel 用真实 venv 导入，对 Maven Wrapper 用本机明确选择的兼容 JDK 执行原项目，核对操作后普通会话的 JDK。部分 Rust 夹具由 cfg(target_os="macos") 限定；Windows 需通过自己的原生等价流程取得这些证据。若有可回收的干净 VM，验证缺 Git、用户在官方界面安装、重检以及原任务继续。涉及 UAC、机器级安装、系统 PAC 或管理员操作时交给维护者，由其决定并操作。已有 Git 的日常环境只跑非破坏性的路径。

5. 若设备已在这个候选的独立测试配置里登录合适的模型，在“设置 → 模型与服务商”先测试连接，再执行一份临时工程并独立验证文件、命令结果和审批记录。记录产品提交、实际模型和授权类型；同一组工程要在相同候选上逐个服务商实测才可签署云模型横向结论。使用现有订阅，按量 API 的新费用须单独获准。

6. 按实际覆盖回填 docs/research/harness-closeout.md、H15 和对应任务卡。分别列 Windows 版本、CPU、Node 与 Electron 架构、提交、真实命令、通过/失败/跳过、实际项目结果和日志位置。用机器可读摘要替代含个人路径或凭据的原始日志。确认修复后按 Conventional Commits 本地提交，推送和发布交给维护者。只把本机架构的记录更新为原生已验。
```

自动入口的 `automated-checks-passed` 只表示程序执行的检查通过。系统安装、UAC 与额外的真实工程收据按提示词第 4 项记录。[Windows 自动验收入口](../../scripts/harness-eval/qualification/windows.mjs) · [Windows 命令隔离边界](../adr/0057-windows-command-isolation.md)

机器识别使用 Windows CIM 的客户端类型、系统构建号和处理器架构，并与运行测试的 Node 比对。枚举值及构建号规则可查 [Win32_OperatingSystem](https://learn.microsoft.com/en-us/windows/win32/cimwin32prov/win32-operatingsystem)、[Win32_Processor](https://learn.microsoft.com/en-us/windows/win32/cimwin32prov/win32-processor) 和 [Windows 11 发布记录](https://learn.microsoft.com/en-us/windows/release-health/windows11-release-information)。
