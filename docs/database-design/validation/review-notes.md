# 单次独立复核与修正记录

本轮只有一次可选独立静态复核。复核者只读设计包，没有执行测试、修改文件或连接真实库。其结果为：发现2项 P1设计矛盾和3项 P2验证边界问题。协调者按已批准的设计包范围修正，并执行下列回归；没有声称复核者做过二次复审或批准上线。

## P1 · 发布后未引用输入的遗忘依赖

**原问题**：发布前检查整批 inputs，但发布后默认只沿模型声明的 provenance 遗忘。模型可以读取 E1/E2、只引用 E1，忘记 E2 后原输出仍可见。

**修正**：增加 `memory_effective_provenance` 派生视图，合并显式引用、origin_job 的全部冻结 inputs 和 parent targets。检索屏障、遗忘、有效性和任务展开都使用完整依赖；不重复存每份正文。核验-only 作业的有效性同样复查其全部输入和目标。

**回归**：`review-regressions.test.mjs` 中发布后遗忘未引用输入、未引用父版本、verification-only 失效和旧自身版本历史 context 测试。作业未 succeeded 的模型版本不能进入普通可见视图。

## P1 · 跨库恢复缺少用量/输出持久事实

**原问题**：call 仅保存 success 状态，publication 只有摘要；崩溃后无法恢复已知实际超额用量，也不能恢复尚未发布的模型正文，原故障矩阵却暗示可以。

**修正**：memory_calls 增 actual input/output、usage_source、error_code，作为可幂等重放的用量回执；预算总账仍在 budget。明确不额外持久化一份未发布模型正文。正文丢失时结算已知用量，在上限内新尝试；不凭 success 状态编造原输出。故障矩阵已收窄相应承诺。

**回归**：用量210大于预约150，在 publication 后、budget结算前模拟中断；恢复函数只读两库与 call ID，最终仍扣210且不重复扣。另测响应用量已存但无publication，不生成任何虚构记忆。

## P2 · task_id 变化被正文去重吞掉

**原问题**：同源、同正文、同redaction版本，但task_id从1变2时复用了旧证据。

**修正**：快照复用也要求 task_id 一致。归属变化新建不可变观察版本，旧关系仍可追溯。

**回归**：相同文字的提交观察生成 task1/task2 两个快照，current_revision=2；按任务关系查询使用独立关系列和索引。

## P2 · 无法给已经过时的依赖追加 stale

**原问题**：构造核验记录时无条件要求依赖新鲜，因而“报告过时”本身抛 stale 异常。

**修正**：verified 仍强制 freshness；stale/conflict/rejected 可以记录观察到的失效 pins 和理由。basis 中同时保存 pins 与摘要。

**回归**：先核验、再推进来源头，可以追加 invalidation/stale；同一旧版本不能再次伪装成 verified。

## P2 · Date.parse 自动归一非法日期

**原问题**：`2026-02-30…Z` 被归一到3月，违背严格历史时间保留。

**修正**：已知旧格式限定 canonical UTC毫秒ISO；正则、safe integer、非负及 toISOString 完全回比全部通过才接收。其他语法和非法日历日期隔离，不自动纠正。

**回归**：非法日期及缺时区输入均原子拒绝，旧值、目标空库和导入摘要不改变。

## 额外的直接验证修正

- 新查询测试曾出现53/54通过：SQLite在小夹具上从provenance侧走PK连接，没有使用预期任务索引。检查实际 EXPLAIN 后改为覆盖 task_id/evidence_id 索引与受控连接顺序，保留索引断言，不假造数据量让测试通过。
- quarantined 空清单也必须通过入队非空守卫，不能从该状态绕过 draft 检查。
- 容量回滚夹具加入真实游标更新，再证明 quota失败回滚游标与证据。

最终测试结果与执行边界见 `05-validation-and-rollout.md`。这些修正不涉及已安装业务代码。
