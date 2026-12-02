# H13 精确编辑反馈、技能发现与上下文成本

**依赖** H02、H03、H04。**推荐配置** `gpt-6.2-astra` · XHigh。需要比较多个可能原因，并从受控试验中选出对工程结果有贡献的改动。

## 目标与源码入口

让模型在一次真实失败后更容易做对下一步，并减少与任务无关的输入。选一个可复现的跨文件修复，加入外部修改、重名片段、CRLF 或中英文混排，再配一个只读问答和一个需要特定 skill 的任务。使用 H01 的独立验收和 H02 的固定条件。

- [Edit 委托](../../../agent-host/src/tools/edit.ts)、[保持新鲜度的写入](../../../crates/piarc-fs/src/write.rs)、[工具结果预算](../../../agent-host/src/harness/tool-results.ts) 决定一次编辑到底发生了什么以及能返回多少信息。
- [系统提示组装](../../../agent-host/src/harness/prompts/system.ts)、[用量归类](../../../agent-host/src/harness/context-usage.ts)、[技能发现与注入](../../../agent-host/src/harness/skills/session-skills.ts)、[模型偏好](../../../agent-host/src/providers/preferences.ts) 和 [工具 profile](../../../agent-host/src/tools/profile.ts) 已有正常入口。

## 交付内容

1. 记录输入分段大小、工具 schema、技能索引/正文、重复提醒、读结果存根与落盘预览。调参和选变体只看开发集，H15 封存题和其预采轨迹在终验前保持盲态。从实际发出的请求或既有用量事件取数，区分本地估算、provider 报告及 cache read/write。原始模型请求和任务私有源码留在隔离运行内。根 `AGENTS.md` 的磁盘字节数只作索引，核对 PiArc 在该任务实际读入了哪份指令。
2. 选择一个现有失败契约增强可行动信息，例如区分“目标不唯一/输入已变/当前读取未获准”，给出需要重新读取的有限位置或动作。权限、可读范围、写入互斥、原子替换、编码换行及工具输出预算均由既有路径强制。搜索反馈只返回已获准的内容。后台 Bash 修改与文件工具检查点沿用其原语义。
3. 选择一个有实测证据的上下文改动，例如技能索引重复、模型低工具可靠性时不必要的说明、稳定前缀被动态事实打破。一次只启停一个候选，在实验入口记录开关或构建差异。用户级 profile 明示选择优先。技能正文按需加载，清除冗余不能损害项目信任、允许范围、memories 或命令语义。
4. 固定模型、任务和预算，比较独立验收通过数、失败后有效重试次数、错误写入或越界披露、技能正确选择与误触发、到可验收的耗时、总 token 和价格可知的成本。行为改善与上下文节省分别归因。只有达 H02 预登记条件才改默认。无收益时交付测量、回归和撤回理由。

## 验收与交接

- 初次读取后由另一进程改文件。两个匹配时文件字节应一致。合法重读后允许再次尝试。CRLF 与 Unicode 保持。拒绝读取时错误反馈不得含受限文本。加既有默认/保守工具集、窄/宽窗口、应触发和不应触发 skill 的配对。
- 跑 `npx vitest run agent-host/src/tools/profile.test.ts agent-host/src/providers/preferences.test.ts agent-host/src/harness/skills/session-skills.test.ts agent-host/src/harness/tool-results.test.ts`、`cargo test -p piarc-fs`。按改动跑 `cargo test -p piarc-testkit --test scenarios -- tools-edit-unique-match --exact` 和其他独立精确 ID。检查匹配数。涉及出厂英文提示或工具指引时运行 `node scripts/dev/check-prompt-originality.mjs` 并更新规定的原创性记录。它要求本地 `reference/claude-code` 比对语料，按参考清单准备，输出限统计。
- 交给 H14 的是选定/已撤回变体、各自独立变量、开发集结果、固定的策略和构建版本。真实模型未跑时标记待试验，确定性的权限与文本保真修复可独立验收。

## 执行提示词

读取 `docs/plan/plan.md`、`docs/plan/protocol.md` 和完整 H13 卡。从一个实际失败的编辑及一个应/不应触发的技能任务入手，按旧版证据定位，分别验证工具错误反馈和上下文策略。保持安全/编辑契约，记录实测输入、独立验收和成本，按 H02 标准决定推广。只交付本卡。
