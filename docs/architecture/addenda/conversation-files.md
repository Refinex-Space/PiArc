# 会话文件与按需读取

用户从加号选择、拖入或从系统剪贴板粘贴文件，在输入框确认文件，发送后在消息上方看到附件卡。工作区中的 `@文件` 引用跟随工作区的当前内容；从外部添加的文件保留发送时的副本。

## 调研和适用边界

| 产品或参考实现 | 附件如何进入会话 | 对 PiArc 的启示 |
|---|---|---|
| Codex 开源 TUI，`bda8fc3` | `codex-rs/tui/src/bottom_pane/chat_composer.rs::insert_selected_file_path` 对普通文件插入路径。图片有专门的输入项，`user-input/src/resolved_user_input.rs` 在宿主读取或延后准备图片。开源输入枚举中没有通用 Office 文档项。 | 项目文件引用和用户从工作区外选取的文件是两种生命周期。桌面截图可以说明交互效果，不能证明闭源服务如何索引。 |
| OpenCode 桌面，`fc18f0a` | `packages/desktop/src/renderer/desktop-app.tsx` 复用 app。其 `composer/attachments/attachments.ts` 根据模型媒体能力、大小与目标端决定内联、使用本地路径或上传；`packages/core/src/session/prompt.ts` 处理附件 URI。 | 工具必须在自己的执行环境能打开引用，尤其要避免把客户端本机路径当成远端路径。 |
| Claude Code | 桌面文档列出加号、拖放和项目文件提及，WSL 入口还有明确差异。本地参考代码的 `src/bridge/inboundAttachments.ts` 将远端文件标识解析为会话中的本地副本与路径；`src/utils/attachments.ts` 区分已读、截断和 PDF 引用。 | 保存一份可重读的文件，在初始消息和后续工具调用间分摊上下文。不同客户端和会话类型的支持范围要分别验证。 |
| OpenClaudeDesktop 社区参考，`next-4.16336.0` | `app/src/chat-attachment-model.mjs` 分开处理待转换文档、转换文本、截断信息与消息预览。 | 附件卡显示原文件身份，提取结果仅供模型和预览使用。该仓库不能证明官方后端行为。 |
| ChatGPT Enterprise 与 Claude 聊天 | OpenAI 公布了文本摘入上下文加私有检索、表格交给代码分析、PDF 视觉检索等不同路径。Claude 公布了聊天上传与项目文件两种入口，XLSX 依赖代码执行，PDF 与普通文本有不同处理。 | 直接文件输入、模型调用工具读取、托管检索各有用途。PiArc 复用本地按行读取和搜索，保留工作表和幻灯片的定位信息。 |
| 本地 ZCode，`a4b44451` | `packages/office-runtime/src/CONTRACT.md` 的文档读取与搜索共享按段落、工作表单元格、幻灯片或 PDF 页定位的结果，查看器和模型可共同引用。 | 验收应检查具体位置和值，而不仅是接收了多少个后缀。 |

官方资料：[Claude Code 桌面](https://code.claude.com/docs/en/desktop#add-files-and-context-to-prompts)、[Claude 文件上传](https://support.claude.com/en/articles/8241126-upload-files-to-claude)、[ChatGPT Enterprise 文件处理](https://help.openai.com/en/articles/10029836-optimizing-file-uploads-in-chatgpt-enterprise)、[OpenAI File Search](https://developers.openai.com/api/docs/guides/tools-file-search)。

## 落地决策

Core 保管原件与会话内只读文本副本。Word（DOC、DOCX）、PowerPoint（PPT、PPTX）和 Excel（XLS、XLSX）通过短生命周期本地解析器提取。把不可信的压缩包与二进制解析放在单独的进程中，限制并发、输入输出、解析资源和用时。应用承担可执行文件的打包与 macOS 分层签名。纯文本、代码、配置和分隔文本直接保存，图片按模型视觉能力发送，PDF 最多提取前 20 页供首轮使用，单条输入的 PDF 共享 32,768 个 UTF-16 码元的正文预算。遇到截断明确给出续读页，Read 仍可按页读取。上传一个外部文件只提供该文件，不扩大会话对其原目录的读取权限。

初始请求为文档提供短摘录、名称和只读副本的位置，后续可以用 Read 的 offset/limit 按行继续。将文档当作用户提供的材料，不执行文档脚本、宏、链接或公式。凭据、诊断日志、转换边界和归档生命周期遵循 Core 的现有规则。解析失败、超限或空提取应给出可见结果；文档中的扫描图、嵌入媒体和图表须区别于已经成功提取的文字。

## 文档操作技能

四个第一方 skill 通过现有资源目录、`Skill` 工具和斜杠命令提供。其标识为 `piarc-word`、`piarc-slides`、`piarc-sheets`、`piarc-pdf`。桌面安装带上它们；用户可在“技能与插件”列表右侧停用或重新启用技能。用户设置 `disabledSkills` 按名称记录暂停，恢复后重新应用原有 `skillOverrides`、frontmatter、权限和托管限制；旧版本保存的 Office 停用开关仍可从列表恢复。技能不增加允许规则，创建与编辑仍使用原有 Shell 审批。用户加文件与准许自动执行脚本是两件事。文档程序的摄入模式只收格式与 stdin，显式的 author 模式才处理写输出的配方。

调研时把两个仓库克隆到本地只读的 `reference/`。Anthropic skills 的 `e4bb5d9` 提供 DOCX、PDF、PPTX、XLSX 指引及配套脚本，强调保留文档结构、表格公式核验、幻灯片与文档的视觉检查。四个目录各自的 LICENSE.txt 在此提交均为 Apache License 2.0。OpenAI skills 的 `49f948f` 公开目录包含 PDF skill（Apache License 2.0）。本机 Codex Documents 插件的文档工作流另包含版式渲染、逐页检查和定点修改；该插件和公开 skills 仓库分别记录。PiArc 的技能正文、配方与集成代码在本项目独立编写，没有分发上述参考仓库的技能、脚本、字体或预览资产。[OpenAI skills](https://github.com/openai/skills/tree/49f948f) · [Anthropic skills](https://github.com/anthropics/skills/tree/e4bb5d9)

用于解析的实际第三方依赖为 Cargo 锁定的 `office_oxide 0.1.17`（MIT 或 Apache-2.0）及既有 `lopdf`。前者按传统二进制与 OOXML 六种格式读取，后者保留 PDF 原页。程序不调用本机安装的 Office。公式显示已存值与可用的公式文本；宏执行、公式重新计算、扫描 OCR、视觉核验属于不同操作，不能从“解析成功”推断它们也已完成。[Office Oxide 文档](https://docs.rs/office_oxide/0.1.17/office_oxide/)

本地 author 入口可生成原生 DOCX、XLSX 和 PPTX，从结构化 Markdown 生成现代 Office 文件，在既有 DOCX/PPTX 中定点替换文字，在 XLSX 更新单元格，或从 PDF 提取原页。旧版 DOC/XLS/PPT 可转为对应的 OOXML 再编辑。此类转换以及文字提取不等价于完整往返保留布局、宏或嵌入对象。技能按实际任务要求检查这些差异。

## 已核验的样本

在 macOS arm64 上对 Apache POI 测试资料中的 `simple.doc`、`Simple.xls`、`basic_test_ppt_file.ppt`，以及本地 ZCode 参考仓库的 `report.docx`、`budget.xlsx`、`launch.pptx` 实际执行了解析、按行读取与文本查找。六份分别核对了已知正文、单元格值或幻灯片号。三个旧格式另外转换并重新读回现代格式，再次核对相同证据。样本只用于本机验证，没有随产品分发。

会话测试将标记放在文本附件第 301 行，检查初始模型请求没有标记，关闭并重新启动 Core 后由真实 Agent Host 发起 Read 指定行，在第二次模型请求的工具结果找到标记。桌面端测试通过文件选择器附加四个文件，检查输入框内的单行文件名、长名称省略、移除操作、服务商请求和会话重开后的附件卡，并在设置页往返测试内置技能的停用与启用。
