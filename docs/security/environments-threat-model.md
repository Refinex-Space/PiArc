# 项目环境的威胁模型

## 摘要

最高影响是把同一目录曾持有的权限授予另一个项目、把数据库凭据交给模型进程，以及让批准与实际执行的写入分离。即使密码留在保险箱里，数据库返回的列值也可能包含个人信息。对业务结果的披露需要在进入 Pi 会话之前裁决。

## 范围与假设

PiArc 在本地单用户运行，设置、会话及内置浏览器相互区分。生产环境按真实生产风险评估；验证只使用合成数据和独立服务。维护者已确认使用独立环境工作区 UUID、按需升级保险箱到 v2，以及用短时 Node 驱动进程执行 MySQL 与 Oracle 操作。开发构建的测试钩子、真实系统凭据库测试和发布构建应分开审查。对已经控制用户账户、主进程或数据库管理员账户的攻击者，应用层约束只能限制 PiArc 自身的行为。

## 数据流与信任边界

```mermaid
flowchart LR
  User[用户] --> Native[可信输入与确认]
  Native --> Core[Core]
  Host[会话 Agent Host] --> Core
  Core --> Store[本地元数据]
  Core --> Vault[加密保险箱]
  Core --> Driver[受控驱动]
  Driver --> Resource[已批准资源]
  Resource --> Driver
  Driver --> Core
  Core --> Host
```

| 边界 | 资产与安全目标 | 需要核验的入口 |
|---|---|---|
| 工作台、浏览器 guest → 主进程 | 只允许工作台主帧发起资源设置，权限变更由用户确认 | `apps/desktop/src/main/ipc/register.ts`、`environment-resources-ipc.ts`；校验来源窗口、近期真实输入和原生对话框展示的对象 |
| 系统密码控件 → Core | 明文不进入工作台 DOM、网页快照或 JavaScript 返回值 | `crates/piarc-napi/src/credential_input.rs`；核验取消、确认、替换、屏幕阅读器、已保存值不回填 |
| 工作区连接 → 会话 | 同项目的多个会话仍有独立授权；子会话最多继承父会话权限 | `sessions/inbound.rs` 的会话成员检查、策略账本、会话绑定与撤销；模型参数不能决定工作区和环境 |
| Core → SQLite、Vault | 非秘密配置可恢复；新版本提交成功前保留旧版本，孤儿按归属回收 | `environment_resources.rs`、`piarc-secrets/src/vault.rs`、`piarc-core/src/secrets.rs` |
| Core → 驱动 → 远端 | 保密凭据、限制网络目标、写入影响与资源消耗 | `environment_driver.rs`、`packages/environment-driver/`；检查管道、配置摘要、TLS 身份、目的地址、超时及子进程退出 |
| 驱动 → Core → 会话、扩展与服务商 | 限制业务结果的受众及数量，防止再次传播 | `agent-host/src/harness/hooks.ts` 和 Pi 会话 JSONL 是已有的下游；在进入这些位置前缩减字段、审查接收方 |

## 风险与验收证据

| 编号 | 条件与影响 | 优先级 | 控制与验证方法 |
|---|---|---|---|
| ENV-01 | 原路径用于另一个 clone，旧的生产资源随项目列表一起恢复 | 高，目录重用常见且可错连生产 | 比对 UUID、目录身份及仓库身份；移除、目录替换、移动后读回出现断开状态。按 ADR-0118 显式重关联并撤销历史 Agent 授权 |
| ENV-02 | 旧读取器或非预期 Host 枚举到环境密码 | 严重，任何合法数据库登录都可能被冒用 | v2 格式下限和服务端角色准入；测试快照、变更、断线重连、混合锁与续约，另测旧 provider/OAuth/MCP |
| ENV-03 | 表单取消、切换环境或轮换后，旧审批仍产生副作用 | 严重，可能改写错误数据集 | 账本绑定操作、目标、参数、连接、全部版本、过期时间；执行前二次比对，拒绝、断线、重复提交后用真实服务读回 |
| ENV-04 | 已批准地址变化、重定向或隐式代理把认证流量送往其他服务 | 高，内部服务也可能被误配 | 比对解析结果、端口、自身监听器与 TLS 名称；使用受控 CA 和第二端点作验证。Oracle 监听器的重定向也需要在协议层核验 |
| ENV-05 | 一次查询产生大量返回，令前端或进程失去响应 | 中，易于触发且影响本机可用性 | 服务端分页、网络字节、管道字节、并发和期限上限；确认取消后回收整个进程，写入未知时只读核查 |
| ENV-06 | 已经批准给模型的列又进入 hooks、JSONL、日志、另一个环境或远端 | 高，插件和业务数据都可包含不可信内容 | Core 只返回批准的字段和数据量；本地证据与会话披露分别测试。敏感列、提示注入和跨资源传输应分别设置拒绝用例 |
| ENV-07 | SQLite 写入中断或进程崩溃导致旧密码丢失，或回收了其他资源的凭据 | 高，轮换会跨两个存储 | 先登记不可变代次；Vault 落盘后再以版本条件替换指针。恢复按未引用行和固定命名空间清理，使用故障注入及重新打开验证 |

严重风险需要阻断发布。高风险须有实际覆盖相关边界的证据。中风险优先测可观察的效果，如被取消的操作已退出、日志不含原文。单次连通、契约 mock 和一次桌面截图都不能证明其余数据流安全。

## 验收入口

- `crates/piarc-testkit/tests/sessions/environments.rs` 经设置 API、保险箱、真实工作区 Host 与严格 mock 检查认证、范围外拒绝、原生确认、单次写入及结果披露。MySQL 用例还在审批等待期间关闭生产写入窗口，批准旧卡后核对表内数据仍然存在。
- `scripts/environments/service-integration.py --core redis elasticsearch http nacos tls` 用独立客户端读回确切值。Redis 用例通过两个资源核对复制前后的值，隔离模型只处理获批字段，主会话取得有限结论。HTTP 与 Redis TLS 用例用固定回环 IP 连接，为原始主机名验证证书。
- `scripts/environments/oracle-integration.py --core --tls` 使用临时 TCPS 监听器和私有 CA，检查主机名、信任根和操作结果。驱动构建会核对 Oracle Thin 的地址解析、套接字、监听器重定向和两处 TLS 证书处理代码。任一补丁定位失效即停止构建。
- `environment_resources::tests` 检查证据的会话、绑定、字段、行数与版本，生产授权的过期和配置变更，旧 MySQL 记录以及资源类型标记。`environment_runtime::policy::tests` 检查未登记操作和多余回执字段。`piarc-config` 的托管策略测试覆盖多来源限制及错误类型。
