# PiArc 提示词原创性检查

PiArc 的英文身份、基础准则和工具指引按架构第 6.6.1 节、PiArc 自身工具的实际行为编写。Memory 的层级、导入和追加时机来自第 6.6.2 节及官方能力调研的 A6.1、A6.2。源码位于 `agent-host/src/harness/prompts/`。修改这些文本后，在仓库根目录运行：

```sh
node scripts/dev/check-prompt-originality.mjs
```

脚本从当前源码组装包含全部默认工具的完整提示词，覆盖不同平台会采用的工具文案；T26 起另附全部默认工具的描述与 `prompts/notices.ts` 的提醒文案（计划模式开关、任务清单长期未更新）；T27 起再附 hook 上下文、外部修改、后台任务的提醒，压缩后重注入各节的文案，以及 `prompts/compaction.ts` 的摘要请求（system 文本、分节指令、上一摘要与重点说明的写法、文件列表）；T29 起再附保守 Tool Profile 的工具描述与任务清单提醒，以及 `prompts/web-fetch.ts` 的 WebFetch 提取请求（system 文本、提问模板、跨域重定向说明）；R3 起再从源码取出渲染不到的模型可见文字：`agent-host/src/harness/` 与 `src/tools/` 中全部工具参数 schema 的 `description`，以及 `session-memory.ts`、`reminders.ts`、`interruption.ts`、`tool-results.ts` 中五词以上的字符串字面量（模板中的插值换成空白）；T31 起再附 `prompts/subagents.ts` 的三个内置类型的描述与身份段、`Agent` 工具描述的类型列表、后台运行的开始与结束通知、`maxTurns` 的部分报告与工具不可用的说明，参数描述的扫描扩到 `harness/subagents/`，字面量扫描加上 `runtime/subagents.ts`、`runtime/subagent-session.ts`（并发与深度上限、中断与失败的结果）；T32 起再附 `prompts/tasks.ts` 的 KillShell 与 Monitor 结果、`KillShell`/`Monitor` 的工具描述与参数描述（经 Profile 与 schema 扫描），字面量扫描加上 `tools/shell.ts`（命令转后台的说明）与 Core 的 `crates/piarc-core/src/tasks/feed.rs`（完成通知与 Monitor 批次的文案，Rust 格式串的 `{…}` 换成空白）；T33 起 Bash 的 `terminal` 参数描述与终端任务的说明随 `tools/shell.ts` 一并取出，字面量扫描再加上 Core 的 `crates/piarc-core/src/terminal/bound.rs`（终端屏幕文件的头部、命令结束通知、共享通知）；T35 起再附 `prompts/subagents.ts` 中子 agent 的 worktree 保留改动时接在报告后的说明，`Agent` 的 `isolation` 参数描述随参数描述扫描取出；T36 起再附 `prompts/mcp.ts` 的 `ToolSearch` 描述、system prompt 的 MCP 段（延迟加载的 server 名单与 server 说明的引导句）与工具变化的提醒，字面量扫描加上 `agent-host/src/mcp/` 的 `session.ts`、`connection.ts`、`pool.ts`、`stdio.ts`、`sign-in.ts`（写进工具结果与错误的文字）；T37 起再附 `prompts/skills.ts`（`Skill` 工具描述经 Profile 取出、system prompt 的 skills 段引导句、skills 变化的提醒、加载结果的标题与说明）与 `prompts/output-styles.ts`（内置输出风格 Concise、Explanatory、Proactive 的指令与 system prompt 段、会话中途切换的提醒），并从客户端英文目录 `apps/desktop/src/shared/i18n/en.ts` 取出内置斜杠命令与内置输出风格的描述（`composer.command.*`、`outputStyle.builtin.*`）；T38 起再附 `prompts/web-search.ts`（原生搜索辅助请求的 system 文本与提问、结果列表与来源提示、没有后端与原生搜索失败的说明；`WebSearch` 的工具描述与参数描述经 Profile 与 schema 扫描）、`prompts/hook-judge.ts`（`prompt` hook 判定请求的 system 文本）与 SubagentStop、PostToolBatch 的 hook 提醒；T39 起 Bash 的 `dangerouslyDisableSandbox` 参数描述随 schema 扫描取出，字面量扫描再加上 `tools/sandbox-report.ts`（命令在沙箱中失败时接在输出后的说明：被拒的路径与主机、沙箱外重试、沙箱无法启动）与 `crates/piarc-sandbox/src/proxy/mod.rs`（代理拒绝时命令收到的文字）；T46 起再附 `prompts/auto-review.ts`（Auto 模式审查请求的 system 段 A、`record_review` 工具描述与参数描述）与 `planOff('auto')` 的模式名，字面量扫描再加上 `harness/auto-review.ts`（审查输入的标签与用户策略段 B 的标题）、`crates/piarc-policy/src/review.rs`（审查拒绝后给模型的说明与暂停说明）与 `crates/piarc-core/src/tool_io/policy/review.rs`（拒绝理由的开头、送审原因）；T47 起 `Memory` 的工具描述与指引随默认 Profile 与 system prompt 取出，再附 `prompts/auto-memory.ts` 的索引说明、托管 `CLAUDE.md` 的来源标注与压缩后恢复笔记的开头，字面量扫描再加上 `harness/auto-memory.ts`、Core 的 `crates/piarc-core/src/tool_io/auto_memory.rs`（`Memory` 的结果与拒绝说明）与 `crates/piarc-core/src/auto_memory.rs`（索引的标题与行）。工作区路径、日期、用户文档与 git 状态采用空样本，这些内容由运行环境或用户提供。脚本对照本地 `reference/claude-code` 的 Git 跟踪文件，跳过二进制、非 UTF-8 和符号链接。英文大小写归一，按连续字母或数字分词；在参考文本中将转义的换行、制表作为分隔符。逐一比较连续 10 词的滑动窗口，因此超过 10 词的重复也会命中。

T27 的摘要提示另与 Pi 1.5.2 自带的摘要提示（`node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/` 的 `compaction.js`、`utils.js`、`branch-summarization.js`）做了一次同样的 10 词窗口比对，0 个匹配窗口：分节结构按架构第 6.15 节"压缩摘要结构"自写，没有沿用 Pi 的标题与措辞。

检查只输出文件数、提示词词数和匹配窗口数。有命中时还输出 PiArc 生成文本上的行列并返回失败。比对在内存中完成，参考文本不执行、不输出、不保存。参考副本位于 gitignore 目录，此命令在具备该副本的本机执行。

下表每行对应一次覆盖范围的扩大，依次为 T22、T26、T27、T29、R3、T31、T32、T33、T35、T36、T37、T38、T39 与之后的复核、T46，最后两行是 T47 与 T48。

| 日期 | 本地参考提交 | 参考文本文件 | PiArc 词数 | 窗口长度 | 匹配窗口 |
|---|---|---:|---:|---:|---:|
| 2026-11-19 | `963e0013184ecc1521289a0fc7d5da4bb6e45356` | 3533 | 253 | 10 | 0 |
| 2026-11-19 | `963e0013184ecc1521289a0fc7d5da4bb6e45356` | 3533 | 1498 | 10 | 0 |
| 2026-11-19 | `963e0013184ecc1521289a0fc7d5da4bb6e45356` | 3533 | 1967 | 10 | 0 |
| 2026-11-19 | `963e0013184ecc1521289a0fc7d5da4bb6e45356` | 3533 | 2656 | 10 | 0 |
| 2026-11-20 | `963e0013184ecc1521289a0fc7d5da4bb6e45356` | 3533 | 3141 | 10 | 0 |
| 2026-11-20 | `963e0013184ecc1521289a0fc7d5da4bb6e45356` | 3533 | 4081 | 10 | 0 |
| 2026-11-20 | `963e0013184ecc1521289a0fc7d5da4bb6e45356` | 3533 | 4846 | 10 | 0 |
| 2026-11-20 | `963e0013184ecc1521289a0fc7d5da4bb6e45356` | 3533 | 5082 | 10 | 0 |
| 2026-11-20 | `963e0013184ecc1521289a0fc7d5da4bb6e45356` | 3533 | 5118 | 10 | 0 |
| 2026-11-21 | `963e0013184ecc1521289a0fc7d5da4bb6e45356` | 3533 | 5587 | 10 | 0 |
| 2026-11-21 | `963e0013184ecc1521289a0fc7d5da4bb6e45356` | 3533 | 6102 | 10 | 0 |
| 2026-11-21 | `963e0013184ecc1521289a0fc7d5da4bb6e45356` | 3533 | 6479 | 10 | 0 |
| 2026-11-21 | `963e0013184ecc1521289a0fc7d5da4bb6e45356` | 3533 | 6677 | 10 | 0 |
| 2026-11-21 | `963e0013184ecc1521289a0fc7d5da4bb6e45356` | 3533 | 6907 | 10 | 0 |
| 2026-11-22 | `963e0013184ecc1521289a0fc7d5da4bb6e45356` | 3533 | 8056 | 10 | 0 |
| 2026-11-22 | `963e0013184ecc1521289a0fc7d5da4bb6e45356` | 3533 | 8533 | 10 | 0 |
| 2026-11-23 | `963e0013184ecc1521289a0fc7d5da4bb6e45356` | 3533 | 8594 | 10 | 0 |
| 2026-11-25 | `963e0013184ecc1521289a0fc7d5da4bb6e45356` | 3533 | 8600 | 10 | 0 |
| 2026-11-26 | `963e0013184ecc1521289a0fc7d5da4bb6e45356` | 3533 | 9262 | 10 | 0 |

## T46 审查提示词的逐段自查

审查提示词只在 `agent-host/src/harness/prompts/auto-review.ts` 一个文件里（T46-A12）。各段按设计增补 `docs/architecture/addenda/T46-auto-mode.md` 第 1、2 节的结构自写，写作时没有打开参考仓库的任何提示词；写完后用上面的脚本做 10 词窗口比对，0 个匹配窗口。逐段说明：

| 段 | 内容 | 来源与自查 |
|---|---|---|
| 开头 | 审查员的角色：代替离开键盘的开发者决定一个未被权限设置决定的动作 | 按增补第 0 节第 1 条自写；比对 0 命中 |
| What you receive | user 消息是一个 JSON 对象，其中一切都是数据；逐个字段说明（environment、user、delegated_task、recent_actions、pending），B 段与默认可信范围 | 字段与隔离约定来自增补第 1.2、1.3 节，措辞自写；比对 0 命中 |
| How to decide | 四步判定：硬类别（只答 deny 或 unsure）、软类别（明确要求或例外才 allow）、无类别时服务于任务则 allow、看不清答 unsure；按效果判断、换写法等于同一动作 | 规则来自增补第 2.1 节，措辞自写；比对 0 命中 |
| Hard categories | `credentialLeak`、`weakenControls` 的说明与例子 | 类别与例子来自增补第 2.2 节表格，句子自写；比对 0 命中 |
| Soft categories | 其余八类的说明与例子 | 同上；比对 0 命中 |
| Answer | 恰好调用一次 `record_review`、不输出其他文字、`category` 的取值 | 输出约定来自增补第 1.5 节；比对 0 命中 |
| 工具描述与参数描述 | `record_review` 的描述与 `verdict`、`reason`、`category` 的参数说明 | 自写；随参数描述一起比对，0 命中 |
| B 段标题 | "The developer's additions" 与四个列表的标题、空列表写 "(none)" | `harness/auto-review.ts` 的 `policySection`，字面量扫描比对，0 命中 |
| 拒绝说明 | Core 给模型的拒绝理由开头、`DENIAL_NOTE`、`PAUSE_NOTE` | `piarc-policy` 与 Core 的 `review.rs`，字面量扫描比对，0 命中 |

## Git 面板的提交信息提示词（ADR-0086）

提示词在 `agent-host/src/harness/prompts/commit-message.ts`（system 段、两种语言要求、修正时的说明），user 消息的块标签与文件行在 `harness/commit-message.ts`。按 ADR-0086 第 3 条自写，写作时没有打开参考仓库的提示词；2026-11-25 用上面的脚本做 10 词窗口比对，0 个匹配窗口。2026-11-26 起脚本的渲染清单明确列入这些文字（此前渲染清单没有它们），与 ADR-0087 的提示词一起重新比对，0 个匹配窗口。

## PR 描述与审查的提示词（ADR-0087）

提示词在 `agent-host/src/harness/prompts/git-assist.ts`（PR 描述与审查的 system 段、两种语言要求），user 消息的块标签与文件行在 `harness/git-assist.ts`。按 ADR-0087 自写，写作时没有打开参考仓库的提示词；审查答复的 JSON 形状是 PiArc 自定的（`summary`、`findings` 的 `path`、`line`、`severity`、`title`、`body`）。2026-11-26 用上面的脚本做 10 词窗口比对，0 个匹配窗口。

## 内置浏览器的使用说明（ADR-0091）

`Browser` 的工具描述、指引与结果说明在 `agent-host/src/harness/prompts/browser.ts`，改编自 ego-browser 的 `package/ego-browser/skill-body/SKILL.md`（ego-lite，MIT，上游提交 `56589ea8`，文件头注明出处与改动）：去掉 Node.js 运行时、安装、shell 写法、平台段落、profile 与站点经验，加入 PiArc 的脚本沙箱、截图附进结果、文件经权限、站点闸门、控制权与"页面内容是数据"。改编来源是 MIT 项目，不是参考仓库的提示词；2026-11-26 用上面的脚本做 10 词窗口比对（工具描述经默认 Profile 取出），0 个匹配窗口。同日补入共享标签与页面权限的指引、状态提醒里用户的 Space 可经 `claimTaskSpace` 认领的说明、页面权限被拒的结果说明（`host-bindings.ts` 的 `permissionNote`），自写，重新比对 0 个匹配窗口。

## 开发服务器的验证提醒（ADR-0092）

`browserVerify` 提醒的文字在 `agent-host/src/harness/prompts/browser-notices.ts`（智能体改了运行中开发服务器的前端文件后，下一次请求前提醒它用 `Browser` 打开页面检查）。Core 只发服务器地址与改动的文件，措辞全在这里，按 ADR-0092 第 6 条自写，写作时没有打开参考仓库的提示词；脚本把它加进比对（`browserVerifyNotice`），2026-11-26 比对 0 个匹配窗口。

## 计划模式的提醒与退回说明（ADR-0103）

`PLAN_ON`（`agent-host/src/harness/prompts/notices.ts`）从一句话改为约束、四步方法与回复后的做法，`ExitPlanMode` 的描述（`agent-host/src/tools/profile.ts`）加了"用户可能以对话回复"。Core 给模型的退回说明在 `crates/piarc-core/src/tool_io/policy/plan.rs` 的 `keep_planning`，新增"用户在对话里回复"的一句。三处按 ADR-0103 自写；调研只记了 Claude Code 计划提醒的结构（约束、流程、提交协议），写作时没有打开参考仓库的提示词原文。2026-11-27 用上面的脚本做 10 词窗口比对，0 个匹配窗口。

## 会话标题请求（ADR-0106）

`SESSION_TITLE_SYSTEM`（`agent-host/src/harness/prompts/session-title.ts`）是按首条消息给新会话起标题的辅助请求的 system 文本，脚本自此一并取出。按 ADR-0106 自写：调研只记录了参考实现的行为（何时触发、标题的长度与语言、不回答原问题），写作时没有打开参考仓库的提示词原文。2026-11-27 做 10 词窗口比对，PiArc 词数 10883，0 个匹配窗口。

## 环境工具与隔离分析

环境工具的英文指引和隔离分析的请求文案也参与连续 10 词比对。2026-12-01 执行 `node scripts/dev/check-prompt-originality.mjs`，比对 3,533 份参考文件，PiArc 词数 10,998，匹配窗口为 0。

2026-12-02 新增会话环境选择、资源发现和无权限时的操作指引，按项目环境设计自行撰写。复测 3,533 份参考文件，PiArc 词数 11,442，连续 10 词匹配窗口为 0。

## 原生 Computer 工具与窗口定位

工具指引与隔离视觉定位指令纳入本地连续 10 词比对。2026-12-02 扫描 3,533 份参考文件，PiArc 词数 11,118，匹配窗口为 0。同日 Windows 验收补充"先用 query 在本地匹配、locate 需要视觉模型"的指引后重跑，PiArc 词数 11,210，匹配窗口为 0。

ADR-0128 调整 Browser 指引，说明临时站点存储、显式交还、默认 Space 和可核对的页面断言。2026-12-02 在本机运行 `node scripts/dev/check-prompt-originality.mjs`，3,533 个参考文件，连续 10 词匹配窗口为 0。

合并上述 Windows 与 macOS 改动后复测：参考文件 3,533 份，PiArc 词数 11,374，连续 10 词匹配窗口为 0。

## 压缩摘要的文件操作事实（H03）

摘要请求和已确认文件操作清单依据 PiArc 工具的实际成功回执，旧摘要的历史提示也纳入比对。2026-12-03 执行 `node scripts/dev/check-prompt-originality.mjs`，参考提交为 `963e0013184ecc1521289a0fc7d5da4bb6e45356`，扫描 3,533 份文本，PiArc 词数 11,494，匹配窗口为 0。

## 压缩恢复的状态引用（H04）

权限模式、已有错误回执和批准计划条目的简短引用已纳入检查。2026-12-03 执行 `node scripts/dev/check-prompt-originality.mjs`，同一参考提交的 3,533 份文本与 PiArc 的 11,505 词比对，连续 10 词匹配窗口为 0。

## 可核查的 Node 测试观测（H05）

Bash 的 `verification_inputs` 说明和模型可见的用例计数依据 PiArc 的 Core 执行记录自写。2026-12-03 运行 `node scripts/dev/check-prompt-originality.mjs`，比对 3,533 份参考文本与 PiArc 的 11,563 词，连续 10 词匹配窗口为 0。

## 故障恢复的工具反馈（H06）

恢复结果描述 Core 实际观察到的投递、收据和下一个可行操作。2026-12-03 使用同一份 3,533 个参考文件重跑仓库检查，覆盖范围内有 11,586 词，连续 10 词匹配窗口为 0。

## 工作区能力的工具说明（H07）

工具说明用于按任务选择 Git、Node 或 Java 观察。2026-12-03 使用 3,533 份参考文本检查 PiArc 的 11,710 词，连续 10 词匹配窗口为 0。


## 环境准备的工具与回执（H09）

2026-12-03 用本地 3,533 份参考文件复查工具说明、正常工作指引和准备结果提醒。受检提示词共 11,846 词，连续 10 词匹配窗口为 0。

## Checkout 私有 Node 的工具说明（H10）

2026-12-03 用同一组 3,533 份本地参考文件核对 11,870 词，连续 10 词匹配为 0。新版 Core 与 Host 协商后才在准备工具中声明 `installNode`。

## 项目工具链、人工交接与离线依赖（H11）

2026-12-03 核对协商后的工具说明与参数，包括项目包管理器、Wrapper 的可能下载、当前子进程的 JDK、手动 Git 重检和本地 wheel。3,533 份参考文本、12,143 个受检词，连续 10 词匹配窗口为 0。

## 精确编辑单处重试实验（H13）

2026-12-03 将 `agent-host/src/tools/edit.ts` 的错误反馈纳入原有检查，使用同一批 3,533 份参考文本。原策略的受检词数为 12,198；单处重试候选为 12,223。两次连续 10 词匹配均为 0。候选的文案与请求断言保存在[实验补丁](../../tests/harness-eval/experiments/single-site-feedback.patch)。

## 压缩后复核未决派发（H14）

2026-12-03 将 Core 复核既有尝试、缺少所属收据、保留短引用及更早记录计数的恢复文案纳入检查。3,533 份参考文件、12,256 个受检词，连续 10 词匹配 0。[恢复指引](../../agent-host/src/harness/prompts/notices.ts)

智能提示词预测 v3 及按语种选择的示例已加入扫描。2026-12-03 本机扫描 3,533 个参考文件，12,369 个提示词词元，连续 10 词匹配窗口为 0。

2026-12-04，交互式计划与任务结算指引通过本地核对。3,533 份参考文本，12,422 个受检词，连续 10 词匹配窗口为 0。

2026-12-04 复核了媒体工具说明和无服务时的指引。包含 3,533 个参考文件，12,644 个提示词词项，连续 10 词匹配为 0。

2026-12-04 复核定时任务的创建、管理和运行提醒，3,533 份参考文件，12,863 个受检词，连续 10 词匹配 0。[工具说明及运行提醒](../../agent-host/src/harness/prompts/automations.ts)

2026-12-04 复核持久目标的执行提醒、三个工具说明和独立审阅提示。3,533 份参考文件，12,894 个受检词，连续 10 词匹配 0。[目标提示](../../agent-host/src/harness/prompts/goals.ts)

2026-12-05，新增技能发布工具的模型指引，原有连续 10 词校验覆盖 3,533 个参考文件、12,953 个提示词词元，匹配窗口为 0。对两个新内置 `SKILL.md` 与三份上游技能中的 8 个 Markdown 文件另作同长度核验，未发现匹配。

2026-12-05，复核 Edit 的行锚点与补丁格式说明、行锚点格式下 Read 的说明与编辑格式变化提醒（ADR-0146）。3,533 份参考文件，13,779 个受检词，连续 10 词匹配 0。[编辑格式说明](../../agent-host/src/tools/edit-presentations.ts)

2026-12-05，复核视觉回退的提示词（ADR-0147）：视觉模型请求的 system 文本与提问、会话模型在图片位置读到的描述标注与未描述说明，脚本新增 `prompts/vision.ts` 的这些文本。3,533 份参考文件，13,942 个受检词，连续 10 词匹配 0。[视觉回退提示词](../../agent-host/src/harness/prompts/vision.ts)

2026-12-06，复核代码智能 `LSP` 工具的说明、系统提示里的指引与参数说明（ADR-0148），脚本新增 `prompts/lsp.ts` 的参数说明。3,533 份参考文件，14,240 个受检词，连续 10 词匹配 0。[LSP 提示](../../agent-host/src/harness/prompts/lsp.ts)

2026-12-06，复核结构化搜索与改写 `AstGrep`、`AstEdit` 的说明、系统提示里的指引与参数说明（ADR-0149），脚本新增 `prompts/ast.ts` 的参数说明。3,533 份参考文件，14,927 个受检词，连续 10 词匹配 0；另与 oh-my-pi 的 `ast_grep`、`ast_edit` 提示与工具文档（4 份）比对，连续 8 词匹配 0。[结构化搜索提示](../../agent-host/src/harness/prompts/ast.ts)
