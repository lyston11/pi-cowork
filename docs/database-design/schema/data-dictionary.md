# 目标数据字典（由参考 DDL 生成）

设计稿；禁止直接用于生产迁移。字段意义、约束和索引均随 DDL 校验。业务事务/授权条件还必须遵守 02/03 文档。

## memory.sql

DDL SHA-256：`e4156bc3e68a61e3e92c67a65c73b170c55de4395921dc52673eb118d0010f68`。

### db_meta

每库身份、版本、兼容围栏与导入清单。不是侧身份的第二份真相。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| singleton | INTEGER | PK 1 | — | 仅允许值 1 的库元数据行 |
| family | TEXT | NOT NULL | — | 数据库类型标识；防止把别的 SQLite 当本库 |
| store_id | TEXT | NOT NULL | — | 实际数据库实例标识，恢复后用来发现错库/错误备份组合 |
| channel_id | TEXT | NOT NULL | — | 频道稳定标识；跨库仅逻辑引用，不能代替受信绑定 |
| import_manifest_hash | TEXT | NULL 可用 | — | 旧数据库导入清单摘要；与 schema 迁移 checksum 分离 |
| schema_version | INTEGER | NOT NULL | — | 该 family 的目标结构版本 |
| min_reader | INTEGER | NOT NULL | — | 最低允许读版本；普通查询不自动迁移 |
| min_writer | INTEGER | NOT NULL | — | 最低允许写版本 |
| mode | TEXT | NOT NULL | — | migrating / ready / read_only；新客户端必须先检查 |
| created_at_ms | INTEGER | NOT NULL | — | 创建 UTC 毫秒；不可用于替代单调执行 fence |

CHECK 条件：
- `singleton = 1`
- `family = 'cowork-memory'`
- `length(store_id) BETWEEN 1 AND 128`
- `length(channel_id) BETWEEN 1 AND 128`
- `import_manifest_hash IS NULL OR (length(import_manifest_hash)=64 AND import_manifest_hash NOT GLOB '*[^0-9a-f]*')`
- `schema_version = 3`
- `min_reader = 3`
- `min_writer = 3`
- `mode IN ('migrating','ready','read_only')`
- `created_at_ms >= 0`

### evidence_snapshots

不可变、已脱敏证据；只在确有新观察内容时增加版本。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| side_id | TEXT | PK 1 | — | 服务端从热库认证得到的长期侧 ID；内部 FK 总是包含它 |
| evidence_id | TEXT | PK 2 | — | 本侧不可变证据快照 ID |
| source_id | TEXT | NOT NULL | — | 稳定的外部来源逻辑 ID |
| source_revision | INTEGER | NOT NULL | — | 同一来源的不可变观察版本 |
| task_id | INTEGER | NULL 可用 | — | 该快照关联的热库任务 ID；只作经授权验证的逻辑引用，缺失时为 NULL |
| stream_id | TEXT | NULL 可用 | — | 来源流一个实例的 ID |
| start_position | INTEGER | NULL 可用 | — | 该证据覆盖的流起始位置（半开区间） |
| end_position | INTEGER | NULL 可用 | — | 该证据覆盖的流结束位置（半开区间） |
| payload_version | INTEGER | NOT NULL | — | 载荷格式版本，与库 schema version 分离 |
| redaction_version | INTEGER | NOT NULL | — | 证据脱敏规则版本 |
| payload_json | TEXT | NOT NULL | — | 已脱敏证据快照；schema 标记在 payload_version |
| content_hash | TEXT | NOT NULL | — | 规范快照或内容版本的内容摘要，算法见目标模型 |
| observed_at_ms | INTEGER | NOT NULL | — | 证据观察时刻 |

外键（同 ID 表示复合 FK）：
- 0.0: `side_id` → `source_streams.side_id`；update=NO ACTION，delete=NO ACTION。
- 0.1: `stream_id` → `source_streams.stream_id`；update=NO ACTION，delete=NO ACTION。
- 1.0: `side_id` → `memory_sources.side_id`；update=NO ACTION，delete=NO ACTION。
- 1.1: `source_id` → `memory_sources.source_id`；update=NO ACTION，delete=NO ACTION。

CHECK 条件：
- `source_revision >= 1`
- `task_id>=1`
- `payload_version = 1`
- `redaction_version >= 1`
- `json_valid(payload_json) AND json_type(payload_json)='object' AND length(CAST(payload_json AS BLOB))<=65536`
- `length(content_hash)=64 AND content_hash NOT GLOB '*[^0-9a-f]*'`
- `observed_at_ms >= 0`
- `(stream_id IS NULL AND start_position IS NULL AND end_position IS NULL) OR         (stream_id IS NOT NULL AND start_position IS NOT NULL AND end_position IS NOT NULL AND start_position>=0 AND end_position>=start_position)`

索引 / 唯一约束：
- `evidence_task_lookup`：部分索引；(side_id, task_id, evidence_id)；`CREATE INDEX evidence_task_lookup ON evidence_snapshots(side_id,task_id,evidence_id) WHERE task_id IS NOT NULL`。
- `evidence_stream_range`：(side_id, stream_id, end_position, evidence_id)；`CREATE INDEX evidence_stream_range ON evidence_snapshots(side_id,stream_id,end_position,evidence_id)`。
- `sqlite_autoindex_evidence_snapshots_2`：UNIQUE；(side_id, source_id, source_revision)。
- `sqlite_autoindex_evidence_snapshots_1`：UNIQUE；(side_id, evidence_id)。

触发器：`evidence_no_delete`、`evidence_no_update`、`evidence_replay_barrier`。完整守卫 SQL 见对应 DDL。

### legacy_record_ids

旧 ID 到新逻辑 ID/确切版本的永久解释，防旧链接失效。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| side_id | TEXT | PK 1 | — | 服务端从热库认证得到的长期侧 ID；内部 FK 总是包含它 |
| legacy_kind | TEXT | PK 2 | — | 旧工具的记录类型，用于无歧义别名解析 |
| legacy_id | TEXT | PK 3 | — | 旧 episode/note 的不可变 ID |
| record_id | TEXT | NOT NULL | — | 稳定逻辑记忆 ID，不随新版本变化 |
| version | INTEGER | NOT NULL | — | 本表的内容版本或迁移版本，见所在表职责 |

外键（同 ID 表示复合 FK）：
- 0.0: `side_id` → `memory_versions.side_id`；update=NO ACTION，delete=NO ACTION。
- 0.1: `record_id` → `memory_versions.record_id`；update=NO ACTION，delete=NO ACTION。
- 0.2: `version` → `memory_versions.version`；update=NO ACTION，delete=NO ACTION。

CHECK 条件：
- `legacy_kind IN ('episode','note')`

索引 / 唯一约束：
- `sqlite_autoindex_legacy_record_ids_1`：UNIQUE；(side_id, legacy_kind, legacy_id)。

触发器：`aliases_no_delete`、`aliases_no_update`。完整守卫 SQL 见对应 DDL。

### memory_attempts

每次领取及其 fence 的独立审计。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| side_id | TEXT | PK 1 | — | 服务端从热库认证得到的长期侧 ID；内部 FK 总是包含它 |
| attempt_id | TEXT | PK 2 | — | 本次执行尝试 ID；一个 job 可以有多个尝试 |
| job_id | TEXT | NOT NULL | — | 本侧后台作业 ID |
| fence | INTEGER | NOT NULL | — | 每次成功领取单调递增的执行代际，不回收/复用 |
| session_id | TEXT | NOT NULL | — | 来源、执行尝试或接班会话；身份仍由热库验证 |
| binding_generation | INTEGER | NOT NULL | — | 来自热库的绑定代际；与 session 共同决定一次性接班 |
| owner | TEXT | NOT NULL | — | 执行尝试开始时的持有者，审计值不变 |
| state | TEXT | NOT NULL | — | 当前运行状态；准确枚举与转换见本表 CHECK/触发器及事务文档 |
| started_at_ms | INTEGER | NOT NULL | — | 尝试开始时刻 |
| ended_at_ms | INTEGER | NULL 可用 | — | 尝试终态时间 |
| error_code | TEXT | NULL 可用 | — | 有界枚举错误码，不保存原始异常/密钥/HTTP 响应体 |

外键（同 ID 表示复合 FK）：
- 0.0: `side_id` → `memory_jobs.side_id`；update=NO ACTION，delete=NO ACTION。
- 0.1: `job_id` → `memory_jobs.job_id`；update=NO ACTION，delete=NO ACTION。

CHECK 条件：
- `fence>=1`
- `binding_generation>=1`
- `state IN ('running','succeeded','failed','expired','unknown','cancelled')`
- `started_at_ms>=0`
- `(state='running' AND ended_at_ms IS NULL) OR (state<>'running' AND ended_at_ms IS NOT NULL AND ended_at_ms>=started_at_ms)`

索引 / 唯一约束：
- `attempts_one_running_job`：UNIQUE；部分索引；(side_id, job_id)；`CREATE UNIQUE INDEX attempts_one_running_job ON memory_attempts(side_id,job_id) WHERE state='running'`。
- `sqlite_autoindex_memory_attempts_3`：UNIQUE；(side_id, job_id, fence, attempt_id)。
- `sqlite_autoindex_memory_attempts_2`：UNIQUE；(side_id, job_id, fence)。
- `sqlite_autoindex_memory_attempts_1`：UNIQUE；(side_id, attempt_id)。

触发器：`attempts_initial`、`attempts_no_delete`、`attempts_update`。完整守卫 SQL 见对应 DDL。

### memory_calls

每次模型请求的运行状态和已知用量持久回执；准入与预算总账仍在预算库。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| side_id | TEXT | PK 1 | — | 服务端从热库认证得到的长期侧 ID；内部 FK 总是包含它 |
| call_id | TEXT | PK 2 | — | 跨记忆库/预算库共享的全局唯一调用 ID；重试对账不能另造 ID |
| attempt_id | TEXT | NOT NULL | — | 本次执行尝试 ID；一个 job 可以有多个尝试 |
| ordinal | INTEGER | NOT NULL | — | 一个执行尝试内的模型调用序号，从 1 开始；fallback 单独占一行 |
| profile_id | TEXT | NOT NULL | — | 该次调用实际选择的用户 profile；不借用主 Agent 隐式模型 |
| config_hash | TEXT | NOT NULL | — | 去除密钥后的该次模型配置快照摘要 |
| actual_input_tokens | INTEGER | NULL 可用 | — | 供应商/CLI 实际报告的输入用量；未知保持 NULL，不填 0 |
| actual_output_tokens | INTEGER | NULL 可用 | — | 实际报告的输出用量；未知保持 NULL |
| usage_source | TEXT | NOT NULL | 'unknown' | 实际用量来源 unknown/provider/cli |
| error_code | TEXT | NULL 可用 | — | 有界枚举错误码，不保存原始异常/密钥/HTTP 响应体 |
| state | TEXT | NOT NULL | — | 当前运行状态；准确枚举与转换见本表 CHECK/触发器及事务文档 |
| request_deadline_ms | INTEGER | NOT NULL | — | 此次调用的绝对截止时间；重试不能延长原调用 |
| created_at_ms | INTEGER | NOT NULL | — | 创建 UTC 毫秒；不可用于替代单调执行 fence |
| completed_at_ms | INTEGER | NULL 可用 | — | 调用终态首次/对账完成时间，见状态协议 |

外键（同 ID 表示复合 FK）：
- 0.0: `side_id` → `memory_attempts.side_id`；update=NO ACTION，delete=NO ACTION。
- 0.1: `attempt_id` → `memory_attempts.attempt_id`；update=NO ACTION，delete=NO ACTION。

CHECK 条件：
- `ordinal>=1`
- `length(config_hash)=64 AND config_hash NOT GLOB '*[^0-9a-f]*'`
- `actual_input_tokens>=0`
- `actual_output_tokens>=0`
- `usage_source IN ('unknown','provider','cli')`
- `state IN ('planned','reserved','dispatching','succeeded','failed','unknown','cancelled')`
- `created_at_ms>=0`
- `request_deadline_ms>created_at_ms`
- `(usage_source='unknown' AND actual_input_tokens IS NULL AND actual_output_tokens IS NULL) OR     (usage_source<>'unknown' AND (actual_input_tokens IS NOT NULL OR actual_output_tokens IS NOT NULL))`
- `state NOT IN ('planned','reserved','dispatching','cancelled') OR usage_source='unknown'`
- `(state IN ('planned','reserved','dispatching') AND completed_at_ms IS NULL) OR         (state IN ('succeeded','failed','unknown','cancelled') AND completed_at_ms IS NOT NULL AND completed_at_ms>=created_at_ms)`

索引 / 唯一约束：
- `calls_attempt`：(side_id, attempt_id, state, ordinal)；`CREATE INDEX calls_attempt ON memory_calls(side_id,attempt_id,state,ordinal)`。
- `sqlite_autoindex_memory_calls_3`：UNIQUE；(side_id, attempt_id, ordinal)。
- `sqlite_autoindex_memory_calls_2`：UNIQUE；(call_id)。
- `sqlite_autoindex_memory_calls_1`：UNIQUE；(side_id, call_id)。

触发器：`calls_initial`、`calls_no_delete`、`calls_update`。完整守卫 SQL 见对应 DDL。

### memory_injections

严格按侧＋绑定代际＋会话的一次性接班回执。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| side_id | TEXT | PK 1 | — | 服务端从热库认证得到的长期侧 ID；内部 FK 总是包含它 |
| binding_generation | INTEGER | PK 2 | — | 来自热库的绑定代际；与 session 共同决定一次性接班 |
| session_id | TEXT | PK 3 | — | 来源、执行尝试或接班会话；身份仍由热库验证 |
| snapshot_hash | TEXT | NOT NULL | — | 接班包完整序列化结果摘要，不是回执去重键 |
| injected_at_ms | INTEGER | NOT NULL | — | 服务器构造接班结果并占据回执的时间，不是客户端阅读确认 |

CHECK 条件：
- `binding_generation>=0`
- `length(snapshot_hash)=64 AND snapshot_hash NOT GLOB '*[^0-9a-f]*'`
- `injected_at_ms>=0`

索引 / 唯一约束：
- `sqlite_autoindex_memory_injections_1`：UNIQUE；(side_id, binding_generation, session_id)。

触发器：`injections_no_delete`、`injections_no_update`。完整守卫 SQL 见对应 DDL。

### memory_job_inputs

输入快照的有序不可变清单，不复制正文。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| side_id | TEXT | PK 1 | — | 服务端从热库认证得到的长期侧 ID；内部 FK 总是包含它 |
| job_id | TEXT | PK 2 | — | 本侧后台作业 ID |
| input_index | INTEGER | PK 3 | — | 输入清单内稳定序号，从 0 开始 |
| evidence_id | TEXT | NOT NULL | — | 本侧不可变证据快照 ID |
| require_current | INTEGER | NOT NULL | — | 1=依赖最新观察/当前版本；0=历史快照引用，仍受遗忘屏障约束 |

外键（同 ID 表示复合 FK）：
- 0.0: `side_id` → `evidence_snapshots.side_id`；update=NO ACTION，delete=NO ACTION。
- 0.1: `evidence_id` → `evidence_snapshots.evidence_id`；update=NO ACTION，delete=NO ACTION。
- 1.0: `side_id` → `memory_jobs.side_id`；update=NO ACTION，delete=NO ACTION。
- 1.1: `job_id` → `memory_jobs.job_id`；update=NO ACTION，delete=NO ACTION。

CHECK 条件：
- `input_index>=0`
- `require_current IN (0,1)`

索引 / 唯一约束：
- `job_inputs_reverse`：(side_id, evidence_id, job_id)；`CREATE INDEX job_inputs_reverse ON memory_job_inputs(side_id,evidence_id,job_id)`。
- `sqlite_autoindex_memory_job_inputs_2`：UNIQUE；(side_id, job_id, evidence_id)。
- `sqlite_autoindex_memory_job_inputs_1`：UNIQUE；(side_id, job_id, input_index)。

触发器：`inputs_insert`、`inputs_no_delete`、`inputs_no_update`。完整守卫 SQL 见对应 DDL。

### memory_job_targets

目标内容/记录/核验状态的 CAS 前置条件。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| side_id | TEXT | PK 1 | — | 服务端从热库认证得到的长期侧 ID；内部 FK 总是包含它 |
| job_id | TEXT | PK 2 | — | 本侧后台作业 ID |
| record_id | TEXT | PK 3 | — | 稳定逻辑记忆 ID，不随新版本变化 |
| expected_version | INTEGER | NOT NULL | — | 冻结目标内容版本 |
| expected_revision | INTEGER | NOT NULL | — | 发布目标记录的 CAS revision |
| expected_verification_seq | INTEGER | NOT NULL | — | 冻结目标版本时最新核验序号，0 表示无记录 |

外键（同 ID 表示复合 FK）：
- 0.0: `side_id` → `memory_versions.side_id`；update=NO ACTION，delete=NO ACTION。
- 0.1: `record_id` → `memory_versions.record_id`；update=NO ACTION，delete=NO ACTION。
- 0.2: `expected_version` → `memory_versions.version`；update=NO ACTION，delete=NO ACTION。
- 1.0: `side_id` → `memory_jobs.side_id`；update=NO ACTION，delete=NO ACTION。
- 1.1: `job_id` → `memory_jobs.job_id`；update=NO ACTION，delete=NO ACTION。

CHECK 条件：
- `expected_revision>=0`
- `expected_verification_seq>=0`

索引 / 唯一约束：
- `sqlite_autoindex_memory_job_targets_1`：UNIQUE；(side_id, job_id, record_id)。

触发器：`targets_insert`、`targets_no_delete`、`targets_no_update`。完整守卫 SQL 见对应 DDL。

### memory_jobs

冻结输入策略与可变调度状态。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| side_id | TEXT | PK 1 | — | 服务端从热库认证得到的长期侧 ID；内部 FK 总是包含它 |
| job_id | TEXT | PK 2 | — | 本侧后台作业 ID |
| kind | TEXT | NOT NULL | — | 来源或作业类型；准确枚举以该表 CHECK 为准 |
| idempotency_key | TEXT | NOT NULL | — | 同侧作业去重键；同键不同清单必须报冲突 |
| retry_of_job_id | TEXT | NULL 可用 | — | 手动重试来源作业；不复活原终态和旧租约 |
| state | TEXT | NOT NULL | — | 当前运行状态；准确枚举与转换见本表 CHECK/触发器及事务文档 |
| input_hash | TEXT | NOT NULL | — | 冻结输入/目标清单摘要，不含正文副本 |
| policy_json | TEXT | NOT NULL | — | 冻结的批次/发布规则；非实时用户模型配置，不含端点密钥 |
| policy_hash | TEXT | NOT NULL | — | 批次生成/发布规则摘要 |
| next_attempt_at_ms | INTEGER | NOT NULL | — | 下一次可领取时间，非模型调用保证时间 |
| max_attempts | INTEGER | NOT NULL | — | 作业固定尝试上限；显式重试另建 retry_of 作业 |
| legacy_attempts | INTEGER | NOT NULL | 0 | 旧库已知累计次数，不能展开成虚构 attempt 行 |
| legacy_state | TEXT | NULL 可用 | — | 旧作业状态原值；导入后不得改写 |
| fence | INTEGER | NOT NULL | 0 | 每次成功领取单调递增的执行代际，不回收/复用 |
| lease_owner | TEXT | NULL 可用 | — | 当前 Worker 随机持有者 ID |
| lease_until_ms | INTEGER | NULL 可用 | — | 当前作业租约到期时间；不能仅凭 owner 判定可发布 |
| error_code | TEXT | NULL 可用 | — | 有界枚举错误码，不保存原始异常/密钥/HTTP 响应体 |
| created_at_ms | INTEGER | NOT NULL | — | 创建 UTC 毫秒；不可用于替代单调执行 fence |
| updated_at_ms | INTEGER | NOT NULL | — | 运行行最近更新时刻 |

外键（同 ID 表示复合 FK）：
- 0.0: `side_id` → `memory_jobs.side_id`；update=NO ACTION，delete=NO ACTION。
- 0.1: `retry_of_job_id` → `memory_jobs.job_id`；update=NO ACTION，delete=NO ACTION。

CHECK 条件：
- `kind IN ('compress','verify')`
- `state IN ('draft','queued','running','retry','succeeded','failed','cancelled','quarantined','legacy_done')`
- `length(input_hash)=64 AND input_hash NOT GLOB '*[^0-9a-f]*'`
- `json_valid(policy_json) AND json_type(policy_json)='object'`
- `length(policy_hash)=64 AND policy_hash NOT GLOB '*[^0-9a-f]*'`
- `next_attempt_at_ms>=0`
- `max_attempts BETWEEN 1 AND 100`
- `legacy_attempts>=0`
- `legacy_state IN ('pending','running','failed','done')`
- `fence>=0`
- `created_at_ms>=0`
- `updated_at_ms>=created_at_ms`
- `retry_of_job_id IS NULL OR retry_of_job_id<>job_id`
- `state<>'legacy_done' OR legacy_state='done'`
- `(state='running' AND lease_owner IS NOT NULL AND lease_until_ms IS NOT NULL AND lease_until_ms>updated_at_ms) OR         (state<>'running' AND lease_owner IS NULL AND lease_until_ms IS NULL)`

索引 / 唯一约束：
- `jobs_due`：(side_id, state, next_attempt_at_ms, created_at_ms, job_id)；`CREATE INDEX jobs_due ON memory_jobs(side_id,state,next_attempt_at_ms,created_at_ms,job_id)`。
- `jobs_one_running_side`：UNIQUE；部分索引；(side_id)；`CREATE UNIQUE INDEX jobs_one_running_side ON memory_jobs(side_id) WHERE state='running'`。
- `sqlite_autoindex_memory_jobs_2`：UNIQUE；(side_id, idempotency_key)。
- `sqlite_autoindex_memory_jobs_1`：UNIQUE；(side_id, job_id)。

触发器：`jobs_initial`、`jobs_no_delete`、`jobs_update`。完整守卫 SQL 见对应 DDL。

### memory_provenance

内容版本到证据或已发布父版本的关系。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| side_id | TEXT | PK 1 | — | 服务端从热库认证得到的长期侧 ID；内部 FK 总是包含它 |
| record_id | TEXT | PK 2 | — | 稳定逻辑记忆 ID，不随新版本变化 |
| version | INTEGER | PK 3 | — | 本表的内容版本或迁移版本，见所在表职责 |
| edge_id | TEXT | PK 4 | — | 某内容版本内的来源关系 ID |
| evidence_id | TEXT | NULL 可用 | — | 本侧不可变证据快照 ID |
| parent_record_id | TEXT | NULL 可用 | — | 作为证据的同侧记忆逻辑 ID |
| parent_version | INTEGER | NULL 可用 | — | 依赖的确切历史版本，不能只引用当前指针 |
| edge_kind | TEXT | NOT NULL | — | supports / context / contradicts；引用作用不等于真实性 |
| require_current | INTEGER | NOT NULL | — | 1=依赖最新观察/当前版本；0=历史快照引用，仍受遗忘屏障约束 |

外键（同 ID 表示复合 FK）：
- 0.0: `side_id` → `memory_versions.side_id`；update=NO ACTION，delete=NO ACTION。
- 0.1: `parent_record_id` → `memory_versions.record_id`；update=NO ACTION，delete=NO ACTION。
- 0.2: `parent_version` → `memory_versions.version`；update=NO ACTION，delete=NO ACTION。
- 1.0: `side_id` → `evidence_snapshots.side_id`；update=NO ACTION，delete=NO ACTION。
- 1.1: `evidence_id` → `evidence_snapshots.evidence_id`；update=NO ACTION，delete=NO ACTION。
- 2.0: `side_id` → `memory_versions.side_id`；update=NO ACTION，delete=NO ACTION。
- 2.1: `record_id` → `memory_versions.record_id`；update=NO ACTION，delete=NO ACTION。
- 2.2: `version` → `memory_versions.version`；update=NO ACTION，delete=NO ACTION。

CHECK 条件：
- `edge_kind IN ('supports','context','contradicts')`
- `require_current IN (0,1)`
- `(evidence_id IS NOT NULL AND parent_record_id IS NULL AND parent_version IS NULL) OR         (evidence_id IS NULL AND parent_record_id IS NOT NULL AND parent_version IS NOT NULL)`
- `parent_record_id IS NULL OR parent_record_id<>record_id OR parent_version<>version`

索引 / 唯一约束：
- `provenance_parent_reverse`：(side_id, parent_record_id, parent_version, record_id, version)；`CREATE INDEX provenance_parent_reverse ON memory_provenance(side_id,parent_record_id,parent_version,record_id,version)`。
- `provenance_evidence_reverse`：(side_id, evidence_id, record_id, version)；`CREATE INDEX provenance_evidence_reverse ON memory_provenance(side_id,evidence_id,record_id,version)`。
- `provenance_parent_unique`：UNIQUE；部分索引；(side_id, record_id, version, parent_record_id, parent_version)；`CREATE UNIQUE INDEX provenance_parent_unique ON memory_provenance(side_id,record_id,version,parent_record_id,parent_version) WHERE parent_record_id IS NOT NULL`。
- `provenance_evidence_unique`：UNIQUE；部分索引；(side_id, record_id, version, evidence_id)；`CREATE UNIQUE INDEX provenance_evidence_unique ON memory_provenance(side_id,record_id,version,evidence_id) WHERE evidence_id IS NOT NULL`。
- `sqlite_autoindex_memory_provenance_1`：UNIQUE；(side_id, record_id, version, edge_id)。

触发器：`provenance_insert`、`provenance_no_delete`、`provenance_no_update`。完整守卫 SQL 见对应 DDL。

### memory_publications

一次作业发布的幂等回执，和输出/终态同事务。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| side_id | TEXT | PK 1 | — | 服务端从热库认证得到的长期侧 ID；内部 FK 总是包含它 |
| job_id | TEXT | PK 2 | — | 本侧后台作业 ID |
| fence | INTEGER | NOT NULL | — | 每次成功领取单调递增的执行代际，不回收/复用 |
| attempt_id | TEXT | NOT NULL | — | 本次执行尝试 ID；一个 job 可以有多个尝试 |
| call_id | TEXT | NOT NULL | — | 跨记忆库/预算库共享的全局唯一调用 ID；重试对账不能另造 ID |
| output_hash | TEXT | NOT NULL | — | 规范解析输出摘要；同作业不同摘要不可作为幂等重试 |
| version_count | INTEGER | NOT NULL | — | 本次发布应包含的内容版本数 |
| verification_count | INTEGER | NOT NULL | — | 本次发布应包含的核验记录数 |
| published_at_ms | INTEGER | NOT NULL | — | 受信宿主写入发布事务的时刻 |

外键（同 ID 表示复合 FK）：
- 0.0: `side_id` → `memory_calls.side_id`；update=NO ACTION，delete=NO ACTION。
- 0.1: `call_id` → `memory_calls.call_id`；update=NO ACTION，delete=NO ACTION。
- 1.0: `side_id` → `memory_attempts.side_id`；update=NO ACTION，delete=NO ACTION。
- 1.1: `job_id` → `memory_attempts.job_id`；update=NO ACTION，delete=NO ACTION。
- 1.2: `fence` → `memory_attempts.fence`；update=NO ACTION，delete=NO ACTION。
- 1.3: `attempt_id` → `memory_attempts.attempt_id`；update=NO ACTION，delete=NO ACTION。

CHECK 条件：
- `length(output_hash)=64 AND output_hash NOT GLOB '*[^0-9a-f]*'`
- `version_count>=0`
- `verification_count>=0`
- `published_at_ms>=0`
- `version_count+verification_count>0`

索引 / 唯一约束：
- `sqlite_autoindex_memory_publications_1`：UNIQUE；(side_id, job_id)。

触发器：`publication_validate`、`publications_no_delete`、`publications_no_update`。完整守卫 SQL 见对应 DDL。

### memory_records

经历/知识的稳定身份和生命周期。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| side_id | TEXT | PK 1 | — | 服务端从热库认证得到的长期侧 ID；内部 FK 总是包含它 |
| record_id | TEXT | PK 2 | — | 稳定逻辑记忆 ID，不随新版本变化 |
| record_type | TEXT | NOT NULL | — | episode 或 knowledge；不另造同义 note/fact 表 |
| knowledge_kind | TEXT | NULL 可用 | — | 事实、规则、角色、决定、方法、教训、检查点；episode 必须为空 |
| topic_key | TEXT | NULL 可用 | — | 可空的主题分组键；不据此强制语义去重 |
| lifecycle | TEXT | NOT NULL | — | 逻辑记录生命周期，和核验结果分离 |
| current_version | INTEGER | NULL 可用 | — | 逻辑记忆当前内容版本；draft 时为空 |
| revision | INTEGER | NOT NULL | 0 | 可变行的 CAS 版本，每次允许更新递增 |
| superseded_by | TEXT | NULL 可用 | — | 同侧替代逻辑记录 ID；不擦掉原内容版本 |
| forgotten_at_ms | INTEGER | NULL 可用 | — | 首次遗忘时间；不能通过重复遗忘改写 |
| created_at_ms | INTEGER | NOT NULL | — | 创建 UTC 毫秒；不可用于替代单调执行 fence |

外键（同 ID 表示复合 FK）：
- 0.0: `side_id` → `memory_records.side_id`；update=NO ACTION，delete=NO ACTION。
- 0.1: `superseded_by` → `memory_records.record_id`；update=NO ACTION，delete=NO ACTION。
- 1.0: `side_id` → `memory_versions.side_id`；update=NO ACTION，delete=NO ACTION。
- 1.1: `record_id` → `memory_versions.record_id`；update=NO ACTION，delete=NO ACTION。
- 1.2: `current_version` → `memory_versions.version`；update=NO ACTION，delete=NO ACTION。

CHECK 条件：
- `record_type IN ('episode','knowledge')`
- `knowledge_kind IN ('fact','rule','role','decision','procedure','pitfall','checkpoint')`
- `lifecycle IN ('draft','active','superseded','forgotten')`
- `current_version >= 1`
- `revision >= 0`
- `created_at_ms >= 0`
- `(record_type='episode' AND knowledge_kind IS NULL) OR (record_type='knowledge' AND knowledge_kind IS NOT NULL)`
- `(lifecycle='draft' AND current_version IS NULL) OR (lifecycle<>'draft' AND current_version IS NOT NULL)`
- `(lifecycle='superseded' AND superseded_by IS NOT NULL) OR lifecycle<>'superseded'`
- `lifecycle<>'active' OR superseded_by IS NULL`
- `superseded_by IS NULL OR superseded_by<>record_id`
- `(lifecycle='forgotten' AND forgotten_at_ms IS NOT NULL AND forgotten_at_ms>=0) OR (lifecycle<>'forgotten' AND forgotten_at_ms IS NULL)`

索引 / 唯一约束：
- `memory_records_topic`：部分索引；(side_id, topic_key, knowledge_kind, lifecycle)；`CREATE INDEX memory_records_topic ON memory_records(side_id,topic_key,knowledge_kind,lifecycle) WHERE topic_key IS NOT NULL`。
- `memory_records_active`：(side_id, lifecycle, record_type, created_at_ms, record_id)；`CREATE INDEX memory_records_active ON memory_records(side_id,lifecycle,record_type,created_at_ms DESC,record_id DESC)`。
- `sqlite_autoindex_memory_records_1`：UNIQUE；(side_id, record_id)。

触发器：`records_initial`、`records_no_delete`、`records_update`。完整守卫 SQL 见对应 DDL。

### memory_sources

外部来源的稳定身份与最新观察指针。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| side_id | TEXT | PK 1 | — | 服务端从热库认证得到的长期侧 ID；内部 FK 总是包含它 |
| source_id | TEXT | PK 2 | — | 稳定的外部来源逻辑 ID |
| kind | TEXT | NOT NULL | — | 来源或作业类型；准确枚举以该表 CHECK 为准 |
| canonical_key | TEXT | NOT NULL | — | 按来源 kind 的规范身份编码，不能只用文件路径 |
| fingerprint_version | INTEGER | NOT NULL | — | 来源指纹算法版本；1 保留旧语义，2 为新身份规则 |
| fingerprint | TEXT | NOT NULL | — | 规范来源身份 SHA-256，不是内容 hash |
| source_ref_json | TEXT | NOT NULL | — | 原始或规范来源引用，用于解释指纹；不是 FK 替代物 |
| current_revision | INTEGER | NULL 可用 | — | 来源当前最新观察快照 revision；不代表该事实已验真 |
| revision | INTEGER | NOT NULL | 0 | 可变行的 CAS 版本，每次允许更新递增 |
| created_at_ms | INTEGER | NOT NULL | — | 创建 UTC 毫秒；不可用于替代单调执行 fence |

外键（同 ID 表示复合 FK）：
- 0.0: `side_id` → `evidence_snapshots.side_id`；update=NO ACTION，delete=NO ACTION。
- 0.1: `source_id` → `evidence_snapshots.source_id`；update=NO ACTION，delete=NO ACTION。
- 0.2: `current_revision` → `evidence_snapshots.source_revision`；update=NO ACTION，delete=NO ACTION。

CHECK 条件：
- `kind IN ('task','event','commit','message','file','assertion','verification_report','legacy_import')`
- `fingerprint_version IN (1,2)`
- `length(fingerprint)=64 AND fingerprint NOT GLOB '*[^0-9a-f]*'`
- `json_valid(source_ref_json) AND json_type(source_ref_json)='object'`
- `current_revision >= 1`
- `revision >= 0`
- `created_at_ms >= 0`

索引 / 唯一约束：
- `sqlite_autoindex_memory_sources_3`：UNIQUE；(side_id, fingerprint_version, fingerprint)。
- `sqlite_autoindex_memory_sources_2`：UNIQUE；(side_id, kind, canonical_key)。
- `sqlite_autoindex_memory_sources_1`：UNIQUE；(side_id, source_id)。

触发器：`sources_no_delete`、`sources_update`。完整守卫 SQL 见对应 DDL。

### memory_tombstones

持久来源屏障；孤立引用也必须保留。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| side_id | TEXT | PK 1 | — | 服务端从热库认证得到的长期侧 ID；内部 FK 总是包含它 |
| fingerprint_version | INTEGER | PK 2 | — | 来源指纹算法版本；1 保留旧语义，2 为新身份规则 |
| fingerprint | TEXT | PK 3 | — | 规范来源身份 SHA-256，不是内容 hash |
| source_ref_json | TEXT | NOT NULL | — | 原始或规范来源引用，用于解释指纹；不是 FK 替代物 |
| target_record_id | TEXT | NULL 可用 | — | 内部记录墓碑目标；外部或孤立旧墓碑为空 |
| target_version | INTEGER | NULL 可用 | — | 内部版本墓碑目标；空表示整条逻辑记录 |
| forgotten_at_ms | INTEGER | NOT NULL | — | 首次遗忘时间；不能通过重复遗忘改写 |
| reason_code | TEXT | NOT NULL | — | 遗忘原因代码，不存自由文本隐私 |

外键（同 ID 表示复合 FK）：
- 0.0: `side_id` → `memory_versions.side_id`；update=NO ACTION，delete=NO ACTION。
- 0.1: `target_record_id` → `memory_versions.record_id`；update=NO ACTION，delete=NO ACTION。
- 0.2: `target_version` → `memory_versions.version`；update=NO ACTION，delete=NO ACTION。
- 1.0: `side_id` → `memory_records.side_id`；update=NO ACTION，delete=NO ACTION。
- 1.1: `target_record_id` → `memory_records.record_id`；update=NO ACTION，delete=NO ACTION。

CHECK 条件：
- `fingerprint_version IN (1,2)`
- `length(fingerprint)=64 AND fingerprint NOT GLOB '*[^0-9a-f]*'`
- `json_valid(source_ref_json) AND json_type(source_ref_json)='object'`
- `forgotten_at_ms>=0`
- `target_version IS NULL OR (target_record_id IS NOT NULL AND target_version>=1)`

索引 / 唯一约束：
- `tombstone_record`：(side_id, target_record_id, target_version)；`CREATE INDEX tombstone_record ON memory_tombstones(side_id,target_record_id,target_version)`。
- `sqlite_autoindex_memory_tombstones_1`：UNIQUE；(side_id, fingerprint_version, fingerprint)。

触发器：`tombstones_no_delete`、`tombstones_no_update`。完整守卫 SQL 见对应 DDL。

### memory_verifications

针对精确版本与条件的追加核验结论。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| verification_seq | INTEGER | PK 1 | — | 核验追加序列；同版本最新结果按此选择，不按模型时间排序 |
| side_id | TEXT | NOT NULL | — | 服务端从热库认证得到的长期侧 ID；内部 FK 总是包含它 |
| verification_id | TEXT | NOT NULL | — | 核验动作的幂等 ID |
| record_id | TEXT | NOT NULL | — | 稳定逻辑记忆 ID，不随新版本变化 |
| version | INTEGER | NOT NULL | — | 本表的内容版本或迁移版本，见所在表职责 |
| scope_hash | TEXT | NOT NULL | — | scope_kind/key/conditions 的规范摘要 |
| result | TEXT | NOT NULL | — | 核验结果 verified/stale/conflict/rejected；无核验记录即 candidate |
| method | TEXT | NOT NULL | — | 核验方法；typed report 只保证来源类型，语义仍需受信检查 |
| verifier | TEXT | NOT NULL | — | 实际获授权核验者标识，不从模型输出接收 |
| evidence_id | TEXT | NOT NULL | — | 本侧不可变证据快照 ID |
| basis_json | TEXT | NOT NULL | — | 核验依据清单与依赖摘要，schema=1；不得存密钥或私有推理 |
| checked_at_ms | INTEGER | NOT NULL | — | 核验时刻，不表示无限期有效 |
| valid_until_ms | INTEGER | NULL 可用 | — | 可空失效时间，不能替代环境/证据变化复核 |
| origin_job_id | TEXT | NULL 可用 | — | 产生该输出的本侧作业；非作业写入为空 |
| output_index | INTEGER | NULL 可用 | — | 作业输出内稳定序号，从 0 开始 |

外键（同 ID 表示复合 FK）：
- 0.0: `side_id` → `memory_jobs.side_id`；update=NO ACTION，delete=NO ACTION。
- 0.1: `origin_job_id` → `memory_jobs.job_id`；update=NO ACTION，delete=NO ACTION。
- 1.0: `side_id` → `evidence_snapshots.side_id`；update=NO ACTION，delete=NO ACTION。
- 1.1: `evidence_id` → `evidence_snapshots.evidence_id`；update=NO ACTION，delete=NO ACTION。
- 2.0: `side_id` → `memory_versions.side_id`；update=NO ACTION，delete=NO ACTION。
- 2.1: `record_id` → `memory_versions.record_id`；update=NO ACTION，delete=NO ACTION。
- 2.2: `version` → `memory_versions.version`；update=NO ACTION，delete=NO ACTION。

CHECK 条件：
- `length(scope_hash)=64 AND scope_hash NOT GLOB '*[^0-9a-f]*'`
- `result IN ('verified','stale','conflict','rejected')`
- `method IN ('user_assertion','source_check','tool_check','invalidation','conflict_review')`
- `json_valid(basis_json) AND json_type(basis_json)='object'`
- `checked_at_ms>=0`
- `valid_until_ms>checked_at_ms`
- `output_index>=0`
- `(origin_job_id IS NULL AND output_index IS NULL) OR (origin_job_id IS NOT NULL AND output_index IS NOT NULL)`
- `result<>'verified' OR method IN ('user_assertion','source_check','tool_check')`

索引 / 唯一约束：
- `verification_latest`：(side_id, record_id, version, verification_seq)；`CREATE INDEX verification_latest ON memory_verifications(side_id,record_id,version,verification_seq DESC)`。
- `sqlite_autoindex_memory_verifications_2`：UNIQUE；(side_id, origin_job_id, output_index)。
- `sqlite_autoindex_memory_verifications_1`：UNIQUE；(side_id, verification_id)。

触发器：`verification_proof_guard`、`verifications_no_delete`、`verifications_no_update`、`verifications_scope`。完整守卫 SQL 见对应 DDL。

### memory_versions

不可变内容与适用条件。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| side_id | TEXT | PK 1 | — | 服务端从热库认证得到的长期侧 ID；内部 FK 总是包含它 |
| record_id | TEXT | PK 2 | — | 稳定逻辑记忆 ID，不随新版本变化 |
| version | INTEGER | PK 3 | — | 本表的内容版本或迁移版本，见所在表职责 |
| content | TEXT | NOT NULL | — | 主要文本：episode 的 summary_short 或 knowledge 内容 |
| payload_version | INTEGER | NOT NULL | — | 载荷格式版本，与库 schema version 分离 |
| details_json | TEXT | NOT NULL | — | episode 结构化经过或 knowledge 补充元数据；payload_version=1 |
| scope_kind | TEXT | NOT NULL | — | side/host/repository；表示适用性而非跨侧所有权 |
| scope_key | TEXT | NOT NULL | — | 范围稳定键；不是自由文本标签 |
| conditions_json | TEXT | NOT NULL | — | 版本化、允许列表内的精确匹配条件，不执行表达式 |
| scope_hash | TEXT | NOT NULL | — | scope_kind/key/conditions 的规范摘要 |
| content_hash | TEXT | NOT NULL | — | 规范快照或内容版本的内容摘要，算法见目标模型 |
| valid_from_ms | INTEGER | NOT NULL | — | 该内容适用的最早时刻 |
| valid_until_ms | INTEGER | NULL 可用 | — | 可空失效时间，不能替代环境/证据变化复核 |
| origin | TEXT | NOT NULL | — | manual/model/legacy；均不天然等于已核验 |
| authored_by | TEXT | NOT NULL | — | 记录创建者的受信标识；仅审计，不授予权限 |
| model_profile | TEXT | NULL 可用 | — | 生成此内容的模型 profile 标识，不保存凭据 |
| origin_job_id | TEXT | NULL 可用 | — | 产生该输出的本侧作业；非作业写入为空 |
| output_index | INTEGER | NULL 可用 | — | 作业输出内稳定序号，从 0 开始 |
| created_at_ms | INTEGER | NOT NULL | — | 创建 UTC 毫秒；不可用于替代单调执行 fence |

外键（同 ID 表示复合 FK）：
- 0.0: `side_id` → `memory_jobs.side_id`；update=NO ACTION，delete=NO ACTION。
- 0.1: `origin_job_id` → `memory_jobs.job_id`；update=NO ACTION，delete=NO ACTION。
- 1.0: `side_id` → `memory_records.side_id`；update=NO ACTION，delete=NO ACTION。
- 1.1: `record_id` → `memory_records.record_id`；update=NO ACTION，delete=NO ACTION。

CHECK 条件：
- `version >= 1`
- `length(trim(content))>0 AND length(CAST(content AS BLOB))<=131072`
- `payload_version=1`
- `json_valid(details_json) AND json_type(details_json)='object' AND length(CAST(details_json AS BLOB))<=131072`
- `scope_kind IN ('side','host','repository')`
- `json_valid(conditions_json) AND json_type(conditions_json)='object'`
- `length(scope_hash)=64 AND scope_hash NOT GLOB '*[^0-9a-f]*'`
- `length(content_hash)=64 AND content_hash NOT GLOB '*[^0-9a-f]*'`
- `valid_from_ms>=0`
- `valid_until_ms>valid_from_ms`
- `origin IN ('manual','model','legacy')`
- `output_index >= 0`
- `created_at_ms>=0`
- `(origin_job_id IS NULL AND output_index IS NULL) OR (origin_job_id IS NOT NULL AND output_index IS NOT NULL)`
- `origin<>'model' OR (model_profile IS NOT NULL AND origin_job_id IS NOT NULL)`

索引 / 唯一约束：
- `sqlite_autoindex_memory_versions_2`：UNIQUE；(side_id, origin_job_id, output_index)。
- `sqlite_autoindex_memory_versions_1`：UNIQUE；(side_id, record_id, version)。

触发器：`version_target_guard`、`versions_next`、`versions_no_delete`、`versions_no_update`。完整守卫 SQL 见对应 DDL。

### schema_migrations

按版本追加的结构迁移台账。checksum 校验定义，不能覆盖历史。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| version | INTEGER | PK 1 | — | 本表的内容版本或迁移版本，见所在表职责 |
| predecessor | INTEGER | NOT NULL | — | 迁移的前驱 schema version |
| migration_key | TEXT | NOT NULL | — | 稳定迁移名，不以启动时间生成 |
| checksum | TEXT | NOT NULL | — | 迁移代码/定义校验和；不是数据导入摘要 |
| applied_at_ms | INTEGER | NOT NULL | — | 迁移完成时间；只在迁移提交时记录 |

CHECK 条件：
- `version > 0`
- `predecessor >= 0 AND predecessor < version`
- `length(checksum)=64 AND checksum NOT GLOB '*[^0-9a-f]*'`
- `applied_at_ms >= 0`

索引 / 唯一约束：
- `sqlite_autoindex_schema_migrations_1`：UNIQUE；(migration_key)。

触发器：`migrations_no_delete`、`migrations_no_update`。完整守卫 SQL 见对应 DDL。

### source_barrier_aliases

让新细粒度身份继续服从旧墓碑；不是权限别名。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| side_id | TEXT | PK 1 | — | 服务端从热库认证得到的长期侧 ID；内部 FK 总是包含它 |
| source_id | TEXT | PK 2 | — | 稳定的外部来源逻辑 ID |
| fingerprint_version | INTEGER | PK 3 | — | 来源指纹算法版本；1 保留旧语义，2 为新身份规则 |
| fingerprint | TEXT | PK 4 | — | 规范来源身份 SHA-256，不是内容 hash |
| reason | TEXT | NOT NULL | — | 兼容屏障原因，legacy_coverage 或 identity_upgrade |

外键（同 ID 表示复合 FK）：
- 0.0: `side_id` → `memory_sources.side_id`；update=NO ACTION，delete=NO ACTION。
- 0.1: `source_id` → `memory_sources.source_id`；update=NO ACTION，delete=NO ACTION。

CHECK 条件：
- `fingerprint_version IN (1,2)`
- `length(fingerprint)=64 AND fingerprint NOT GLOB '*[^0-9a-f]*'`
- `reason IN ('legacy_coverage','identity_upgrade')`

索引 / 唯一约束：
- `source_barrier_reverse`：(side_id, fingerprint_version, fingerprint, source_id)；`CREATE INDEX source_barrier_reverse ON source_barrier_aliases(side_id,fingerprint_version,fingerprint,source_id)`。
- `sqlite_autoindex_source_barrier_aliases_1`：UNIQUE；(side_id, source_id, fingerprint_version, fingerprint)。

触发器：`barrier_alias_no_delete`、`barrier_alias_no_update`。完整守卫 SQL 见对应 DDL。

### source_streams

统一来源流实例、游标与缺口。替代两套采集进度表达。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| side_id | TEXT | PK 1 | — | 服务端从热库认证得到的长期侧 ID；内部 FK 总是包含它 |
| stream_id | TEXT | PK 2 | — | 来源流一个实例的 ID |
| stream_key | TEXT | NOT NULL | — | 不含实例代际的来源流稳定键 |
| generation | INTEGER | NOT NULL | — | 来源流文件/连接实例代际；不是侧 binding_generation |
| source_kind | TEXT | NOT NULL | — | 任务创建/事件/提交修订/宿主日志/显式声明/旧导入 |
| cursor_kind | TEXT | NOT NULL | — | sequence / byte / none，决定 position 的单位 |
| session_id | TEXT | NULL 可用 | — | 来源、执行尝试或接班会话；身份仍由热库验证 |
| host_kind | TEXT | NULL 可用 | — | 来源宿主 pi/desktop/desktop-ssh/antigravity |
| source_identity | TEXT | NOT NULL | — | 该流实例身份，不随正常追加变化 |
| locator_json | TEXT | NOT NULL | — | 定位和能力描述，不是授权；路径移动只更新定位 |
| position | INTEGER | NOT NULL | 0 | 流消费位置，必须与证据同事务前移 |
| revision | INTEGER | NOT NULL | 0 | 可变行的 CAS 版本，每次允许更新递增 |
| state | TEXT | NOT NULL | — | 当前运行状态；准确枚举与转换见本表 CHECK/触发器及事务文档 |
| gap_code | TEXT | NULL 可用 | — | 来源不可达/身份不确定/迁移冲突代码 |
| updated_at_ms | INTEGER | NOT NULL | — | 运行行最近更新时刻 |

CHECK 条件：
- `generation >= 1`
- `source_kind IN ('task_created','task_events','commit_changes','host_log','manual','legacy')`
- `cursor_kind IN ('sequence','byte','none')`
- `host_kind IN ('pi','desktop','desktop-ssh','antigravity')`
- `json_valid(locator_json) AND json_type(locator_json)='object'`
- `position >= 0`
- `revision >= 0`
- `state IN ('ready','gap','retired')`
- `updated_at_ms >= 0`
- `(state='gap' AND gap_code IS NOT NULL) OR (state<>'gap' AND gap_code IS NULL)`
- `source_kind<>'host_log' OR (session_id IS NOT NULL AND host_kind IS NOT NULL AND cursor_kind='byte')`
- `cursor_kind<>'none' OR position=0`

索引 / 唯一约束：
- `source_streams_live_key`：UNIQUE；部分索引；(side_id, stream_key)；`CREATE UNIQUE INDEX source_streams_live_key ON source_streams(side_id,stream_key) WHERE state<>'retired'`。
- `sqlite_autoindex_source_streams_2`：UNIQUE；(side_id, stream_key, generation)。
- `sqlite_autoindex_source_streams_1`：UNIQUE；(side_id, stream_id)。

触发器：`streams_no_delete`、`streams_update`。完整守卫 SQL 见对应 DDL。

### 派生视图

- `memory_blocked_versions`：定义见 DDL；不是另一个可写事实源。
- `memory_current_versions`：定义见 DDL；不是另一个可写事实源。
- `memory_effective_provenance`：定义见 DDL；不是另一个可写事实源。
- `memory_forbidden_sources`：定义见 DDL；不是另一个可写事实源。
## budget.sql

DDL SHA-256：`652aec8dfa420c5250c01a1a5ab29443f02971360d9ba8bf969ca799692820e9`。

### db_meta

每库身份、版本、兼容围栏与导入清单。不是侧身份的第二份真相。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| singleton | INTEGER | PK 1 | — | 仅允许值 1 的库元数据行 |
| family | TEXT | NOT NULL | — | 数据库类型标识；防止把别的 SQLite 当本库 |
| store_id | TEXT | NOT NULL | — | 实际数据库实例标识，恢复后用来发现错库/错误备份组合 |
| schema_version | INTEGER | NOT NULL | — | 该 family 的目标结构版本 |
| min_reader | INTEGER | NOT NULL | — | 最低允许读版本；普通查询不自动迁移 |
| min_writer | INTEGER | NOT NULL | — | 最低允许写版本 |
| mode | TEXT | NOT NULL | — | migrating / ready / read_only；新客户端必须先检查 |
| created_at_ms | INTEGER | NOT NULL | — | 创建 UTC 毫秒；不可用于替代单调执行 fence |

CHECK 条件：
- `singleton=1`
- `family='cowork-memory-budget'`
- `schema_version=1`
- `min_reader=1`
- `min_writer=1`
- `mode IN ('migrating','ready','read_only')`
- `created_at_ms>=0`

### legacy_budget_balances

无法拆成明细的旧日累计，保守保留。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| utc_day | TEXT | PK 1 | — | UTC 准入日 YYYY-MM-DD；新调用由预约时间生成 |
| calls | INTEGER | NOT NULL | — | 遗留日调用累计；不是补造的逐次调用 |
| tokens | INTEGER | NOT NULL | — | 遗留日 token 预约累计，非真实供应商用量 |
| import_id | TEXT | NOT NULL | — | 旧日累计导入清单 ID |
| imported_at_ms | INTEGER | NOT NULL | — | 旧预算累计导入时刻 |

CHECK 条件：
- `length(utc_day)=10 AND date(utc_day) IS NOT NULL AND date(utc_day)=utc_day`
- `calls>=0`
- `tokens>=0`
- `imported_at_ms>=0`

索引 / 唯一约束：
- `sqlite_autoindex_legacy_budget_balances_1`：UNIQUE；(utc_day)。

触发器：`legacy_budget_no_delete`、`legacy_budget_no_update`。完整守卫 SQL 见对应 DDL。

### model_call_ledger

单次调用从预约到结算的唯一账本；同时表达并发槽。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| call_id | TEXT | PK 1 | — | 跨记忆库/预算库共享的全局唯一调用 ID；重试对账不能另造 ID |
| channel_id | TEXT | NOT NULL | — | 频道稳定标识；跨库仅逻辑引用，不能代替受信绑定 |
| side_id | TEXT | NOT NULL | — | 服务端从热库认证得到的长期侧 ID；内部 FK 总是包含它 |
| job_id | TEXT | NOT NULL | — | 本侧后台作业 ID |
| attempt_id | TEXT | NOT NULL | — | 本次执行尝试 ID；一个 job 可以有多个尝试 |
| ordinal | INTEGER | NOT NULL | — | 一个执行尝试内的模型调用序号，从 1 开始；fallback 单独占一行 |
| profile_id | TEXT | NOT NULL | — | 该次调用实际选择的用户 profile；不借用主 Agent 隐式模型 |
| runner | TEXT | NOT NULL | — | http 或 pi-cli，仅审计，不在数据库内执行 |
| provider_model | TEXT | NOT NULL | — | 实际指定的 provider/model 标识 |
| config_hash | TEXT | NOT NULL | — | 去除密钥后的该次模型配置快照摘要 |
| request_hash | TEXT | NOT NULL | — | 脱敏请求内容及固定提示版本的摘要，不保存提示全文 |
| reserved_input_tokens | INTEGER | NOT NULL | — | 保守输入 token 预约 |
| reserved_output_tokens | INTEGER | NOT NULL | — | 输出硬上限预约 |
| reserved_tokens | INTEGER | NULL 可用 | 生成列 | 生成列：输入预约＋输出预约 |
| actual_input_tokens | INTEGER | NULL 可用 | — | 供应商/CLI 实际报告的输入用量；未知保持 NULL，不填 0 |
| actual_output_tokens | INTEGER | NULL 可用 | — | 实际报告的输出用量；未知保持 NULL |
| usage_source | TEXT | NOT NULL | — | 实际用量来源 unknown/provider/cli |
| state | TEXT | NOT NULL | — | 当前运行状态；准确枚举与转换见本表 CHECK/触发器及事务文档 |
| revision | INTEGER | NOT NULL | 0 | 可变行的 CAS 版本，每次允许更新递增 |
| slot_owner | TEXT | NULL 可用 | — | 用户级并发预约持有者 |
| slot_until_ms | INTEGER | NULL 可用 | — | 并发槽到期时刻；到期释放不等于退款 |
| request_deadline_ms | INTEGER | NOT NULL | — | 此次调用的绝对截止时间；重试不能延长原调用 |
| reserved_at_ms | INTEGER | NOT NULL | — | 预算准入时刻；决定 UTC 计费准入日 |
| utc_day | TEXT | NOT NULL | 生成列 | UTC 准入日 YYYY-MM-DD；新调用由预约时间生成 |
| dispatch_at_ms | INTEGER | NULL 可用 | — | 在网络发送前持久标记的发送意图；不证明供应商已收到 |
| completed_at_ms | INTEGER | NULL 可用 | — | 调用终态首次/对账完成时间，见状态协议 |
| error_code | TEXT | NULL 可用 | — | 有界枚举错误码，不保存原始异常/密钥/HTTP 响应体 |
| charged_calls | INTEGER | NULL 可用 | 生成列 | 生成列：取消发送前预约为 0，其余为 1 |
| charged_tokens | INTEGER | NULL 可用 | 生成列 | 生成列：取消为 0，否则取预约与已知实际总量的较大值 |

CHECK 条件：
- `ordinal>=1`
- `runner IN ('http','pi-cli')`
- `length(config_hash)=64 AND config_hash NOT GLOB '*[^0-9a-f]*'`
- `length(request_hash)=64 AND request_hash NOT GLOB '*[^0-9a-f]*'`
- `reserved_input_tokens>=0`
- `reserved_output_tokens>=1`
- `actual_input_tokens>=0`
- `actual_output_tokens>=0`
- `usage_source IN ('unknown','provider','cli')`
- `state IN ('reserved','dispatching','succeeded','failed','unknown','cancelled')`
- `revision>=0`
- `reserved_at_ms>=0`
- `request_deadline_ms>reserved_at_ms`
- `dispatch_at_ms IS NULL OR (dispatch_at_ms>=reserved_at_ms AND dispatch_at_ms<request_deadline_ms)`
- `(state IN ('reserved','dispatching') AND slot_owner IS NOT NULL AND slot_until_ms IS NOT NULL     AND slot_until_ms>=request_deadline_ms AND completed_at_ms IS NULL) OR     (state IN ('succeeded','failed','unknown','cancelled') AND slot_owner IS NULL AND slot_until_ms IS NULL     AND completed_at_ms IS NOT NULL AND completed_at_ms>=reserved_at_ms)`
- `state<>'reserved' OR dispatch_at_ms IS NULL`
- `state NOT IN ('dispatching','succeeded','failed') OR dispatch_at_ms IS NOT NULL`
- `state<>'cancelled' OR dispatch_at_ms IS NULL`
- `(usage_source='unknown' AND actual_input_tokens IS NULL AND actual_output_tokens IS NULL) OR         (usage_source<>'unknown' AND (actual_input_tokens IS NOT NULL OR actual_output_tokens IS NOT NULL))`

索引 / 唯一约束：
- `budget_job_audit`：(channel_id, side_id, job_id, attempt_id, ordinal)；`CREATE INDEX budget_job_audit ON model_call_ledger(channel_id,side_id,job_id,attempt_id,ordinal)`。
- `budget_active_slots`：部分索引；(state, slot_until_ms)；`CREATE INDEX budget_active_slots ON model_call_ledger(state,slot_until_ms) WHERE state IN ('reserved','dispatching')`。
- `budget_day_admission`：(utc_day, state, call_id)；`CREATE INDEX budget_day_admission ON model_call_ledger(utc_day,state,call_id)`。
- `sqlite_autoindex_model_call_ledger_2`：UNIQUE；(channel_id, side_id, job_id, attempt_id, ordinal)。
- `sqlite_autoindex_model_call_ledger_1`：UNIQUE；(call_id)。

触发器：`budget_call_initial`、`budget_call_no_delete`、`budget_call_update`。完整守卫 SQL 见对应 DDL。

### schema_migrations

按版本追加的结构迁移台账。checksum 校验定义，不能覆盖历史。

| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |
|---|---|---|---|---|
| version | INTEGER | PK 1 | — | 本表的内容版本或迁移版本，见所在表职责 |
| predecessor | INTEGER | NOT NULL | — | 迁移的前驱 schema version |
| migration_key | TEXT | NOT NULL | — | 稳定迁移名，不以启动时间生成 |
| checksum | TEXT | NOT NULL | — | 迁移代码/定义校验和；不是数据导入摘要 |
| applied_at_ms | INTEGER | NOT NULL | — | 迁移完成时间；只在迁移提交时记录 |

CHECK 条件：
- `version>0`
- `predecessor>=0 AND predecessor<version`
- `length(checksum)=64 AND checksum NOT GLOB '*[^0-9a-f]*'`
- `applied_at_ms>=0`

索引 / 唯一约束：
- `sqlite_autoindex_schema_migrations_1`：UNIQUE；(migration_key)。

触发器：`migrations_no_delete`、`migrations_no_update`。完整守卫 SQL 见对应 DDL。

### 派生视图

- `daily_budget_usage`：定义见 DDL；不是另一个可写事实源。

## 契约提示

- `current_revision` / `current_version` 的循环 FK 在事务结束时检查；业务必须按文档完成指针发布。
- STRICT 不证明授权、内容真实性、hash 正确或外部来源仍可达，这些由受信宿主检查。
- 复合 FK 防止本库内跨侧关联；热库与预算库之间没有假造的跨文件 FK。
- 默认不删除证据、版本、墓碑、回执、调用账本；保留政策见 04/05。
