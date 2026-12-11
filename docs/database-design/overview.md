---
template: doc
theme: blueprint
lang: zh
title: Pi CoWork 数据库重设计 · 评审总览
subtitle: 保留协作事实源，重建侧记忆的来源、版本、核验与执行账本
file: pi-cowork-database-design
commit: f61e8b7
status: 设计稿；未改业务，未迁移，未部署
outline: right
---
本方案不是再添一张“侧事实表”。它保留四类库边界，把来源、内容版本、核验和模型调用拆成可追溯关系。

本页是设计包导航。完整字段、约束、查询与迁移规则见同目录 Markdown 和 SQL。

## A 四库分工：一个领域只有一个权威来源

```flow LR
频道注册库 -> 频道定位
频道定位 -> 任务热库
任务热库 -> 授权后的来源增量
授权后的来源增量 -> 记忆库
记忆库 -> 后台调用协调器
后台调用协调器 -> 用户预算库
后台调用协调器 -> 原子发布记忆
```

| 库 | 拥有什么 | 不能做什么 |
|---|---|---|
| channels.sqlite | 项目与频道绑定 | 不复制任务或侧状态 |
| handoff.sqlite | 身份、任务、交付、提交和协作事件 | 不由摘要覆盖实时状态 |
| memory.sqlite | 证据、经历、侧知识、核验与后台执行 | 不变成第二套权限系统 |
| memory-budget.sqlite | 跨频道预约与调用账本 | 不存正文、密钥或私有推理 |

跨库是受信逻辑引用，不是假造外键。两库握手靠持久步骤和幂等对账，不宣称跨 WAL 原子提交。

```callout info 当前与目标
源码现状共42张表：注册2、热库28、记忆10、预算2。
目标参考 DDL：记忆19表、预算4表，均包含治理表。
表数增加用于表达独立关系，不复制第二套业务真相。
```

详见 `01-current-state.md`、`02-target-model.md`。

## B 核心关系：来源身份不等于证据正文

```er TB
memory_sources
  side_id TEXT PK
  source_id TEXT PK
  current_revision INTEGER
evidence_snapshots
  side_id TEXT PK
  evidence_id TEXT PK
  source_id TEXT FK -> memory_sources
  task_id INTEGER
memory_records
  side_id TEXT PK
  record_id TEXT PK
  current_version INTEGER
memory_versions
  side_id TEXT PK
  record_id TEXT FK -> memory_records
  version INTEGER PK
memory_provenance
  side_id TEXT PK
  record_id TEXT FK -> memory_records
  version INTEGER
  evidence_id TEXT FK -> evidence_snapshots
memory_verifications
  verification_seq INTEGER PK
  record_id TEXT FK -> memory_records
  version INTEGER
memory_sources 1--* evidence_snapshots: 不可变观察
memory_records 1--* memory_versions: 不可变正文
memory_versions 1--* memory_provenance: 声明的来源
memory_versions 1--* memory_verifications: 精确版本核验
```

ER 图省略了复合键连线细节。实际本库外键都包含 side_id 和需要的版本，详见 `schema/data-dictionary.md`。

- 来源流统一游标、代际与缺口，替代两套进度表达。
- task_id 是可索引关系，不再只藏在 JSON 中。
- 逻辑记录共用基础机制，业务仍分经历与知识。
- 旧 note ID 保留精确版本别名，不偷偷指向最新文本。
- 生命周期和核验状态分开，active 不等于 verified。

## C 侧事实：候选不能自己宣布为真

```flow LR
可见来源与任务证据 -> 候选知识
候选知识 -> 受信核验报告
受信核验报告 -> 有条件的已核验结论
有条件的已核验结论 -> 接班包有效结论区
证据或环境变化 -> 待复核或冲突
```

| 要素 | 设计规则 |
|---|---|
| 所有权 | 频道与长期 side_id |
| 适用范围 | side / host / repository 条件；不是跨侧权限 |
| 内容版本 | 每次修订新版本，原文不可改 |
| 核验 | 绑定版本、范围、证明来源、方法和时间 |
| 冲突 | 保留双方证据，不按更新时间自动选赢家 |
| 旧数据 | 原 verifiedBy 仅作历史元数据，不自动升级 |

来源报告的类型正确，只说明结构符合要求。真实性与授权仍必须由受信宿主检查。

项目事实引用项目权威来源，不在每个侧复制一份独立真相。首版不做跨侧知识自动共享。

## D 后台执行：领取、调用、发布是三种记录

```sequence num
Worker -> 记忆库: 领取 job，递增 fence，登记 attempt
Worker -> 记忆库: 登记唯一 call_id
Worker -> 预算库: 幂等预约与一次发送 CAS
Worker -> 模型: 事务外执行受控请求
模型 --> Worker: 返回结果和可获得的用量
Worker -> 记忆库: 保存用量回执，校验并原子发布
Worker -> 预算库: 按同 call_id 幂等结算
```

每侧最多一个运行中作业。旧 fence、过期租约或变化目标都不能回写。

发布事务同时提交回执、内容版本、来源关系与 done 状态。普通读取不展示尚未完成发布的模型版本。

**数据库发布一次，不等于供应商只收到一次请求。** 发送后断线保留 unknown 和扣额，不自动重发同一 call_id。

不额外保存一份未发布模型正文。正文丢失时结算已知用量，再按次数上限重新评估，不能凭 success 状态“恢复”原输出。

详见 `03-transactions-and-queries.md`。

## E 遗忘：覆盖模型全部可读输入

```flow TB
模型声明的引用 -> 完整依赖视图
冻结批次的全部输入 -> 完整依赖视图
模型可读父版本 -> 完整依赖视图
完整依赖视图 -> 发布前检查
完整依赖视图 -> 发布后检索屏障
遗忘墓碑 -> 发布前检查
遗忘墓碑 -> 发布后检索屏障
```

模型只引用 E1，不代表它没有使用 E2。设计通过冻结清单自动保留两者的依赖，不靠模型自报。

旧 task 级墓碑继续覆盖新的 event 身份。版本、迁移或路径移动不能绕过旧遗忘。

这会保守地连带隐藏同批产物。要减小影响应缩小批次，而不是删除依赖。

软遗忘不等于物理擦除，也不能撤回已发送给模型服务的数据。

## F 迁移：先停写，再验证整组切换

```flow LR
识别旧结构 -> 暂停相关 writer
暂停相关 writer -> 一致快照与清单
一致快照与清单 -> 影子库转换
影子库转换 -> 关系和数据校验
关系和数据校验 -> 持久化切换日志
持久化切换日志 -> 兼容版本放行
```

| 场景 | 处理 |
|---|---|
| v0 五表、v2 六表、v2 十表 | 按完整形状识别，不只看版本号 |
| 冲突游标或未知来源 | 隔离并保留原值，不取较大偏移 |
| 旧 done 作业 | legacy_done，不造调用和发布历史 |
| 旧 running 或输入缺失 | 失效旧租约并隔离，保留来源 |
| 旧预算只有累计 | 导入旧余额，不伪造逐次调用 |
| 切换后尚未放行 writer | 可按清单恢复整组旧快照 |
| 已放行或无法确认 | 禁止覆盖式回滚，需前向修复或数据回迁 |

```callout warn 不能靠新版本检查拦住已加载的旧代码
如果不能证明旧 writer 已停止、启动入口已升级，就不能切换。
预算和频道注册是用户级共享状态，维护范围不只是一个窗口。
本轮没有停止任何服务，也没有执行上述生产操作。
```

详见 `04-migration-and-recovery.md`。

## G 已验证什么，后续还要什么？

| 检查 | 本轮结果 |
|---|---|
| 隔离结构与故障测试 | 65/65，通过，无跳过 |
| 文档中的查询 | 18条，全部可编译；关键语义有夹具 |
| DDL与数据字典 | 由内存SQLite提取并校验摘要 |
| 旧数据形状 | 真五表、六表与十表合成夹具 |
| WAL快照 | 临时库验证通过，包含已提交WAL内容 |
| 独立复核 | 一次；5项具体问题已修正并回归 |
| 生产数据库与真实宿主 | 未连接、未迁移、未测试 |

合成样例：1000条约1 KiB来源、100条知识，目标库约2.20 MiB。它不包含WAL峰值、原始日志、Git对象与备份，不能当生产容量保证。

后续顺序是：**设计评审 → 单独批准实现 → 真实数据副本演练 → 单独批准生产切换**。

```tree
设计包
  README.md | 结论、范围与阅读入口
  01-current-state.md | 全部现表及问题证据
  02-target-model.md | 关系、字段语义与状态
  schema/ | 参考DDL、数据字典和查询
  03-transactions-and-queries.md | 提交协议与两库恢复
  04-migration-and-recovery.md | 迁移、备份、回退和保留
  05-validation-and-rollout.md | 实测记录与后续门禁
  validation/ | 可复验的隔离材料
```

本设计包没有改业务源码、真实状态库、模型配置或 Git 分支。
