# 终端命令引用、焦点与渲染验收

核对基线为本地提交 `97c1803c`。实机为 Apple Silicon、macOS 26.5.2、Electron 45.3.2。Electron 用临时工作区、测试数据目录和本地 mock 服务商。参考图二用于确认可观察的悬停范围、按钮归属与操作路径。

## T1　命令与输出一起附加

`piarc-term` 已经维护 OSC 133 命令记录和跟随滚动、重排的 libghostty 网格引用。原来的帧只携带屏幕行、颜色、光标与选区。新的第 3 版增加可见命令编号及首末行。显示层按当前网格命中，点击或使用快捷键后，Core 生成当时的有界快照，Composer 将其放进对应会话原有的 snippet 节点。附加动作、终端共享和最终发送分别由用户决定。数据模型、降级、预算与作用域见[设计增补](../architecture/addenda/semantic-terminal.md)和 [ADR-0135](../adr/0135-terminal-context-shortcut.md)。

专项里发现三个会让引用内容失真的条件。没有 D 标记的历史命令原先读到屏幕末尾，会带上下一条命令。现在按下一个 A 的位置封闭范围。清屏后原格子能被重新写入。现在核对输入语义，并在取已完成的快照时核对内容摘要。Bash 历史过滤了当前命令时，history 1 可能给出上一条。启用过滤时由已标记的可见输入取命令名。

Bash 保留已有 DEBUG 处理及提示符命令，Zsh 沿用 precmd/preexec，PowerShell 在控制台宿主取得已接受的输入后才报告执行。普通 SSH、嵌套 Shell 和 tmux 对标记的保留情况取决于远端和程序。未在用户的 Starship、Oh My Zsh、Powerlevel10k、自定义 PSReadLine 配置上做实机认证。

官方资料中，VS Code 的命令检测、装饰与命令导引分属不同能力。查阅了本地 VS Code 参考提交 `727002e` 的对应模块。Ghostty 和 Windows Terminal 的公开行为也依赖 Shell 标记。Cursor 截图仅作为产品行为证据。[VS Code Shell Integration](https://code.visualstudio.com/docs/terminal/shell-integration) · [Ghostty Shell Integration](https://ghostty.org/docs/features/shell-integration) · [Windows Terminal Shell Integration](https://learn.microsoft.com/en-us/windows/terminal/tutorials/shell-integration) · [FinalTerm 序列](https://iterm2.com/documentation-escape-codes.html) · [PSConsoleHostReadLine](https://learn.microsoft.com/en-us/powershell/module/psreadline/psconsolehostreadline)

## T2　面板的键盘焦点

在实际 Electron 窗口中，用快捷键打开终端后输入 textarea 获得焦点，CSS 的 `.terminal-surface:has(textarea:focus-visible)` 让整个面板出现实线轮廓。旧测试也明确断言这一圈为 1 px。独立窗口的另一条路径在每次 keydown 立即撤销指针模态，使鼠标点入后的普通输入也会改变焦点外观。Windows 截图没有本机的 computed style，因此只能将这两条跨平台路径与截图对照。

停靠与独立窗口现在共用聚焦来源管理。键盘导航到终端时由选中的终端标签代画焦点，指针输入保留光标反馈。强制颜色下使用系统 Highlight。全局焦点规则继续覆盖其他控件。工作台的焦点和 axe 旅程另外发现了添加菜单中技能名称、说明和来源在可见文本中连成一个词，与朗读名称不一致。空浏览器标签容器也带有无效的可访问名称。两处均按实际控件语义修正。

## T3　方向键与颜色

用户报告来自 Windows。本次在默认 macOS 测试终端的浅色场景未采到方向键引起的全屏闪黑。**Windows 现象的根因仍未确认。**

另行复现了主题同步问题。应用根节点已切换到深色时，其终端表面为 RGB(25,25,25)，画布采样仍为 RGB(255,255,255)。父组件在 effect 中向文档写入主题，终端子组件原先能在写入前读到旧令牌且不再更新。终端现在订阅所属文档实际生效的外观变化。亮暗转换均有像素断言。

用临时 HOME 的真实 PTY 记录序列类别。Bash 默认在空行边界收到左右键时发一个 BEL。行内移动时不发。显式设置 Readline 的 visible bell 后，边界按键发 DEC 私有模式 5 的设置和复位。这个受控对照不能用于推断用户的 Windows 配置。Rust 和 Electron 用例分别验证 BEL、OSC 终止符及程序主动反色。采样通过 requestAnimationFrame 读取空白区域三个位置，仅能检查渲染进程可读的画布，未采集 Windows DWM 或显示器输出。

## 实现与回归入口

| 范围 | 主要位置与可复验行为 |
|---|---|
| Core 命令边界 | `crates/piarc-term/src/commands.rs`、`vt/`、`session/`。测试缺 D、重排、原地擦除、长输出淘汰、备用屏、鼠标跟踪、信号退出码和过量标记 |
| 帧契约 | `crates/piarc-protocol/src/term_frame.rs` 和 `renderer/terminal/frame/`。Rust 与 TS 共用二进制样本，包含视口命令范围，并检查无效版本、行和样式 |
| 桌面附件 | `terminal-ipc.ts`、`TerminalSurface.tsx`、`controller.ts`、`TerminalPanel.tsx`、`Composer.tsx`。真实 Shell 中验证同一终端两条命令、查找历史、改宽、选区优先、正文预览、移除、原草稿保留、消息数量不变、独立窗口投递 |
| 焦点与颜色 | `renderer/app/focus-origin.ts`、`app.css`、`PopoutSurface.tsx`、`TerminalSurface.tsx`。真实键盘和鼠标输入检查当前焦点、标签与面板轮廓，逐帧读取 Canvas 背景 |
| 跨平台 | Apple Silicon 上运行真实 Bash 和 Zsh。用 macOS PowerShell 7.7.0 和临时的已接受输入函数验证脚本调用及标记。Intel macOS 对终端与协议做交叉编译。Windows x64 对终端、协议、Core、NAPI 与测试做交叉 Clippy。Windows ConPTY、系统 PowerShell 5.1、Git Bash/UCRT64、DPI、多屏和窗口合成未做实机验收 |

## 测量和证据

- 打包版 `npm run bench:s7 -- --form packaged --echo-samples 1000`。100 MB 输出实测 136 MB/s，主进程事件循环 p99 为 2.13 ms，渲染线程超过 50 ms 的任务为 0。1,000 次配对回显的额外延迟 p95 为 0.68 ms。该轮测试没有建立跨平台或长期内存基线。[原始性能报告](../../tmp/evidence/semantic-terminal-perf/s7-1000.json)
- 12,000 行输出后以 Playwright 连续移动指针 100 次，打包版一次测得 1.66 s、期间 7 次取帧。这个时间包含驱动和浏览器输入调度。鼠标移动只查本地命令块，终端仍会为尚未停拉的真实输出取帧。
- macOS 打包版每个主题输入 100 次方向键，含行内移动、空行边界及重复 keydown。一次实测浅色 103 个采样帧，深色 103 个，三个代表性背景点同时发生异常变化的帧各 0 个。另用实际 PTY 程序请求反色及恢复作正对照。
- `ego-browser` 通过一次性回环画面与指针转发操作了隔离的 Electron 测试窗口。真实窗口收到指针并把带目标命令输出的片段加入草稿。测试结束后关闭转发。[Ego 悬停画面](../../tmp/evidence/terminal-ego/l4/ego-hover.png) · [Electron 收到的片段](../../tmp/evidence/terminal-ego/l4/local-semantic-visual.e2e.ts-local-visual-review-dev/ego-terminal-attachment.png)
- [原终端键盘焦点](../../tmp/evidence/terminal-before/l4/terminal-interaction.e2e.t-3fbc0--entry-marks-the-active-tab-dev/keyboard-entry.png) · [改动后的键盘焦点](../../tmp/evidence/terminal-final/l4/terminal-interaction.e2e.t-3fbc0--entry-marks-the-active-tab-dev/keyboard-entry.png) · [打包版命令块](../../tmp/evidence/terminal-delivery/l4/terminal-interaction.e2e.t-5ce08--the-private-terminal-owner-packaged/command-hover.png) · [打包版草稿](../../tmp/evidence/terminal-delivery/l4/terminal-interaction.e2e.t-5ce08--the-private-terminal-owner-packaged/command-attached.png)

无标记的 Shell、未报告鼠标模式而且始终写主屏的交互程序，均无法仅由终端协议可靠识别其进程身份。实际显示出来的密码、token 等明确文本仍须由用户在发送前检查。这项能力不修改机器的全局 Shell 启动文件。

## 最终检查

| 检查 | 命令或入口 | 结果 |
|---|---|---|
| macOS 开发打包 | `npm run package:desktop -- --flavor development` | arm64 应用构建通过，实际加载 Core、Agent Host 和生产模式的渲染资源 |
| 静态检查 | `npm run lint`、`npm run typecheck`、`cargo fmt --all --check`、`git diff --check` | 通过 |
| 协议与界面门禁 | `node scripts/ci/check-protocol-drift.mjs`、`check-i18n.mjs`、`check-design-tokens.mjs`、`check-crate-deps.mjs`（后面三个同在 scripts/ci） | 通过。令牌检查共 2,212 个对比度组合 |
| TS/JS 全量测试 | `npm test` | 404 个文件通过，3,718 个测试通过，1 个跳过 |
| Rust | `cargo test -p piarc-term -p piarc-protocol`、`cargo test -p piarc-core --lib terminal::`、`cargo test -p piarc-core --test terminal` | 通过。包含真实 PTY、Shell 钩子、私有终端、错误会话拒绝、快照及帧契约 |
| Rust lint | `cargo clippy -p piarc-term -p piarc-napi -p piarc-core -p piarc-protocol --all-targets -- -D warnings` | macOS 本机和 Windows x64 交叉检查通过 |
| Electron | `npx playwright test -c apps/desktop/playwright.config.ts … --project packaged` | 两轮共 55 个不同用例通过。首轮 50 项通过 49 项，一项沿用技能按钮旧的精确朗读名称。按完整可见名称修正定位和断言后，复跑该项和另五项，六项全部通过 |

打包版检查覆盖命令块、选区、运行中快照、滚动与调整宽度、草稿与原生弹窗、Vim/top/less、输入法、预测、工作台分屏、文件与 Markdown 源码编辑。焦点检查另外覆盖搜索、设置、菜单、弹层、对话框、分隔条、强制颜色和窗口回停。axe 的指定旅程检查了亮暗主题的命令片段预览、Composer 菜单、浏览器与 Changes 等状态。[本地 axe 证据](../../tmp/evidence/terminal-signoff-axe/axe)

这轮未启动全仓库 Nightly、L3 或八小时性能长测。用户截图里的 Windows 单帧闪黑，以及 Windows 原生窗口和缩放行为，保留真实设备待验状态。

### 终端引用的视觉复核

浮动按钮按内容定高，快捷键放在内层键帽中；密排时显示带加号的对话气泡。Composer 中的终端引用可在左侧直接移除，命令文字打开锚定在标签旁的非模态快照，支持复制、Esc 收起和撤销移除。修订后复跑了打包版的草稿、独立窗口、命令附加、片段预览和亮暗 axe 检查。通过本地回环画面与指针转发，用 Ego 操作了实际 Electron 测试窗口。[悬停按钮](../../tmp/evidence/terminal-snippet-polish/terminal-action.png) · [窄态图标](../../tmp/evidence/terminal-snippet-polish/terminal-compact.png) · [预览及引用](../../tmp/evidence/terminal-snippet-polish/preview-and-chip.png)
