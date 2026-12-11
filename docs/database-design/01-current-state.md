# 01 · 现状：四类数据库与 42 张源码定义表

## 核对口径

- 分析基线：`f61e8b7fbba94085a86a3b3b876ef23c7c137595`；与集成 `e02f781f69cb51a3009840d3ec3624ba55ef569e` 的内容差异为零。
- 只读源码位置：`/home/edy/projects/pi-cowork-task-6-side-identity`。没有以脏主目录源码代替基线。
- **42 是源码可创建表数，不是生产实存表数**：频道注册 2、任务热库 28、记忆 10、预算 2。SQLite 自建 `sqlite_sequence` 不计。
- 热库 26 张由 HandoffStore 初始化，另 2 张由 WorkspaceLedger / SSH 服务惰性创建。未发现动态表名建表；循环动态生成的是触发器。
- 旧兼容探测中的 `messages`、`board_entries` 无本基线建表定义，不计入 42。实际遇到未知旧表时必须保留并报告。
- 本轮不连接真实状态库，不读取用户任务正文、日志、凭据，不判定生产数据是否完好。

以下源码位置均相对于上述干净基线。`P` 主键、`U` 唯一键、`F` 外键；没有列出的关系不代表已有数据库约束。

## 库边界与读写入口

设 `B = PI_COWORK_STATE_DIR`，未设置时为 `~/.pi/agent/state/pi-handoff`。

| 库 | 路径 | 当前入口 | 权威边界 |
|---|---|---|---|
| 频道注册 | `B/channels.sqlite` | `channel.ts:94` 的 resolveChannel | 项目与频道的稳定绑定，不是任务库 |
| 任务热库 | `B/<channel>/pi-handoff/handoff.sqlite` | `store.ts:143`；integration/workspace/commit/SSH 模块另开连接 | 身份、任务、交付、集成与协作状态 |
| 侧记忆 | 同频道目录 `memory.sqlite` | `memory-store.ts:283`；工具、采集器、Worker 调用 | 历史证据与派生记忆，不是当前任务状态 |
| 用户预算 | `B/memory-budget.sqlite` | `memory-worker.ts:17` | 跨频道调用准入计数，不是供应商账单 |

## 逐表处置清单

“保留”指保留领域语义与现有证据，不表示完全无需迁移治理。“派生”指可从指定事实源计算，仍可能含不能随意丢失的投递/消费状态。

### 频道注册：2 张

| 表 | 关键约束 | 写入者 / 读取者 | 定性 | 处置与原因 | 证据 |
|---|---|---|---|---|---|
| project_bindings | P(project) | resolveChannel / 宿主、看板 | 权威绑定 | 保留；补统一版本与诊断 | channel.ts:100 |
| remote_aliases | P(alias) | resolveChannel / 频道发现 | 发现映射 | 保留；不因 origin 改动重绑历史 | channel.ts:101 |

### 热库：28 张

| 表 | 关键约束 | 写入者 / 读取者 | 定性 | 处置与原因 | 证据 |
|---|---|---|---|---|---|
| handoff_sides | P(id) | register/takeover / 全部协作入口 | 长期身份与宿主运行字段混合 | 保留 side ID；后续治理重复当前字段，不在首版改身份协议 | store.ts:164 |
| handoff_side_bindings | P/F(side_id)，U(session_id) | 绑定/释放/接管、SSH / sessionSide | 当前绑定 | 保留；唯一所有权不能由记忆重建 | store.ts:172 |
| handoff_side_sessions | P(session_id)，F(side_id) | 身份流程、SSH / 历史归属 | 会话历史与释放状态 | 保留；日志授权依赖历史归属 | store.ts:176 |
| handoff_side_transfers | P(seq↑)，F(side_id,actor_side) | takeover / 审计与守卫 | 追加接管事实 | 保留 | store.ts:181 |
| handoff_side_removals | P/F(side_id)，F(actor) | 首次归档 / 兼容逻辑 | 旧一次性归档事实 | 职责已由 lifecycle 承接；保留旧证据，不直接删除 | store.ts:190 |
| handoff_side_lifecycle | P(seq↑)，F(side_id,actor) | 归档/恢复及镜像 / 当前归档判定 | 追加生命周期 | 保留 | store.ts:198 |
| handoff_tasks | P(id↑)，U(creator,idempotency_key)，F(creator,assignee) | create / 任务、看板、集成、采集 | 原始任务事实 | 保留追加模型 | store.ts:233 |
| handoff_task_events | P(seq↑)，F(task_id,actor)；reply 条件幂等 U | 任务操作、集成队列 / 状态折叠、采集 | 追加变更事实 | 保留；为 memory 提供只读事件流 | store.ts:246,450 |
| handoff_resume_events | P(seq↑)，U(source)，F(recipient,task_id) | 触发器及调度 / 消费者 | 派生唤醒队列 | 保留去重/消费语义；记忆发布不得写入 | store.ts:333 |
| handoff_resume_state | P/F(side_id) | acquire/ack/release / 续跑入口 | 偏好、游标、暂停、租约 | 统一治理；首版不拆业务协议 | store.ts:345 |
| handoff_background_results | P(id↑)，U(task_id,path)，F(task_id,actor) | watch/discover / read | 文件等待状态 | 保留为运行态，不当内容事实源 | store.ts:354 |
| handoff_blocker_actions | P(id↑)，F(task_id,owner) | block / 行动查询 | 追加前置动作承诺 | 保留；结果仍在任务事件 | store.ts:365 |
| handoff_user_request_notifications | P(task_id,block_seq,side_id)，三者 F | 阻塞/回填/claim / 通知 | 投递凭据 | 保留；不能成为授权事实 | store.ts:391 |
| handoff_task_dependencies | P(block_seq,dependency_id)，F(block_seq,task_id,dependency_id) | block 触发器 / 依赖检查 | 事件派生索引 | 保留并声明重建依据 | store.ts:436 |
| handoff_integrations | P(id)，U(task_id,commit_hash)，F(task_id,creator) | IntegrationQueue / worker、看板 | 审批引用与执行态 | 治理新增 TEXT 引用及状态约束；不改集成语义 | integration-store.ts:13 |
| handoff_integration_locks | P(repo) | IntegrationQueue claim/release | 串行执行锁 | 保留；统一连接与诊断规则 | integration-store.ts:22 |
| handoff_workspaces | P(id)，F(owner)；active 条件 U(repo,path)、U(repo,branch) | WorkspaceLedger / 集成、采集 | 登记与生命周期 | 保留，不拿 Git 现状替代历史登记 | workspaces.ts:12 |
| handoff_deliveries | P(id)，U(workspace_id,base,tip)，F(workspace_id) | snapshot / 集成、任务读 | 冻结交付事实 | 保留所有范围、digest、tree 与 ref | workspaces.ts:19 |
| handoff_workspace_events | P(seq↑)，F(workspace_id,actor) | WorkspaceLedger / 审计 | 追加事实 | 保留；补诊断读取说明 | workspaces.ts:25 |
| handoff_integration_targets | P(target_key)，F(actor) | configure / policy、worker | 当前批准策略 | 保留 revision 与批准基线 | workspaces.ts:29 |
| handoff_target_events | P(seq↑)；target/actor 无 F | configure / 审计 | 追加策略历史 | 保留；列为待审约束补齐，不无条件加 FK 使旧库升级失败 | workspaces.ts:33 |
| handoff_main_sync_locks | P(repo) | syncMain | 本地同步锁 | 保留；PID 重用识别列入后续兼容设计 | workspaces.ts:37 |
| handoff_main_sync_results | P(repo) | syncMain / reconcile | 最近结果快照 | 派生；不当 pushed 证明 | workspaces.ts:40 |
| handoff_reconcile_observations | P(owner,repo)，owner 无 F | reconcile | 报告与 digest 缓存 | 派生；可重算但先声明保存要求 | workspaces.ts:43 |
| handoff_branch_retirements | P(id)，无显式 F/不可变触发器 | WorkspaceLedger 构造器/retire / reconcile | 退休与保全证据 | 保留；移出惰性建表并审查约束 | workspaces.ts:116 |
| handoff_task_commits | P(id)，F(task_id,side_id,workspace_id,delivery_id)；两类部分 U | TaskCommitLedger / 任务详情与采集 | Git 观察元数据＋归属 | 保留；新增修订观察协议，不能仅采新增 rowid | task-commits.ts:9 |
| handoff_commit_watermarks | P/F(workspace_id) | scan | 扫描 HEAD | 保留；失败不推进 | task-commits.ts:23 |
| desktop_ssh_receipts | P(session,nonce) | SSH dispatch / 重放守卫 | 安全凭据 | 保留过期策略；移入统一 schema 管理 | desktop-ssh-service.ts:265 |

热库任务、事件及相关审计共 11 张表安装 22 个动态 append-only 守卫。未覆盖的表不能因此被宣称“全库只追加”。

### 记忆：10 张

| 表 | 关键约束 | 当前读写 | 处置 | 目标对应 |
|---|---|---|---|---|
| side_memory_episodes | P(id)，U(side_id,id)，同侧 superseded 自 F | 版本化 CRUD / Worker / pack | 替代结构，保留全部版本与语义 | memory_records + memory_versions + memory_provenance + legacy_record_ids |
| side_memory_notes | 同上；status CHECK | note / Worker / pack | 替代结构，不能把旧 verified_by 当真值 | 同上，record_type=knowledge |
| context_source_cursors | P(side,session,host,path) | putCursor / expand、status | 与 collection 合并 | source_streams |
| compression_jobs | P(id) | prepare/claim/defer/publish | 拆清逻辑作业与尝试 | memory_jobs + memory_attempts + memory_calls + memory_publications |
| side_memory_injections | P(side,generation,session) | bindingMemory | 保留首次回执语义 | memory_injections |
| side_memory_source_tombstones | P(id)，U(side,fingerprint) | forget / 写入屏障 | 保留原 fingerprint 与时间，补兼容覆盖键 | memory_tombstones + source_barrier_aliases |
| side_memory_revisions | P(side) | 触发器 / claim、publish | 不再作为唯一发布 CAS | record/version/source/verification 的定向前置条件 |
| side_memory_evidence | P(side,source_key)，F(job_id) | ingest / prepare | 来源身份与快照分离 | memory_sources + evidence_snapshots + job inputs |
| side_memory_collection | P(side,source_key) | ingest/gap / status | 与 cursor 合并并规范 gap | source_streams |
| memory_job_payloads | P/F(job_id) | prepare/claim/backoff | 不再重复保存证据正文 | memory_job_inputs + job policy/hash + attempts |

源码位置：`memory-store.ts:293` 至 `memory-store.ts:352`。

### 预算：2 张

| 表 | 关键约束 | 当前行为 | 处置 | 目标对应 |
|---|---|---|---|---|
| daily | P(day) | UTC 日 calls/tokens 累加，失败仍保守计费 | 替代存储、保留已有扣额 | legacy_budget_balances + model_call_ledger + daily_budget_usage VIEW |
| leases | P(owner) | 过期清理、并发预约与释放 | 迁移时受控失效，不伪造调用明细 | model_call_ledger 的 slot 字段 |

源码位置：`memory-worker.ts:17`。新预算仍是准入预算，不是供应商账单。

## 现有正确性基础：不能丢

1. 任务变更追加事件，当前状态从事件折叠；关闭/退回不能擦旧提交（`store.ts:1583`、`:1734`）。
2. 交付是 Git 的真实 base..tip、tree、digest、保全 ref，不只是一个字符串（`workspaces.ts:276`）。
3. 全部已观察的相关提交节点被保留，amend/rebase 标记 superseded；不承诺从未观察的瞬态对象（`task-commits.ts:94`）。
4. pushed 与本地 main 安全同步是两件事；保全用户未提交文件，不 stash/reset/clean（`integration.ts:184`、`workspaces.ts:454`）。
5. 接管保留长期侧 ID、提升绑定代际、撤销旧消费者（`store.ts:1170`）。
6. 一次性接班以三元组去重；摘要更新不应重新注入（`memory-tools.ts:73`）。
7. 遗忘与屏障写入同事务，发布时检查所有输入来源，而非只检查模型引用（`memory-store.ts:407`、`:712`）。

## 具体欠账及证据

- **迁移分散**：主构造器、集成/工作树初始化、惰性 SSH 表都有 DDL。热库没有统一版本台账；新增列多按 `table_info` 探测（`store.ts:294`、`integration-store.ts:8`）。
- **同一个版本号有多种形状**：记忆 v0 原始五表；v2 墓碑阶段六表；完整流水线十表仍是 v2。不能仅凭 `user_version=2` 判断可迁移。
- **旧夹具不够真实**：现有“phase-1”测试从当前十表构造器开始，只删墓碑并置 0，留下九表和新触发器（`test/memory-store.test.ts:618`）。设计验证新增真正五表夹具，不宣称旧测试失败。
- **来源不是关系**：来源 JSON 可以验格式，但反向失效影响、按事件定位、同源快照去重与来源间约束难以直接查询。
- **提交 feed 不含原地修订**：`store.ts:1483` 只读新 rowid；`task-commits.ts:107` 会改归属/superseded。需要显式新变更序列或周期有界重查，不能把旧游标当完整修订流。
- **active 不是 verified**：模型笔记 active 且 verifiedBy=null；手动工具填 session 字符串不等于语义验真（`memory-worker.ts:61`、`memory-tools.ts:180`）。
- **副本与控制混杂**：证据正文复制到 job payload；快照 revision 和 next_attempt_at 与 payload 同行。新模型分别表达不变清单和执行控制。
- **全侧 revision 太粗**：一次无关笔记变动会拒绝另一批结果。新设计用输入/目标的版本 pin，遗忘仍由来源屏障全覆盖。
- **查询依赖全量装载**：search/expand 在应用内过滤全部本侧记录（`memory-tools.ts:191`）。目标采用 ownership-first 索引与有界 keyset 查询。
- **连接选项不统一**：热库主连接是 30s/WAL/FULL/FK；只读连接 1.5s；SSH 5s/FULL；memory 未显式 synchronous；budget 只设 busy。PRAGMA 是连接契约，不能拿主连接设置概括所有连接。

## 首版治理范围

统一记录数据库 family、schema version、最低读写版本、迁移键/校验和、健康状态；普通查询不再隐式升级。热库保持原事件模型，只规划必须的 schema 治理与提交修订 feed；其余 FK 补齐与运行态拆分列入单独兼容审查。

这是一份源码事实清单。生产分布、真实库容量、未知旧表、真实 PRAGMA 和数据异常均未读取，必须由将来获批的只读诊断阶段补充。
