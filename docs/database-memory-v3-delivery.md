# 数据库治理与侧记忆 v3 · 实现交付

任务：CoWork #11。实现基线：`e02f781f69cb51a3009840d3ec3624ba55ef569e`。
本说明记录提交前亲自执行的验证；提交、合并、推送以 CoWork/Git 的真实记录为准，不把构建或本地测试当作部署。

## 已实现

- 四个 SQLite 域的版本、family、元数据、迁移账本、只读/写入连接与维护围栏。新空库原子初始化；旧库、未知 shape 或迁移中状态拒绝自动升级。
- memory v3：稳定侧身份 `channel + side_id`、不可变来源快照与记录版本、完整输入依赖、旧 ID 精确映射、软遗忘墓碑及防重学。
- 侧知识候选/核验/过期/冲突状态与生命周期分离。允许列表仅观察 Node/平台及 package 配置，不执行脚本；任意正文不能借结构化真实命题获得核验背书。
- 冻结作业、递增 fence、绑定 session/generation、逐次模型 call、原子发布回执和有界恢复。独立后台调度，不新增主会话唤醒或逐轮注入。
- budget v1：每次主调用与显式 fallback 独立预约/dispatch/结算；持久化已知用量，未知与部分用量保守计费，过期不退款。
- 四端共用 `brief/search/expand/note/forget/status/facts/verify`；有界 keyset 查询、非精确总数、明确 coverage/gap；展开源内容再脱敏。
- 真实 Git 提交修订流、登记工作树水位与权限检查保持热库权威，不造提交或把记忆当任务状态机。
- 显式诊断、WAL 一致备份、真实旧库影子转换、整组校验、持久切换日志与崩溃恢复；放行后禁止旧备份覆盖回滚。

## 最终验证（分开列示，不重复加总）

| 检查 | 真实结果 |
|---|---|
| `npm test`（稳定代码） | **392/392，通过；0 失败，0 跳过** |
| `node --test test/memory-v3.test.ts test/memory-jobs-v3.test.ts test/memory-budget-v1.test.ts test/database-maintenance.test.ts` | **76/76，通过**，为全量测试的子集 |
| `node desktop/build.mjs --no-reload` | 通过；`updatedSshCli:false`、`reloadedPublishers:[]` |
| `git diff --check`、新增运行时/维护模块 `node --check`、维护 CLI `--help` | 通过 |
| `node --test docs/database-design/validation/*.test.mjs` | **65/65，通过**；仅设计协议验证，不代替运行时测试 |
| `node docs/database-design/validation/catalog.mjs --check` | 通过：memory 19 表、budget 4 表 |
| `node docs/database-design/validation/package-check.mjs` | 通过：27 文件、16 内部链接、schema hash、7 HTML panels |
| 主目录及原研究资料保护快照 | **70/70 文件哈希未变** |

此前诊断全量为 366/381，有真实失败，已定向修复，不能把该轮称为通过。最终稳定全量另行实跑为 392/392。
首次合并门禁的 `npm test` 失败：集成 checkout 位于 `~/.pi/.../integrations`，维护测试把 fixture 放在 checkout 内，触发了禁止生产根目录维护的保护。最小修复仅将维护测试的临时库改放 `os.tmpdir()`，没有放宽运行时围栏；修复后重新实跑维护 22/22 与全量 392/392。合并门禁是否通过仍以随后 CoWork 事件为准。
测试使用临时数据库与本地模拟模型，不代表真实供应商、全部宿主 UI 或生产迁移实测。原有 watcher 在最终全量中已通过。

## 一轮独立复核及修复

1. **P1：次级 event 遗漏 task-wide 遗忘别名。** 所有来源引用现在使用相同别名扩展；发布后遗忘次级事件所属任务会隐藏只引用主 message 的派生记录。
2. **P1：真实结构化命题可错误核验无关正文。** 允许列表核验只接受精确、确定性的命题正文；无关正文保留 candidate，不能进入 `verifiedFacts`。格式与示例见 [README](../README.md)。
3. **P2：仅有旧 Desktop SSH cursor 时未阻止从零采集。** 迁移器与运行时共用历史键推导；保留旧 offset/gap，未显式核对前拒绝推进；有界查找未完成时也不放行。
4. **P2：部分 token 用量遗漏未知分量预约。** 缺失 input/output 各自采用对应预约值，再取总预约下限；保留安全整数检查，补日预算准入回归。

四项均有父任务亲自运行的定向回归，已纳入最终全量。本次只做一轮独立复核，不将其描述为未执行的生产审计。

## 保留边界与操作说明

- **未迁移现用库、未部署、未重启服务、未调用付费模型。** 未采用主目录未提交的 TCP/bootstrap/auto-resume 改动。
- 维护命令从完整源码 checkout 运行，需要源模块和 SQL 文件。见 [数据库维护说明](database-maintenance.md)；设计快照见 [设计包](database-design/README.md)。运行时 schema 的计费/安全约束已增强，不可用设计稿覆盖运行时 SQL。
- 维护工具当前是 **staging/offline-only**：默认生产状态根目录受限，无 production override；不存在生产切换就绪承诺。
- 旧采集水位保留 gap，**没有自动 cursor adoption/reconciliation 入口**；不得静默从零重采或取最大水位掩盖冲突。
- 停写证明依赖显式 writer/supervisor 清单、操作者声明及 Linux `/proc` 身份核对；sentinel 不是停止旧 writer 的证明。
- 软遗忘不是物理擦除，不能撤回已发给模型的数据，也不清理备份。
- 数据库幂等发布不等于供应商“恰好调用一次”。未发布模型正文不另存 BLOB；崩溃丢失正文只能保守结算并有界重试，不能声称恢复原输出。
- Desktop SSH 无公开自动跨机后台日志传输 API 的既有边界保持不变；已接入签名采集入口及不可达 gap，不借用未提交传输层。
- 主目录既有脏改动受到保护，不为同步 main 而覆盖、stash、reset 或 clean。
