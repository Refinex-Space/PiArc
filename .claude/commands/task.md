---
description: 按编号执行 PiArc 的一张工程任务卡
argument-hint: <任务编号，如 H01>
disable-model-invocation: true
---

本次选定的任务编号为 `$ARGUMENTS`。把参数作为一个普通文本编号。完整读取当前 checkout 的 `docs/plan/plan.md`、`docs/plan/protocol.md` 及 `docs/plan/tasks/` 中唯一一张文件名以该编号和短横线开头的任务卡。

缺少编号、给出多个编号、编号未登记或匹配不唯一时，请用户选定一张。依照任务协议检查分支、提交、平台、依赖和已有交付，执行选中卡的目标与验收，并记录结果。完成后向用户报告这一张的证据和下一项编号。
