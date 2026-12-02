# 0127. 原生 Computer Use 的权限归属与驱动边界

- 状态：已接受。维护者确认由 PiArc 为四个目标构建和维护 Driver，按组件批准许可证例外。平台验收状态单独记录。
- 日期：2026-12-01
- 相关：[ADR-0004](0004-harness-control-plane-in-core.md)、[ADR-0018](0018-unsigned-distribution.md)、[ADR-0089](0089-agent-browser-execution-boundary.md)、[ADR-0121](0121-environment-result-disclosure.md)、[设计增补](../architecture/addenda/computer-use.md)、[实测记录](../research/computer-use.md)

Core 持有 Computer 工具的授权、租约、上下文披露与运行代。macOS 只给随包的独立「PiArc 电脑操控」应用授予辅助功能与录屏权限。Core 通过 LaunchServices 按需打开该应用，独立宿主经认证后创建 Cua Driver 0.68.0 的 private worker。Windows 由 Core 在普通用户完整性级别监管适配器和私有 worker。Agent Host 和 Renderer 继续使用现有 AHP 和 Core API。

选择独立宿主的依据是两次互为补充的本机实测。第一轮，SDK worker 同宿主的 AX/录屏状态一致。同路径替换 ad-hoc 应用后，两项授权均失效。重授后，双窗口夹具的 11 项检查通过。第二轮，未获授权的应用通过 LaunchServices 单独启动已获准的宿主；控制应用与其普通子进程继续保持两项均未授权，操控宿主和 worker 可以读取夹具窗口并执行后台点击。这样不需要让 PiArc 主应用、普通 shell 或模型扩展持有桌面权限。用户自行授予其他应用的系统权限仍由用户管理。

macOS 沿用 ADR-0018 的发行签名策略。Core 在自身私有临时目录创建一次连接入口，宿主回连。双方在读写任何操作数据前，以 Unix 域 socket 的内核 peer audit token 检验实际进程签名；同一用户、可执行文件名、bundle ID、PID 或 socket 路径不能代替动态身份核验。Spike 中操控宿主的签名资源绑定控制方精确 cdhash，测试控制方核验已准备的宿主签名。这个构造适用于两份分开签封的测试包。随包实现采用每次建立控制连接时的原生配对。独立宿主先验证内核报告的对端，再请用户在 AppKit 选择器中选择包含该宿主的 PiArc.app，复核签名和路径后才连接 Driver。Core 根据外层签封的嵌套宿主反向核验。连接关闭便丢弃配对，不保存可被复制的信任记录，也无需建立循环签名依赖。系统权限与产品会话授权分别处理。

断开连接或拒绝新的代码身份时撤销本运行代的租约、终止自有 worker。真实 worker 在在途请求时退出或停顿均能返回不确定结果并被回收。恢复只对账，不重投。Windows 主驱动的 PE 清单为普通完整性，候选包排除带 UIAccess 清单的附加程序。受保护桌面与高完整性目标拒绝，GUI 对 Shell、文件及网络的影响仍由 Core 在输入前核对。

普通工具结果会经过 Hooks、扩展、Pi 历史和后续模型请求。截图与 AX 内容按 ADR-0121 类似的接收方约束处理，在 Core 授权前只保留本地、窗口范围和短期材料。在接收方或留存范围不能满足授权时仅提供本地查看和有界状态。恢复会话只恢复操作账本，下一次输入先重新观察。

维护者指定开源 Codex 为高优先级 Harness 参考，并允许按许可证内化合适的原创代码。针对 ADR-0006 的本项补充仅限逐文件核实 Apache-2.0 或其他明确许可的部分。实际引入时登记上游 commit、路径、修改、LICENSE 与适用 NOTICE。优先复用应用身份配置、停止/中断语义和跨分页恢复测试向量。原生执行继续使用 Cua，PiArc 的 Hooks、审批、事件和会话仍是权威来源。

2026-12-02 选择自建 0.68.0。未修改的上游包在 PiArc 的依赖审计中命中安全公告。固定提交、补丁与锁文件，针对每个目标生成可执行文件哈希、依赖审计与版权声明。Windows 使用普通完整性清单。用户安装包只携带当前架构的 worker 和 PiArc 服务。打包工具核验组件摘要，Core 对接私有服务，服务启动时再核对 worker 摘要。维护者同意 Windows 代码与 macOS 同步进入仓库，Windows 11 设备验收由维护者后续进行。[自建配方](../../third-party/cua-driver/README.md) · [实测与限制](../research/computer-use.md)

每个目标单独核对 Driver 工件、依赖图、版权声明与对应源码。维护者已同意按实际分发组件处理例外，全局许可表沿用现状。安装包体积仍按架构第 11 章计入，改变预算或改成按需下载都需要单独决策。

进入正式实现的证据包括窗口级观察、后台输入与独立效果验证、控制权回收、升级和权限撤销、系统权限隔离及目标平台的分发验证。维护者确认 Windows 实现与 macOS 同步进行，Windows 真机记录可以后补，交付时单列待测试。当前进度见研究报告中的矩阵。
