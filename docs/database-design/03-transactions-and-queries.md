# 03 · 事务、查询与故障恢复协议

> 本文件是未来运行时的契约。`validation/protocol.mjs` 是只接受 fixture store 的隔离示例，不是可部署业务 API。参考查询集中在 [queries.sql](schema/queries.sql)，验证脚本逐条编译并执行选定语义夹具。

## 1. 连接与身份前置条件

### 连接政策

| 连接用途 | 目标规则 |
|---|---|
| 普通只读 | 只读打开；busy_timeout=1500ms；检查 family/version/mode；不建表、不迁移、不切换 journal |
| memory / budget 运行写入 | FK=ON、synchronous=FULL、busy_timeout=3000ms；WAL 已由受控初始化设置；重试还受操作总 deadline 限制 |
| 频道注册与现有热库写入 | 保留当前已确认策略，先统一连接入口与声明，首版不因风格改变既有30s语义 |
| 迁移专用 | 先取得维护控制权并停相关 writer；busy_timeout=30000ms；可改 schema/journal；普通工具不能取得此连接 |

`journal_mode` 是库持久设置，FK/busy/synchronous 是连接契约。普通 status/brief 不再通过可写构造器隐式升级数据库。read_only/migrating/未知更高版本均拒绝写入，不能边报错边继续建旧表。

每次工具/采集入口先从热库验证当前 side、session、binding_generation、归档状态和参与权限。异步模型发布前再检查必要授权是否仍有效；不得让模型参数选择 side_id。数据库中的 side_id 不是认证机制，也不防同系统用户直接读文件。

跨库授权检查后到 memory 提交之间没有跨库原子性。接管不改变历史 side 所有权，但归档/失权必须由协调器停止其运行作业，并在发布前复核；若要求对失权瞬间做严格线性化，需要后续专门的全局协调协议，首版不假装已有跨库事务。

## 2. T1：证据落库与游标前移

1. 从已授权来源读一个有界完整批次，记录原 position/revision/source_identity。
2. 在事务外脱敏、截断、规范化、计算 hash；保留来源身份与观察位置。
3. `BEGIN IMMEDIATE`，重新读取 stream 并检查状态、身份和 CAS。
4. 新来源插入 identity；需要时加入 v1 兼容屏障键。
5. 相同最新正文/hash/redaction_version 复用快照，否则插入下一 source_revision，更新 source 指针。
6. source 的 task_id 由受信热库映射写入 evidence 快照，不从模型猜测；无权限/缺失则明确缺口。
7. 更新 position 和 revision 后提交。

任何一步失败都回滚，不能只推进游标。已消费的完整旧窗口只返回当前位置，不重新写入。部分重叠、文件替换、游标冲突返回 gap，不自动取较大位置、不默默归零重读。

任务事件和提交修订均用持久 seq。任务/提交采集失败不修改热库事件，也不阻塞正常协作写入。

来源不可达只影响可选日志；通用任务/提交来源继续。目录路径不可由任意工具参数授权读取，仍需绑定与来源注册证明。

## 3. T2：形成批次

- 事务外筛选本侧尚未消费的证据，应用防抖、输入大小、来源状态与遗忘屏障。
- 在一个 memory 事务里创建 draft job、插入 ordered inputs 和可选 targets、复算 input_hash，转 queued。
- 批次指向不可变 evidence，不复制全部正文。policy_json 固定提示/脱敏/发布格式版本；用户当前模型选择留到调用阶段。
- 相同 idempotency_key＋相同清单返回原 job；同键不同 input_hash 报冲突。不能在“重试”时修改原清单。
- 模型未配置时保留 queued，不领取调用、不借用主 Agent 代写。

首版可以沿用原 30 秒/里程碑/8 条来源/5 分钟合批原则；它们是调度政策，不应编码成表结构的永久事实。

## 4. T3：领取、续租、过期恢复

在 memory 的一个 `BEGIN IMMEDIATE` 中：

1. 找到本侧过期 running job。将旧尝试标 expired；对已发送或发送不确定的调用标 unknown，不清除审计。
2. 释放该 job 租约并转 retry，或在已用尽尝试预算时转 failed。
3. 检查本侧没有 running；查询 due queued/retry，检查 legacy_attempts 与已有发送尝试数。
4. `UPDATE ... WHERE fence=expected AND state IN (...)`，令 fence+1，设置 owner/until。
5. 插入新的 attempt，并提交。

`jobs_one_running_side` 和 `attempts_one_running_job` 是数据库兜底。续租只能由当前 fence/owner 在有效期内执行；过期后不续旧租约，必须新领取。所有后续写操作带 fence，不只带 PID/owner。

领取次数不等于模型尝试次数。预算拒绝/尚未发送的取消保留 attempt 审计但不扣模型尝试上限；每次重新领取 fence 仍严格递增。

旧 Worker 回来后可供对账的结果不意味着它恢复发布权。若持久化迟到用量，只更新对应 call 的审计/预算，不允许越过新的 job fence。

## 5. T4：memory 与 budget 两库握手

```sequence num
Worker -> 记忆库: 当前 attempt 中登记 planned call_id
Worker -> 预算库: 按 call_id 幂等预约
预算库 --> Worker: 返回原预约或新预约
Worker -> 记忆库: 记录 reservation 已确认
Worker -> 预算库: reserved 到 dispatching 的一次 CAS
Worker -> 模型服务: 一次受控请求，带绝对 deadline
模型服务 --> Worker: 结果或失败
Worker -> 记忆库: 保存调用用量回执并尝试原子发布
Worker -> 预算库: 幂等结算与释放并发槽
```

### 预约事务

- 先查同 call_id：身份、profile、config/request hash、token 额度必须一致，否则拒绝。返回已有预约不代表可以再次发送。
- 对过期活动槽标 unknown；释放并发占位但保留扣额。
- 在同一 budget 写事务读取 UTC 当日 usage 与全局 active slots，检查当前用户配置，再插入 reservation。
- fallback 使用新 call_id 和递增 ordinal，独立预约；不得沿用失败模型的调用 ID。
- 前台主 Agent、工具调用预算与此后台预算不混为同一个计数器。

### 发送门槛

只有 `dispatch_once` 的 CAS 胜者可执行网络/CLI 请求。必须在临近发送时复核 memory fence、budget owner、reservation/deadline 和有效配置。禁用/权限撤销后不得重新发起。

不能保证“CAS 成功后绝不会在进程暂停期间过期”。宿主还须在恢复后检查绝对 deadline，并将超时后的不确定结果记 unknown；本机租约无法撤销供应商已经接受的请求。

### 结算

- 未知 actual tokens 保持 NULL；不是0。quota 仍按已预约上界保守占用。
- 只有确认尚未 dispatch 的预约可以取消；已 dispatch/unknown 不因超时或断线退款。
- 实际报告超过预约时按较大值记账，后续准入被相应限制；记录异常，不伪造受控供应商费用。
- 同一结算重试比较终态与用量，完全一致返回原回执；不同内容报冲突。
- 迟到的明确用量可将 unknown 更新为 succeeded/failed，但不再次调用模型，也不恢复过期发布权。

### 两库故障矩阵

| 崩溃位置 | 持久事实 | 恢复动作 | 禁止动作 |
|---|---|---|---|
| memory planned 前 | 无调用 | 正常重新规划 | 假设已扣额 |
| planned 后、预算预约前 | memory 有唯一 call_id | 按同 ID 查询/预约 | 另造 ID 绕过幂等 |
| 预算预约后、memory 确认前 | budget 已扣，memory 仍 planned | 查询原预约并补本侧投影；若已过期则停止 | 再扣一次或直接发送 |
| dispatch CAS 前 | budget reserved | 当前活 Worker 可继续，或经证明取消 | 把“没看到本地结果”当没发送 |
| dispatch CAS 后、网络前 | 发送意图已持久化 | 结果未知，保守记账；只作有界新尝试 | 同 call_id 自动重发 |
| 网络已送达、结果未保存 | 可能已计费 | unknown；按策略另建调用尝试 | 承诺供应商恰好一次 |
| 用量回执保存后、发布前 | call 的响应状态与已知用量持久化；正文可能只在进程内 | 正文仍在则校验发布；正文丢失则按回执结算，并有界新尝试 | 凭成功状态编造或声称恢复了原输出 |
| 发布提交后、预算结算前 | publication＋done 已持久化 | 按 call_id 从发布回执对账 | 再次发布或再次请求 |
| 预算结算后、响应丢失 | 账本终态 | 幂等读取原终态 | 重置日额度 |

设计选择：不再保存一份未发布模型正文 BLOB。`memory_calls` 的实际用量/来源字段是跨库结算回执，预算总账仍只有 budget ledger。发布后正文已在不可变 versions 中；发布前进程崩溃丢失的正文不可恢复，必须明确 `RESULT_LOST_BEFORE_PUBLICATION` 并在上限内重新评估。所有已知用量先持久化，结算只重放这些值，不能因跨库崩溃忘掉实际超额。

没有使用 ATTACH 宣称多 WAL 文件崩溃原子性。协调器的每一步都有可重放 ID，恢复动作必须先读持久事实。

## 6. T5：原子发布

发布在单个 memory 写事务中完成，**模型请求完全在事务外**：

1. 已有 succeeded publication：核对 output_hash，相同则返回原结果，不同则幂等冲突。
2. 检查 job/attempt 当前 fence、owner、租约、call 成功状态和受信授权。
3. 检查所有 job_inputs（不是仅模型引用）：来源未遗忘，require_current 的快照仍是当前头。
4. 检查每个 target 的内容 version、记录 revision、最新核验序号及祖先屏障。
5. 宿主验证输出 schema、字节上限、引用允许集与 hash；verified 的依据必须来自实际受控检查。
6. 插入 publication 回执，声明 version_count/verification_count。
7. 写内容版本、provenance、可选核验；对 existing target 做 CAS，激活新版本。
8. 校验输出计数和当前指针，job 置 succeeded，attempt 置 succeeded，提交。

回执先插入但只在整个事务提交且 job=succeeded 后对外可见。任何中途失败回滚回执、版本、来源边与状态，不能留下“已完成但没记忆”的半提交。

新 compression 只生成历史经历和候选知识；不能在模型返回中宣布 verified。核验作业使用 typed report 和不同的输出路径。

发布后的完整依赖由 `memory_effective_provenance` 合并显式来源边、该版本 origin_job 的全部 inputs 和 parent targets。遗忘、有效性检查、来源展开和按任务反查都必须使用这份完整依赖，不能仅看模型选择引用的少数边。前一版本作为自身更新的历史 context，不误标成要求它仍为 current。

这是保守的批次污染规则：忘掉某个模型产物可能连带隐藏同批其他产物，因为无法证明模型没用过某条输入。更小批次可减小范围；不能通过删依赖来“优化”遗忘。

记忆库没有 handoff_resume_events 及相关触发器；发布不唤醒主会话，不消费接班回执，不改实时任务。

## 7. T6：事实核验、冲突与纠错

- 读取目标版本和最新核验 seq，确定 scope/conditions；得到实际受信检查报告 evidence。
- 开事务复核 version、scope hash、最新核验 seq 与依赖摘要，再追加 verification。
- 手动写入 note 仍默认 candidate。用户明确约定只能在原授权范围内作为 assertion，不能提高工具权限。
- evidence head / 内容 / 环境变化使有效事实降级；状态视图不靠后台逐条扫描才能阻止使用。
- 语义冲突保留双方记录和具体版本，追加 conflict 结论；不按更新时间自动选赢家，不强制 topic_key UNIQUE。
- 同一事实纠错创建新 version，原核验不继承；整条知识被另一条替代时使用 superseded_by。
- 对原本靠当时环境成立的事实，核验期限和条件须覆盖全部 current 依赖；不能把一次 command exit=0 宣布为永久结论。

## 8. T7：遗忘与回放屏障

一个事务内计算并写入当前逻辑记录（或明确历史版本）的来源闭包墓碑，保留首次时间，再改变生命周期。遍历有节点上限；超限时整体回滚并报告，不先删一半。

- 新逻辑记录 forget 可作用于整条记录；旧 ID 别名先解析到确切版本，适配器须明示作用范围，不默认扩大为全部版本。
- 旧 v1 fingerprints 原样保留；新 event/commit-observation/byte-fallback 身份还需兼容覆盖键。
- 普通 search/brief/expand 不返回 blocked versions；历史诊断读取原文需独立受信权限，不是模型任意路径读取器。
- 对已排队或正在请求的作业，领取与发布都要重查屏障；当前请求已发送的外部数据无法靠本地 forget 撤回。
- 本方案是软遗忘＋防重学，不提供物理擦除或供应商删除保证。备份保留期限和未来物理清除流程另行授权。

## 9. T8：一次性接班

1. 热库检查当前 side/session/binding_generation；读取实时任务事实。
2. 记忆库只读选择符合范围的当前版本，区分 verified/candidate/stale/conflict。
3. 在原总预算内优先呈现少量有效结论与关键任务，保留展开索引。
4. 构造完整序列化包，再尝试插入三元组唯一回执；仅 INSERT 胜者返回一次性包。
5. 内存库失败不撤销热库已经成功的 takeover；空侧不消耗回执。

接班包是跨库观察，非全局事务快照。时间戳和热库事件水位应随包返回；执行任务前仍需热库确认。回执证明服务器已准备结果，不证明客户端收到；响应丢失使用主动 brief。

## 10. 查询、分页与索引

### 查询目录

| 名称 | 目的 | 关键索引/约束 |
|---|---|---|
| list_candidates / scanned_tail | 每侧当前记录与文本筛选 | memory_records_active + PK 版本关联 |
| topic_candidates | 同主题候选/冲突 | memory_records_topic，主题不唯一 |
| task_provenance_walk | 任务证据及其派生版本 | evidence_task_lookup、provenance_evidence_reverse、provenance_parent_reverse |
| evidence_dependents | 来源失效影响 | provenance_evidence_reverse |
| latest_verification | 当前版本的最新核验 | verification_latest |
| due_jobs / claim_job_cas / expired_jobs | 领取与租约恢复 | jobs_due、jobs_one_running_side |
| publication_receipt | 重试取回原结果 | publication PK + job PK |
| injection_receipt | 一次性接班判断 | injection 三元组 PK |
| queue_counts / source_gaps | 只读 status | job/stream 的 side 前缀索引或PK |
| existing_reservation / dispatch_once | 预约和发送幂等 | ledger PK + 状态/revision CAS |
| admission_day_usage / active_slots | 用户日预算与并发 | budget_day_admission、budget_active_slots |
| call_audit | 单作业逐次调用 | budget_job_audit |

### 有界查询与接口变化

- 新分页以 `(created_at_ms,record_id)` keyset 为主，固定排序，单页 limit≤100，单次 scan_limit≤1000；cursor 包含过滤条件摘要与格式版本，side 仍由认证绑定取得。
- list_candidates 满一页时，下次 cursor 使用最后返回项；不足一页时使用 scanned_tail。**不能总取扫描尾部，否则会跳过超出 limit 的匹配项。** 两条查询在同一只读事务观察。
- 无匹配但扫描未结束也必须返回 nextCursor；不把部分扫描的条数当精确 total。
- 新响应建议声明 `pageVersion:2, items, nextCursor, total:null, totalExact:false`；旧 limit/offset 请求由明确兼容适配处理，超过约定扫描上限给出显式限制。这个接口变更需在后续四端实施任务里同步，不能偷偷沿用“total 精确”的旧承诺。
- 写入期间的分页是弱一致、稳定排序遍历，不承诺跨请求 MVCC 快照；需要可重复导出时使用快照数据库或专用导出事务。
- task_provenance_walk 最多读取 walk_limit≤1001 个唯一版本；达到边界时标 `provenanceTruncated`，不能声称全闭包完整。原型查询验证了小图语义，大图性能是后续门禁。
- SQL 的低成本引用检查与宿主的完整 effective 状态分开；不要仅凭 view 的 declared_verification 就注入“已核验事实”。

### 为什么首版不选 FTS5

普通 SQL 的范围/状态/主题索引解决主要查询；有界文本包含保持可解释。FTS5 的分词（特别是中文）和当前 substring 语义不同，还要处理内容版本、遗忘和索引一致性。当前没有生产规模证据证明收益，先不新增索引真相或维护路径。

后续若数据量证明需要 FTS5，只作为可重建派生索引：每条索引带 record/version/side，查询仍经过 provenance/forget/validity 过滤；embedding 不在此设计范围。

## 11. 只读诊断与一致性审计

诊断输出应区分“当前值”“历史证据”“未知/缺口”：

- family、版本、最低读写版本、mode、迁移 checksum、导入 manifest。
- `integrity_check` / `foreign_key_check`，未知旧表、重复别名或缺失 FK 目标。
- 遗留 draft、回执存在但 job 未 succeeded、输出计数不符、running job/attempt fence 不符。
- memory planned/reserved 与 budget ledger 的差异、到期槽、unknown 请求和保守扣额。
- 流缺口、历史原文不可达、memory 游标超出恢复后热库水位。
- 排队时长、失败码、legacy_done/quarantined 数量、各类记录/正文/WAL 大小。

诊断只读，不能自动删除未知表、复活失败作业、归零预算或重新授权宿主路径。低频后台失败不反复向主会话发送维护消息。
