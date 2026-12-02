# H03 让摘要记住真实文件操作

**依赖**　[H01 工程任务集和独立评分](H01-outcome-eval-fixtures.md)。先读[总计划](../plan.md)和[逐卡交付约定](../protocol.md)。

**推荐配置**　`gpt-6.2-sol`，推理深度 `xhigh`。修改集中在 Agent Host，难点在配对工具调用、识别被切开的历史和兼容旧摘要。

## 目标与复现

开发者拒绝一次编辑，或 Edit 因匹配失败而没有落盘。会话压缩后，继续工作的模型应知道哪个文件确实改过，哪个操作仍待处理。这项保证同时覆盖普通压缩和用户选择“从这里总结”的分支摘要。

基线 `c96793d2` 的 `messageFiles` 从 assistant 的 `toolCall` 提取路径。普通摘要的 `fileOperations` 和分支的 `summarizeBranch` 都消费这个结果，随后在正文末尾列出已读、已改文件。用实际函数做的隔离探针输入 `Edit(a.txt)` 及同 ID 的 `isError: true` 结果，输出为 `{"readFiles":[],"modifiedFiles":["a.txt"]}`。该探针验证了提取器行为，完整会话的回归是本卡的第一项交付。[摘要两条入口](../../../agent-host/src/harness/compaction.ts) · [确定性文件清单](../../../agent-host/src/harness/prompts/compaction.ts) · [中断时补全配对](../../../agent-host/src/harness/interruption.ts)

## 实施与交付

1. **先将错误送到下一次真实请求。** 扩展 [L2 压缩场景](../../../tests/scenarios/ctx-compact-restore.yaml)的做法，在临时工作区准备 `accepted.txt` 和 `declined.txt`。成功编辑前者、拒绝后者，再手动压缩并继续。mock 摘要只回答固定的中性文字，让断言能区分模型摘要和 Harness 追加的文件清单。断言两份文件实际字节、下一次 provider 请求中“已改”项的精确成员。对[分支摘要入口](../../../tests/scenarios/rewind-summarize.yaml)建立同类反例。先保存旧实现错把哪一项列入清单的红测记录。
2. **让清单反映已观察到的结果。** 在既有摘要提取器内按分支上的调用 ID、规范工具名与结果配对。读取成功、写入成功、拒绝、参数或执行错误、合成的中断结果、缺回执要能区分。只有获确认的结果可以贡献相应的已读、已写事实。若实际记录区分不了字节是否变化，措辞止于能证明的动作。混合并行批次不能按结果出现顺序配对。同路径有一次成功和一次失败时保留可证明的成功。将旧路径去重、排序与既有别名解析保留下来。[文件工具及返回数据](../../../agent-host/src/tools/write.ts) · [编辑结果](../../../agent-host/src/tools/edit.ts) · [Host 工具身份](../../../agent-host/src/tools/profile.ts)
3. **处理切点、旧历史和不同分支。** 概括截断的回合时，可在当前分支查配对依据，归属仍限定到正在概括的区段。只有调用或只有结果时保留“未证实”。查阅此前压缩携带的 `readFiles` 和 `modifiedFiles`。若旧详情缺少依据，在可取的同分支原始条目中重建，无法重建则标明历史限制。不得用今天文件存在、模型摘要措辞或另一分支的结果追认成功。Pi 的追加式 JSONL 和已有摘要原文保留。最近文件的恢复若沿用调用候选，继续执行 Core 的范围与文件状态校验。[分支语义](../../../agent-host/src/runtime/branches.ts) · [恢复文件访问条件](../../../crates/piarc-core/src/tool_io/policy/grants.rs)
4. **验收以交付后的行为为准。** 对照 H01 的中断/续作题，下一步能定位已变更文件并继续处理未完成修改。给已有测试补充缺失断言。按 L2 能力映射约定登记新增场景。用上一次摘要再压缩、切回旧分支和重启读回各检查一次。每组都保留成功样本，避免用空清单掩盖误报。

## 验证与通过条件

准备 Host bundle 后从仓库根运行。除以下既有回归，运行本卡新增的红绿场景并记录其确切 ID。

```text
npx --no-install vitest run agent-host/src/harness/context.test.ts agent-host/src/harness/interruption.test.ts agent-host/src/runtime/branches.test.ts
npm run build:agent-host
cargo test -p piarc-testkit --test scenarios -- ctx-compact-restore --exact
cargo test -p piarc-testkit --test scenarios -- rewind-summarize --exact
cargo test -p piarc-testkit --test scenarios -- turn-interrupt-pairs-tool-calls --exact
node scripts/harness-eval/run.mjs --self-test
```

- 专项夹具中，拒绝、失败、中断及未决动作的已改误报为 0，已确认的文件清单与磁盘对照一致。涵盖两次调用同一路径、两条并行结果反序到达、当前分支与相邻分支同名路径。
- macOS 与 Windows 的夹具均使用工作区相对路径，至少覆盖空格和中文文件名。记录实际运行平台。声明 Windows 结果需要在 Windows 11 运行。
- 保留批准/拒绝、先读后改和文件历史语义。若改英文模型可见文字，依[原创性规范](../../engineering/prompt-originality.md)运行 `node scripts/dev/check-prompt-originality.mjs`。零命中测试、mock 的固定答复或源码探针单独均不能代替两条真实请求路径的验收。

## 交接

在总计划中登记新增场景、红绿结果及旧摘要的解释方式。H04 和 H05 可复用本卡对“请求过、已执行、结果未决”的区分。原始脱敏证据存于 `tmp/evidence/harness/H03/`。

## 执行提示词

请在 PiArc 专项 worktree 只执行 `docs/plan/tasks/H03-compaction-file-facts.md`。先通读整卡、`docs/plan/plan.md`、`docs/plan/protocol.md`、H01 交接和受影响目录的约定。让真实普通压缩及分支摘要在拒绝或失败编辑后产生可见红测，再以配对结果修正事实，保留旧历史、分支隔离和权限约束。核验实际磁盘与下一次 provider 请求，运行卡上的定向回归，交接用例、结果和未验平台。
