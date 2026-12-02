# PiArc 自建 Cua Driver

上游提交、源码补丁及 Cargo.lock 的 SHA-256 固定在 [source.json](source.json)。开发者使用 Python 3.11+、Git 和仓库锁定的 Rust 工具链。应用只分发目标架构的已编译程序。构建脚本优先读取已有的上游 Git 对象；干净 checkout 没有 reference/ 时按提交获取。编译前校验补丁、锁和构建依赖源归档。

在仓库根目录运行：

```sh
node scripts/dev/install-tools.mjs
python3 scripts/dev/build-computer-driver.py --target darwin-arm64
```

可选目标为 `darwin-arm64`、`darwin-x64`、`win32-x64`、`win32-arm64`。在对应操作系统安装目标 Rust 标准库。Windows 原生构建还需要相应架构的 Visual Studio C++ 工具、Spectre 缓解库和 Windows SDK。Rego 引擎 regorus 以 `error` 特性依赖 `msvc_spectre_libs`，缺少 `VC\Tools\MSVC\<版本>\lib\spectre\<架构>` 时构建失败；x64 组件为 `Microsoft.VisualStudio.Component.VC.Runtimes.x86.x64.Spectre`，ARM64 另装 `Microsoft.VisualStudio.Component.VC.Runtimes.ARM64.Spectre`。Git for Windows 默认的 `core.autocrlf=true` 不影响构建，脚本对导出与打补丁固定 LF。每个输出目录包含可执行文件、构建收据、RustSec 报告、逐组件来源及许可证正文。用 `--prepare <空目录>` 可得到相同补丁与锁下的源码树，用于独立核验。

## 安全与行为变化

- 更新兼容依赖并保留 Cargo 的锁定构建。RustSec 面向完整上游锁文件检查 vulnerability，另核对四个目标主驱动的正常和构建依赖。cargo-deny 使用 PiArc 原有的四目标策略，检查 advisories、licenses、bans 和 sources。MPL-2.0、CDLA-Permissive-2.0、BSL-1.0 逐组件、逐版本登记。
- YAML 设置和授权清单由 YAML 组织维护的 yaml_serde 解析。Rego 规则引擎、独立 YAML 策略以及默认拒绝保留。此构建的 Rego 不提供可选 `time.*` 和 `yaml.*` 内建函数。加载阶段使用引擎自己的词法分析器识别这些引用，并拒绝整份不受支持的策略，包括条件分支；字符串、注释以及 `input.arguments.time` 等数据字段可正常使用。
- postcard 保留序列化与分配能力，去除未使用的 heapless 容器依赖。光标标签使用 skrifa 读取系统字体、由 tiny-skia 绘制，安装包不嵌入 Inter.ttf。配置备份时间仍采用 UTC。
- 上游 SDK 测试所需的模板编译器使用原始校验通过的 askama_derive 归档，其 TOML 配置读取改用维护中的 toml 库。上游文件来自 MIT/Apache-2.0 或各自声明的许可；修改内容见 [driver.patch](driver.patch)。
- 只构建 `cua-driver` 主程序。Windows 的 UIAccess 辅助程序和可选视觉识别扩展不进入该目录。二进制摘要以每次构建的 `build.json` 为准，不沿用上游二进制签名或摘要。

各平台实测范围与原始报告见[研究记录](../../docs/research/computer-use.md)。

Windows 的分发构建另施加 [windows-worker.patch](windows-worker.patch)，补丁与标准管道对端检查源码分别在 source.json 中锁定 SHA-256。worker 只接收随包服务通过继承管道发起的私有 worker 模式，服务分别核对 stdin、stdout 的内核进程身份和当前安装下的 PiArc 可执行文件。Windows 普通用户程序自身可调用的操作系统 API 仍受 ADR-0057 的平台边界约束。原生图形行为及管道的实际兼容性待 Windows 11 验收。
