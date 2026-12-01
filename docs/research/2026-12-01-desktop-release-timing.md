# 桌面正式版发布耗时对比

取样日为北京时间 2026 年 12 月 1 日。PiArc 1.1.0 等候时长固定截在维护者提出问题的 09:27。表内逐次运行的起止时间用 UTC，便于和 GitHub API 复算。

OpenCode 最近五个桌面正式版从发布 Action 触发到公开的中位数为 62 分 33 秒，PI-Desktop 为 32 分 55 秒。PiArc 已公开的 1.0.0 用了 1 小时 46 分 10 秒，含重试与人工环节。1.1.0 从发出指令到 09:27 已等 7 小时 32 分钟，当时仍在标签前验收。

## 统计方法

选择各库最近五个已公开、非预发布、带 macOS DMG 与 Windows EXE 的正式版本。OpenCode 当前样本均属 2.x，PI-Desktop 取 PiArc 本地参考副本对应的 vastsa/PI-Desktop。PiArc 只有一个已公开正式版，因此不估计它的常规中位数。字段取自 GitHub Releases、Actions runs 和 jobs API。每一条都核对了成功发布作业日志中的版本和 Release 链接，公开时刻落在 publish 作业内，所列桌面安装包此前已完成上传。

公开耗时取 Release 的 `published_at` 减去生成它的成功运行的 `created_at`，包含这次运行排队及同一 run ID 的重试间隔。Action 总耗时另列，取该运行的 `updated_at` 减去 `created_at`。两者均为墙钟时间，并发作业的分钟数不相加。早先独立 run ID 的取消或失败、开发、PR、其他 CI 和私下准备通常无法完整归属，因此不纳入主表。样本只回答成功版本的耗时，不用于计算发布成功率。

| 项目 | 样本 | 公开耗时中位数 | 最快至最慢 |
|---|---:|---:|---:|
| OpenCode | 5 | 1 小时 2 分 33 秒 | 57 分 33 秒 至 1 小时 7 分 42 秒 |
| PI-Desktop | 5 | 32 分 55 秒 | 24 分 17 秒 至 1 小时 51 分 56 秒 |
| PiArc 1.0.0 | 1 | 单次 1 小时 46 分 10 秒 | 四目标产物就绪用时 38 分 26 秒 |

## 逐版本清单

| 项目 | 正式版本 | 触发时间（UTC） | 公开时间（UTC） | 触发到公开 | Action 总用时 | Run attempt |
|---|---|---|---|---:|---:|---:|
| OpenCode | [v2.4.3](https://github.com/anomalyco/opencode/releases/tag/v2.4.3) | 11-29 18:41:00 | 11-29 19:38:33 | 57 分 33 秒 | [57 分 59 秒](https://github.com/anomalyco/opencode/actions/runs/46296618660) | 1 |
| OpenCode | [v2.4.2](https://github.com/anomalyco/opencode/releases/tag/v2.4.2) | 11-25 23:52:22 | 11-26 00:59:05 | 1 小时 6 分 43 秒 | [1 小时 7 分 10 秒](https://github.com/anomalyco/opencode/actions/runs/45724605698) | 1 |
| OpenCode | [v2.4.1](https://github.com/anomalyco/opencode/releases/tag/v2.4.1) | 11-23 14:55:07 | 11-23 15:57:40 | 1 小时 2 分 33 秒 | [1 小时 3 分 01 秒](https://github.com/anomalyco/opencode/actions/runs/45199365658) | 1 |
| OpenCode | [v2.4.0](https://github.com/anomalyco/opencode/releases/tag/v2.4.0) | 11-23 08:24:20 | 11-23 09:22:21 | 58 分 01 秒 | [58 分 23 秒](https://github.com/anomalyco/opencode/actions/runs/45138342499) | 1 |
| OpenCode | [v2.3.2](https://github.com/anomalyco/opencode/releases/tag/v2.3.2) | 11-18 00:27:30 | 11-18 01:35:12 | 1 小时 7 分 42 秒 | [1 小时 8 分 08 秒](https://github.com/anomalyco/opencode/actions/runs/44207965852) | 1 |
| PI-Desktop | [v0.23.0](https://github.com/vastsa/PI-Desktop/releases/tag/v0.23.0) | 11-19 15:07:40 | 11-19 15:38:25 | 30 分 45 秒 | [30 分 50 秒](https://github.com/vastsa/PI-Desktop/actions/runs/44551273775) | 1 |
| PI-Desktop | [v0.22.0](https://github.com/vastsa/PI-Desktop/releases/tag/v0.22.0) | 11-08 14:48:00 | 11-08 16:39:56 | 1 小时 51 分 56 秒 | [1 小时 51 分 59 秒](https://github.com/vastsa/PI-Desktop/actions/runs/42491569584) | 2 |
| PI-Desktop | [v0.21.0](https://github.com/vastsa/PI-Desktop/releases/tag/v0.21.0) | 10-24 13:10:33 | 10-24 13:34:50 | 24 分 17 秒 | [24 分 20 秒](https://github.com/vastsa/PI-Desktop/actions/runs/40097004026) | 1 |
| PI-Desktop | [v0.20.1](https://github.com/vastsa/PI-Desktop/releases/tag/v0.20.1) | 10-13 13:17:10 | 10-13 13:56:07 | 38 分 57 秒 | [39 分 01 秒](https://github.com/vastsa/PI-Desktop/actions/runs/38403728538) | 2 |
| PI-Desktop | [v0.19.1](https://github.com/vastsa/PI-Desktop/releases/tag/v0.19.1) | 10-13 04:40:15 | 10-13 05:13:10 | 32 分 55 秒 | [32 分 58 秒](https://github.com/vastsa/PI-Desktop/actions/runs/38347563364) | 2 |
| PiArc | [v1.0.0](https://github.com/Refinex-Space/PiArc/releases/tag/v1.0.0) | 11-30 09:27:21 | 11-30 11:13:31 | 1 小时 46 分 10 秒 | [1 小时 32 分 51 秒](https://github.com/Refinex-Space/PiArc/actions/runs/46390668642) | 2 |

PI-Desktop v0.23.0 另有一次较早的同名标签运行被取消。从那次 13:50:09 UTC 首次触发到 15:38:25 公开，实际经过 1 小时 48 分 16 秒。v0.22.0 则在同一运行中重试，主表的 1 小时 51 分 56 秒已包含间隔。OpenCode 样本同样只从实际发布该版本的运行计时。因此不能据主表推算同行从收到发版请求到公开所用的总时间。[较早取消的运行](https://github.com/vastsa/PI-Desktop/actions/runs/44537406983) · [v0.22.0 运行](https://github.com/vastsa/PI-Desktop/actions/runs/42491569584)

## 三个项目的正式发布路径

- **OpenCode v2.4.3** 的正式手动发布先运行 verify，再打标签。CLI 构建后多个桌面目标并行，构建与签名分工，GitHub 发布作业取已验证的产物。它同时发布其他包。部分目标使用 Blacksmith runner，不能把它的耗时直接当作 GitHub 标准托管机的保证。[该版工作流](https://github.com/anomalyco/opencode/blob/v2.4.3/.github/workflows/release.yml) · [作业时间线](https://github.com/anomalyco/opencode/actions/runs/46296618660)
- **PI-Desktop v0.23.0** 在标签后先做类型检查、lint、单测和 Rust host-core 测试，再并行构建 macOS 双架构、Windows x64、Linux 双架构，并构建 pi-host 包。macOS 包含签名、公证和装订。最后的 GitHub 发布作业在 15:37:42 UTC 开始，15:38:25 已公开。[该版工作流](https://github.com/vastsa/PI-Desktop/blob/v0.23.0/.github/workflows/release.yml) · [作业时间线](https://github.com/vastsa/PI-Desktop/actions/runs/44551273775)
- **PiArc v1.0.0** 在 09:27:21 UTC 触发，第二次尝试的组装在 10:05:47 结束；到签名作业启动另有 49 分 41 秒间隔，这段不能全部归为机器编译。签名建稿用 4 分 43 秒，随后 13 分 20 秒公开。其正式发布机制自带草稿与人工确认环节。[工作流](https://github.com/Refinex-Space/PiArc/blob/v1.0.0/.github/workflows/release.yml) · [运行](https://github.com/Refinex-Space/PiArc/actions/runs/46390668642)

## PiArc 1.1.0 的 7 小时 32 分钟用在哪里

| 来源 | 可复核事实 | 责任范围 |
|---|---|---|
| 发布规范 §5.1 | 要求 main 双平台全量验证及桌面冒烟、拟打标签提交的 Nightly、干净工作区本机 verify、Perf Nightly、L3、依赖审计与能力检查。Nightly 还覆盖完整 L4、发布构建安全检查和四目标 Core。 | PiArc 仓库设定的发版门禁。 |
| 发布规范 §5.2–5.4 | 合并前手动跑四目标 Release 演练并核对 13 个文件；推正式标签后再次运行 Release，再经受保护环境签名、建草稿并由维护者公开。 | PiArc 自定的构建与签名策略。 |
| 性能任务编排 | macOS 和 Windows 各自先完整测量，然后在同一作业继续一小时长测。工作流原先共用一个并发组。第二轮历史参考在 02:26:31 提交，04:34:31 才开始作业，单次等待 2 小时 08 分。 | 工作流编排造成的串行；部分其他作业另遇 macOS 托管容量不足。 |
| 历史欠账和新回归 | Windows 语音探针原先依赖 macOS 工具，旧版浏览器大快照失败，macOS 的首帧等待与 CSP 冲突。首轮参考在 02:15:36 触发，到 07:50:09 候选性能运行触发，跨越 5 小时 34 分 33 秒，期间也有其他 CI 并行。候选又实测出新的超限。 | 本次才做的基线建设、工程修复与独立复验。 |
| 执行安排 | 截至 09:27，候选分支已触发 7 次 Release 演练，其中有已取消的旧提交。两次成功演练从触发到结束分别为 21 分 36 秒和 38 分 29 秒。多轮演练与其他任务重叠。 | 安排者应在开始时明确判定未达发布条件，并在候选收敛后再启动昂贵演练。仓库没有规定每次必须做七轮。 |

对应条文与执行记录：[发布规范 §5.1–5.4](https://github.com/Refinex-Space/PiArc/blob/e5b16346999c1778315536d6fdf80bd86f16cd63/docs/engineering/release.md#51-发版前) · [性能编排](https://github.com/Refinex-Space/PiArc/blob/e5b16346999c1778315536d6fdf80bd86f16cd63/.github/workflows/perf-nightly.yml) · [Nightly 编排](https://github.com/Refinex-Space/PiArc/blob/e5b16346999c1778315536d6fdf80bd86f16cd63/.github/workflows/nightly.yml) · [排队两小时的运行](https://github.com/Refinex-Space/PiArc/actions/runs/46484320792) · [21 分 36 秒演练](https://github.com/Refinex-Space/PiArc/actions/runs/46541320898) · [38 分 29 秒演练](https://github.com/Refinex-Space/PiArc/actions/runs/46504897464)

## 缩短下一次发布的顺序

1. **提前判断能否发版。** 给候选 SHA 汇总基线、两平台 CI、Nightly、性能、L3 和审计状态。缺少历史基线或已有未解释回归时，立即明确告知“发布阻塞”和负责人，先处理阻塞项。候选换 SHA 后，只复用规则明确允许且来源可验证的证据。
2. **并行独立测量，取消已淘汰候选。** 短测和一小时长测都保留，各自在独立 runner 执行，并核对两份原始报告。[首次并行实测](https://github.com/Refinex-Space/PiArc/actions/runs/46558405151) 北京时间 10:05:28 启动，11:22:17 完成，两平台各取得 38 项短测和 3 项长测结果，共 76 分 49 秒。此前同类串行作业约 125–135 分钟。Windows 长测和 macOS 短测均报告了回归，说明这次提速仍保留了失败判定。该耗时只覆盖性能验收。
3. **减少重复出包。** 优先设计从受保护的最终提交构建一次四平台产物，保存提交 SHA、可信运行、产物摘要与哈希。验收同一批字节，发布作业核对后签名并提升为草稿。PR 产物和正式提交不一致时须重新构建。此项涉及签名信任边界和现行 §5.2，需单独设计、演练与审计。目前仍沿用现行规范。
4. **分别衡量准备与发布。** 记录“收到请求到判断是否可发”“候选冻结到可审批”“批准到公开”三段 SLA，并单列 runner 排队和人工等待。用连续五次正式版的中位数与较慢样本复盘。对已准备好的候选，可以先把从触发正式构建到可审批的目标设为 30–60 分钟；首次建基线和修复回归另列。该目标需以真实发布验证。
