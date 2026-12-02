# H04 按当前窗口恢复上下文

**依赖**　[H03 摘要中的文件事实](H03-compaction-file-facts.md)。先读[总计划](../plan.md)和[逐卡交付约定](../protocol.md)。

**推荐配置**　`gpt-6.2-astra`，推理深度 `max`。同一项改动影响模型上下文窗口、缓存前缀、Pi 的压缩触发、分支恢复与服务端回退，需要同时推演。

## 目标与基线

长会话压缩后，下一次请求应容纳当前任务最需要的事实，并给模型留出回答空间。已经固定的 system、工具声明和保留的会话尾部也占用窗口。仅核对每类恢复内容的上限无法回答“这次请求还放得下多少”。

在 `c96793d2` 上调用真实 `restoreSections`，输入三个文件 `file-1.txt`、`file-2.txt`、`file-3.txt`，内容各为 60,000 个 ASCII 字符 `x`，其他来源留空。用仓库估算器逐段计数后相加，恢复段合计 **45,087 token**。对窗口 32,000、最大输出 4,096 的模型，同一源码给出的自动压缩阈值为 **14,904 token**。读文件由内存夹具提供，这组数字是构造输入下的组件估算。实际 provider 输入还受工具、对话、分词和线格式影响。[恢复组装](../../../agent-host/src/harness/reinjection.ts) · [阈值公式](../../../agent-host/src/harness/compaction-threshold.ts) · [估算口径](../../../agent-host/src/harness/tokens.ts)

## 实施与交付

1. **先建立复现。** 在[上下文测试](../../../agent-host/src/harness/context.test.ts)建立小窗口、已保留长尾和三份大文件的红例，并从真实会话驱动 `session_compact` 再发一条用户输入。采集被测的窗口、冻结 system、工具声明、摘要和尾部、准备送出的提醒、估算来源及可用额度。对照下一次 provider 请求的实际组成，防止产品面板的取整掩盖预算超支。输出只记类别与长度。
2. **让一次恢复共享同一份可用额度。** 从 [SessionCompaction](../../../agent-host/src/harness/compaction.ts) 的有效窗口、既有输出/安全余量以及压缩完成后的实际会话投影计算剩余空间。复用 [ContextUsageTracker](../../../agent-host/src/harness/context-usage.ts) 与现有估算器，说明引入何种误差。已固定 system、工具 schema、摘要和保留尾部、同时送达的其他提醒、拼接标题和省略说明各计一次。保留 `RESTORE_LIMITS` 作为各类的最高限值，实际可用额度可以更小。当固定内容本身已超预算，记录原因与可继续的恢复路径，避免耗尽三次熔断次数反复注入相同大块。
3. **安排可解释的取舍。** 保存现行权限/项目规则对这次工作的必要信息、用户批准的计划、当前进度与未决/失败事项的短引用，然后按任务相关性给被调用的 skill、笔记和最近文件分配额度。资料放不下时，保留预算内的路径或既有引用以便按需再读。恢复次序可在保留现有类别输出顺序的前提下通过提前预留额度实现。对同一历史与预算，保留、截断、略过的结果应可重复。H05 尚未实施时使用已有事实，引用须支持缺失。Core 仍决定哪些文件可以重新读取。[既有恢复约定](../../adr/0043-reminders-compaction-usage.md) · [提醒递送](../../../agent-host/src/harness/reminders.ts)
4. **沿正常执行入口接线。** 客户端自动/手动压缩沿既有 `session_compact` 和 `piarc.reminder` 组装。Anthropic 服务端接管期间保留原 provider 压缩块、所属 assistant 消息及重启回放。服务端拒绝后由已有策略单次回到客户端，避免同一次压缩恢复两遍。用已有 wire 测试确认冻结前缀字节稳定、逐次新增只影响追加部分、工具调用与结果仍配对。用户切换模型、缩小窗口、回退或分叉时从该分支的真实上下文重新估算。[服务端选择](../../../agent-host/src/harness/server-compaction.ts) · [内存与 system](../../../agent-host/src/harness/session-memory.ts) · [重启 wire 用例](../../../agent-host/src/runtime/server-compaction.test.ts)
5. **区分补充实现与基线变更。** 先验证在 ADR-0043 第 5、7 条的触发公式、类别上限与顺序之内能否解决。若确需改变这些已决条件、熔断复位或服务端所有权，写明受影响行为、替代方案和实测理由，提交状态为“提议”的 ADR，等待维护者确认相应变更。分析、复现和不依赖该变更的验证可以继续。

## 验证与通过条件

```text
npx --no-install vitest run agent-host/src/harness/context.test.ts agent-host/src/harness/session-memory.test.ts agent-host/src/runtime/server-compaction.test.ts
npm run build:agent-host
cargo test -p piarc-testkit --test scenarios -- ctx-compact-restore --exact
cargo test -p piarc-testkit --test scenarios -- ctx-compact-window-cap --exact
cargo test -p piarc-testkit --test scenarios -- ctx-compact-breaker --exact
cargo test -p piarc-testkit --test scenarios -- ctx-server-compact --exact
cargo test -p piarc-testkit --test scenarios -- context-system-stable --exact
```

- 用 32K/200K 模型窗口、较小用户上限、切换模型、固定内容已满、并发到达的待投递提醒，分别核对每条请求。固定内容可容纳时，完整恢复增量在预定有效余量内。余量为零时的降级可观察，下一次自动处理不会无进展地重送相同大块。记录产出的 token 数、保留项与省略项、从压缩到下一请求的请求数。
- 加入混合中文、代码和多字节字符。划分 provider 报告的整次输入与 Harness 的各类估算。构造 mock 的 usage 用于验证归集，真实分词精度须有该 provider 的独立测量。测普通短任务，新增模型请求为零。对真实付费测量按项目测试成本约定执行。
- 原计划、必要规则和 H03 确认的文件事实仍可恢复。大文件、省略提示和访问受限文件不越界。自动、手动、服务端成功、服务端回退、重启读回的回归分别留据。无模型来源或未运行平台按约定标记。

## 交接

向 H13、H14 留下可复跑的输入、旧/新估算表、关键事实保留断言、实测模型与适用窗口。报告净收益时同时列出丢失的信息和后续补读次数。仅在必要时更新[上下文工程说明](../../../agent-host/src/harness/AGENTS.md)。原始脱敏记录存于 `tmp/evidence/harness/H04/`。

### H13、H14 的复测输入

从 `0b87df2e` 的失败用例到本卡工作树，macOS arm64 上使用本地严格 Anthropic mock。三次真实 Read 各读取一份 60,000 字节的 ASCII 文件。随后保留一条 6,400 个 UTF-16 单元的中英文、代码与 emoji 混合历史，排入一条后台测试提醒，手动压缩，再发 9 个 UTF-16 单元的用户输入。用下列命令读取分类长度与断言结果。

```sh
cargo test -p piarc-testkit --test agent_host context::restored_files_fit_the_full_small_window_request -- --exact --nocapture
cargo test -p piarc-testkit --test scenarios -- ctx-compact-restore-budget --exact
```

| 32,000 窗口，4,096 最大输出，14,904 触发阈值 | 旧实现 | 本卡 |
|---|---:|---:|
| 下一请求的 system 文本 / 工具 JSON（UTF-16 单元） | 3,346 / 19,415 | 3,346 / 19,415 |
| 摘要（含包装）/ 保留历史 / 下一条输入（UTF-16 单元） | 235 / 6,400 / 9 | 235 / 6,400 / 9 |
| 恢复与排队提醒合计（UTF-16 单元，含 2,111 单元的背景提醒） | 182,473 | 2,381 |
| 按上述实际请求字段总长度除以 4 向上取整 | 52,970 | 7,947 |
| 手动摘要请求 / 下一条主请求 | 1 / 1 | 1 / 1 |

压缩时，Harness 把固定部分及排队提醒估为 7,742 token，剩余 7,161 可用于恢复。交付完成的投影估算为 7,805。随后用户输入与 provider 的工具线格式带来一份单独的请求估算。mock 的脚本报告 2,918 输入 token，覆盖报告归集；真实服务商分词、任务质量和费用留给获准的配对评测。

32K 样本保留了三条可补读路径，省去了三份正文。脚本下一步的模型补读次数为 0。200K→32K 的 L2 先验证三份正文均返回，再验证缩窗、Core 重启后的路径、错误回执、H03 成功文件清单及追加请求前缀。无额度时保留原摘要和待发提醒，记录选择更大窗口的恢复路径。对当前分支已知投影与恢复增量的保证截至本次压缩结算，后续输入仍进入 Pi 的既有检查点。Windows 11 原生及真实分词待验。

## 执行提示词

请在 PiArc 专项 worktree 只执行 `docs/plan/tasks/H04-context-restoration-budget.md`。先通读整卡、`docs/plan/plan.md`、`docs/plan/protocol.md` 与 H03 交接。从 32K 构造样本写失败测试，测量真实下游请求。沿既有 Pi 压缩入口、分类上限和权限边界分配本次剩余额度，保护冻结前缀、批准计划和未决事实。若涉及 ADR-0043 的既定行为变更，提交提议并等待决定。核验手动、自动、服务端和回退路径，报告估算、真实测量及未验证项。
