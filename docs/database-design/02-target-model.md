# 02 · 目标模型与领域边界

> **评审设计，不是现行运行时。** 目标为 memory schema family `cowork-memory` v3、budget family `cowork-memory-budget` v1。当前已集成业务仍为 f61e8b7；本轮未修改它。

完整逐列字典、CHECK、FK、唯一键和索引由参考 DDL 自动生成：[数据字典](schema/data-dictionary.md)、[机器目录](schema/catalog.json)。本文件解释设计选择及无法仅靠 SQL 表达的规则。

## 1. 总体边界

```flow LR
频道注册库 -> 受信频道定位
受信频道定位 -> 任务热库
任务热库 -> 经授权的增量证据
经授权的增量证据 -> 记忆库
记忆库 -> 模型调用协调器
模型调用协调器 -> 用户预算库
模型调用协调器 -> 历史记忆发布
```

- 频道注册库拥有项目绑定；热库拥有侧身份、会话绑定、授权与任务事实。
- 记忆库按频道文件隔离，所有行再按 `side_id` 隔离。跨侧所有权由复合外键防串线，但实际授权仍来自热库当前绑定。
- `side_id`、task ID、commit ledger ID、会话 ID 是跨库逻辑引用，不能对另一个 SQLite 文件建真实外键。不存在的/不可见的引用必须标缺口或拒绝，不能捏造对象。
- 不把热库的 sides/tasks 复制到记忆库当第二个身份或状态机。新 `db_meta.channel_id` 只用于错库检测。
- 用户级预算在双库同机执行，跨频道共享；它只持有调用元数据，不含证据、提示词正文或密钥。

## 2. 通用约定

### 2.1 ID、时间和版本

- 新逻辑 ID 使用宿主生成的有类型前缀 UUID（例如 `rec_…`、`src_…`、`job_…`）；SQL 视为 opaque TEXT。接口验证非空、长度≤128；side/session 上限沿用现有256。验证原型使用短合成 ID，不证明 UUID 生成器实现。
- 新表一律使用受信宿主 UTC Unix 毫秒 INTEGER；不得使用模型给出的 now。历史 ISO 时间迁移时严格解析，非法值隔离，不填当前时间掩盖缺口。
- `binding_generation` 是热库侧绑定代际；stream `generation` 是来源实例代际；job `fence` 是执行代际；record `revision` 是 CAS；content `version` 是不可变正文版本。五者不可互换。
- `schema_version`、`payload_version`、`fingerprint_version` 分别管理库结构、正文格式、身份算法，不能用一个数字代替全部。
- 历史 payload 的 schema 版本未知时，保留但不交给模型、不当成有效事实。

### 2.2 JSON 的边界

列/关联表保存：所有权、实体 ID、版本、外键、状态、时间、计数、游标、幂等键、关系、核验对象与调用归属。

JSON 只保存有版本、边界已知的正文/非关系元数据：脱敏 payload、经历 details、条件、核验依据和批次策略。不得把 job inputs 或版本来源再塞回不受 FK 保护的大 JSON。

`details_json` v1：episode 保存 `role/goal/summary_detail/approach/rationale/failed_attempts/validation/scope_text/next_step`；knowledge 保存说明性元数据，不另存一份重复 content。历史导入允许明确的 `legacyScope/legacyGeneration/legacyVerifiedBy`，不据此自动验真。

`conditions_json` v1 仅允许精确匹配的 `hostKind/hostVersion/repositoryIdentity/configHash`；每个值为有界字符串。无通配、脚本、SQL 或任意谓词；未知字段拒绝。scope 种类与 key 配对后由宿主校验：

| scope_kind | scope_key | 条件 |
|---|---|---|
| side | `this-side` | 可为空；只针对记录所属侧，不授予权限 |
| host | 受信宿主实例/能力版本键 | 必须含 hostKind 与 hostVersion；换宿主/版本不匹配即待复核 |
| repository | 频道内权威仓库键 | 必须含 repositoryIdentity，可加 configHash；只表示适用范围，不意味着跨侧共享 |

旧自由文本 scope 不能自动解析成机器条件。导入用 `legacy-uninterpreted` 标记并保留原文，仍是候选；成为有效事实前需明确范围并生成新版本。

### 2.3 Hash 与指纹

- 新正文 hash：SHA-256(UTF-8 规范 JSON)，对象键按 JavaScript UTF-16 码元序排序、数组顺序保留、字符串不擅自 NFC/大小写归一；禁止 NaN/Infinity/undefined。
- evidence `content_hash` 覆盖完整脱敏 payload；redaction_version 单独存列，并参与去重判断。
- version `content_hash` 覆盖 content、details 与 scope_hash；scope_hash 覆盖 scope_kind、scope_key、conditions。
- job input_hash 覆盖有序 input ID＋证据 hash＋require_current，以及有序 target 的版本/revision/核验序号。验证原型用合成清单演示事务，生产还必须验证这些摘要由受信代码重算。
- `config_hash` 覆盖 runner、provider/model、输出上限、超时、profile 版本和引用的凭据名称；**不包含凭据值**。endpoint 如参与内部摘要，诊断只显示摘要，不返回隐私 URL。
- `request_hash` 覆盖固定提示版本与脱敏输入；预算库不保存原请求。
- v1 来源指纹必须逐字保留原算法 `SHA256(JSON.stringify(['memory-source-v1',canonicalRef]))`，不能套用新 JSON 排序改掉旧值。
- v2 指纹定义为 `SHA256(canonicalJSON(['memory-source-v2',kind,canonical_key]))`；canonical_key 本身是按该 kind 身份字段规范编码的字符串。side 由复合键隔离，不拼进旧 v1 算法。
- topic_key 与 knowledge_kind 在本稿中是建档时稳定分类。更换逻辑主题/知识性质使用显式新记录替代，不让模型反复改写已核验记录的分类。

## 3. 来源链：3 张主表＋兼容屏障键

```er LR
source_streams
  side_id TEXT PK
  stream_id TEXT PK
memory_sources
  side_id TEXT PK
  source_id TEXT PK
  current_revision INTEGER
source_barrier_aliases
  side_id TEXT PK
  source_id TEXT FK -> memory_sources
  fingerprint TEXT
evidence_snapshots
  side_id TEXT PK
  evidence_id TEXT PK
  source_id TEXT FK -> memory_sources
  stream_id TEXT FK -> source_streams
memory_sources 1--* evidence_snapshots: 观察版本
source_streams 1--* evidence_snapshots: 有界增量
memory_sources 1--* source_barrier_aliases: 兼容旧遗忘
```

以上简图仅表示逻辑域，完整关系如下（以 DDL 为准，不将跨库引用画成 FK）：

- `source_streams`：一个来源实例一行；同一 stream_key 同时只能有一个未退休实例。换文件/日志代际先标 gap，核实后 retire 旧实例、创建新 generation，不能原地改身份或回退偏移。
- `memory_sources`：外部来源的稳定身份，不含任务当前状态。current_revision 指向该来源最新观察快照，**最新观察≠当前世界真相**。
- `evidence_snapshots`：不可变脱敏正文、观察时间、redaction 版本和来源区间。没有正文时不得伪造原文；导入可保存明确的 missing-pointer 元数据，不能用于“已核验”结论。
- `source_barrier_aliases`：只增加遗忘匹配范围，不增加可见性。新事件来源必须携带旧 task 指纹覆盖键，避免身份细分后绕过旧墓碑；别名不可删改。

### 3.1 来源身份与流单位

| 来源 | canonical_key / 指纹 | stream position |
|---|---|---|
| 任务原始记录 | v1 taskId，频道由库确定 | task ID 高水位 |
| 任务事件 | v2 `{taskId,eventSeq}`，另保留 v1 task 覆盖键 | 事件 seq |
| 提交观察 | v2 `{ledgerId,commitOid}`，另保留 v1 commitOid 覆盖键 | 新的提交修订事件 seq |
| 有原生 ID 的消息 | v1 `{sessionId,messageId}`；路径只为定位 | 同一日志实例的完整行结束字节 |
| 无原生 ID 的消息 | v2 `{sessionId,streamKey,generation,startByte}`；迁移时补旧 byte-ID 覆盖键 | 完整行结束字节 |
| 文件证据 | v2 `{hostAuthorityId,lexicalPath,startLine?,endLine?}`；内容变化只增加快照版本，路径移动需显式确认别名 | none 或受控文件观察序列 |
| 用户声明 / 核验报告 | 受信宿主分配的 assertion/report ID | none |
| 历史导入 | manifest＋旧表＋旧 ID | none；不伪装成原始日志 |

stream_key 不等于 path：日志使用宿主权威标识＋session＋logicalLogId。source_identity 固定文件实例/连接实例特征；locator_json 可保存路径与原游标冲突值，但路径字符串不授予读权限。

游标采用 `[start,end)`，和证据同事务提交。已消费窗口的重试只回报权威 position，不再写入；该 ACK 表示窗口已消费，不声称重新核验了重发字节。半重叠窗口、身份不符、CAS 不符都拒绝。

### 3.2 提交可变元数据

现有 `handoff_task_commits` 的 rowid 只覆盖插入，不覆盖重新归属或 superseded 更新。目标选择**热库追加修订事件**，而非永久全表轮询：

- 将来增加 `handoff_commit_change_events`：seq、ledger_id、side_id、change_kind、脱敏前元数据 snapshot、recorded_at。
- after INSERT / 相关字段实际变化的 UPDATE 同一热库事务追加事件；不追加 handoff_resume_events。
- 更新源表的旧值必须产生可审计事件；覆盖字段至少 task_id、workspace_id、delivery_id、source_kind、is_superseded 和可变元数据。
- 升级时每个现存 ledger 行产生明确标注 `initial_snapshot` 的观察事件，不伪称新 Git commit，也不复制 Git 对象本体。
- 读取按 `side_id,seq` 有界分页，并核验事件快照所属任务的参与权限。记忆库 position 只在证据成功后前移。
- 本轮只设计该扩展契约，不增加热库 DDL 或触发器到业务源码。

## 4. 内容链：逻辑记录、版本、来源、核验各自独立

```er LR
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
  evidence_id TEXT
memory_verifications
  verification_seq INTEGER PK
  record_id TEXT FK -> memory_records
  version INTEGER
memory_records 1--* memory_versions: 不可变内容
memory_versions 1--* memory_provenance: 证据依赖
memory_versions 1--* memory_verifications: 精确版本核验
```

图中省略了复合键的连线细节；实际 FK 全部包含 side_id 和必要的 version。

### 4.1 为什么统一 records，但不统一业务语义

- records 只统一稳定 ID、生命周期和当前版本指针，避免 episode/note 各复制一套版本、核验、遗忘基础设施。
- `record_type` 保留 episode 与 knowledge；knowledge_kind 包括 fact/rule/role/decision/procedure/pitfall/checkpoint，不把旧 role/checkpoint 暗中提升成事实。
- `topic_key` 非唯一，可为空。它用于找到同题候选和矛盾，不让模型主题匹配决定数据库覆盖。
- `note` 仍可作为兼容工具名。新返回值须包含 recordId/version；旧 noteId/episodeId 通过 legacy_record_ids 解析到**确切历史版本**，不能偷偷改为最新内容。
- `superseded_by` 表示另一条逻辑记录替代本记录；同一记录的内容修订使用版本号。两种关系不能混为一谈。

### 4.2 发布内容版本

记录先在事务内创建 draft，写 version 和 provenance，最后 CAS 更新 current_version 并激活。对外查询不返回 draft；提交前应用检查无遗留 draft。本轮不把所有领域状态机都做成全事件溯源。

已发布版本和来源边不可更新、追加或删除。旧证据快照保留；新内容总是新版本。父记忆边必须引用已发布同侧版本，因此新版本不能互相构成未完成循环。

`memory_provenance` 每行恰好指向一个外部 evidence 或一个内部 parent version。它保存显式引用；`memory_effective_provenance` 再合入 origin_job 的全部输入和父版本，形成完整的隐式 context 依赖，不为每个输出复制输入正文或整套关系行。

require_current=0 是历史快照，1 要求发布/使用时仍为当前观察或当前版本。自身更新引用前一版本时是历史 context，不要求前一版本仍为 current。无论是否要求当前，都不能绕过遗忘。

普通读取只显示 lifecycle=active 且所属模型作业已 succeeded 的版本。发布后遗忘任何未被模型显式引用的输入，也会通过完整依赖屏障隐藏结果。核验作业的有效性还检查其全部输入和目标，不能仅检查报告本身。

### 4.3 核验与适用性

```state LR
[*] -> 候选
候选 -> 已核验: 受信证据检查
已核验 -> 待复核: 内容或依赖或环境变化
候选 -> 冲突: 出现矛盾证据
已核验 -> 冲突: 新证据否定原结论
冲突 -> 已核验: 明确复核并追加结论
待复核 -> 已核验: 重新检查
```

核验表另支持 rejected：明确不认可该版本；内容仍可供历史调查，不能作为事实注入。无核验行就是 candidate。

- 核验必须绑定 version、scope_hash、proof evidence、核验方法/执行者/时间和 basis_json。
- verified 的 proof 来源必须是受信 assertion 或 verification_report；仅满足这个 SQL 类型约束不等于报告可信。宿主必须校验报告由谁、通过何种授权检查生成。
- basis_json 记录所有依赖 pin、依赖摘要、核验环境和方法版本；它不接收模型自报“通过”的布尔值。
- `memory_current_versions` 仅给出当前可见版本与**声明的核验结果**。读取“有效事实”仍需检查时间、条件、核验依据可用性、输入 freshness 和依赖摘要。旧核验不会因版本头变更而自动继承。
- `require_current` 依赖的祖先适用范围和有效期应纳入核验范围/期限交集；依据过期不能因顶层记录没改而继续当真。历史 context 边不继承父记录权威。
- 证据或环境变化优先即时按有效性检查降级，后台可追加 stale 记录便于解释；不依赖后台扫完才阻止错误注入。
- 验证原型覆盖根范围、证据/版本变化和依赖摘要；真实宿主能力证明、所有复杂条件组合及大规模依赖闭包性能仍是后续实现门禁。

## 5. 运行链：job ≠ attempt ≠ call ≠ publication

| 表 | 必要性 |
|---|---|
| memory_jobs | 不可变批次策略与清单摘要；当前调度/租约状态 |
| memory_job_inputs | 有序证据 ID；不用第二份正文 BLOB |
| memory_job_targets | 精确目标的 version/revision/最新核验序号；代替粗粒度全侧 revision |
| memory_attempts | 每次领取的 owner/fence/时间/结果 |
| memory_calls | 本次尝试的第几次模型请求、profile/config hash 与跨库 call_id |
| memory_publications | 一个 job 一次成功发布的摘要及输出计数 |

每侧最多一个 running job，SQLite 部分唯一索引兜底。重领先终止过期尝试，再递增 fence；旧执行者即使拿到模型结果也无权发布。

job 生命周期：draft→queued→running→succeeded；running 可进入 retry/failed/cancelled/quarantined；retry→running。终态不复活，明确重试另建 retry_of_job_id。quarantined 需要修复并重新验证清单后才能排队。

`legacy_done` 是历史已完成状态，不能给它补造模型调用或发布回执。`legacy_attempts` 只保留旧计数。

尝试上限按发生过发送或发送不确定的 attempt 计数；单纯领取/预算拒绝不消耗模型失败次数，但 fence 仍递增。fallback 在同一 attempt 内增加 call ordinal，每次都单独占用户预算。

input_hash/policy_hash 冻结的是批次与发布规则。用户模型配置在调用时读取，并冻结到 call 的 config_hash/profile，未配置时不创建模型调用。不是永远把“unconfigured”写死在批次里。

## 6. 预算链：一行预约到结算，日总量是视图

- `model_call_ledger` 是单次调用事实与预约主表，call_id 全局唯一；同 call_id 不得改频道/侧/作业/attempt/profile/内容摘要/额度。
- `daily_budget_usage` 是从账本和旧余额计算的视图，不是独立可覆盖计数。
- 预约的 UTC 日期是额度归属日，跨午夜不移动原调用。它不是供应商账单日期。
- unknown 仍按预约上界计费，不能因租约到期就退款；真实用量缺失保留 NULL。
- 实际报告用量超过预约时记录超额并阻止后续超预算准入，不能将其截成预约数掩盖问题。
- 仅能够证明尚未进入持久 dispatch 意图的预约可取消。预算状态 reserved 不代表模型已收到请求；dispatching 也只代表准备发送，不证明送达。
- 并发槽约束本机协调的在途请求。供应商在客户端超时后仍执行的行为不能由本机 SQLite 保证终止。

## 7. 遗忘与接班

- memory_tombstones 保存外部 source 指纹，或内部 record/版本目标；不要求每个旧外部来源都存在目标行。
- source_barrier_aliases 的旧覆盖键确保升级后防重学范围不缩窄。旧 task 墓碑可能很宽，不能为了“更精确”私自缩小。
- `memory_blocked_versions` 按来源和父版本递归阻止派生内容进入普通检索/接班；受控历史诊断需显式权限与 includeInactive。
- 遗忘将自己和来源闭包落墓碑，再改变 lifecycle，同事务提交。队列保留审计，但消费和发布都会再检查；不删除正文、不宣传为物理擦除。
- memory_injections 保留三元组唯一键；回执表示服务器构造并提交了结果，不保证客户端实际读到。响应丢失用主动 brief 恢复，不自动重发同绑定。

## 8. 数据库守卫与宿主责任

| SQL 承担 | 宿主必须承担 |
|---|---|
| STRICT、CHECK、同侧复合 FK、唯一索引 | 身份认证、热库可见性、合法会话与宿主来源 |
| 不可变版本/来源、状态转换与 fence | 当前时间、范围解析、完整 payload 格式和字节预算 |
| 同事务游标/证据、发布回执及输出计数 | 内容 hash 重算、输出引用允许集、可信工具报告 |
| 来源墓碑及兼容覆盖键 | 指纹规范化、旧引用映射与异常隔离 |
| 调用 ID 唯一、账本状态与生成计费列 | 两库握手、发送前 deadline/owner 校验、未知结果对账 |

参考视图是正确性规格，不是对百万条历史的性能承诺。生产实现需以 side 与当前候选集为递归入口、限制依赖遍历并测量计划；不能把“查询 LIMIT”误当作整个闭包运算有界。

## 9. 新表规模与不做的扩展

memory 19 表（含2个治理表）、budget 4表（含2个治理表）。比当前数量多，但新增实体各有独立身份/不变性/事务角色；不追求表越少越好，也不建通用可执行规则引擎。

首版不做：向量召回、跨侧知识共享、全项目 Dreamer、主上下文接管、自动写项目规则、任意实体图谱、生产滚动零停机承诺。

保留和替代表逐一见 01；所有列定义和索引真实出处见生成字典。下一份文档给出可执行查询和各事务的提交边界。
