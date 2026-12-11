// Generates design artifacts from reference DDL using IN-MEMORY SQLite only.
// --check compares existing generated artifacts; default writes only schema/* inside this package.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
const root=join(dirname(fileURLToPath(import.meta.url)),'..');
const glossary={
  actual_input_tokens:'供应商/CLI 实际报告的输入用量；未知保持 NULL，不填 0',actual_output_tokens:'实际报告的输出用量；未知保持 NULL',
  applied_at_ms:'迁移完成时间；只在迁移提交时记录',attempt_id:'本次执行尝试 ID；一个 job 可以有多个尝试',authored_by:'记录创建者的受信标识；仅审计，不授予权限',
  basis_json:'核验依据清单与依赖摘要，schema=1；不得存密钥或私有推理',binding_generation:'来自热库的绑定代际；与 session 共同决定一次性接班',
  call_id:'跨记忆库/预算库共享的全局唯一调用 ID；重试对账不能另造 ID',calls:'遗留日调用累计；不是补造的逐次调用',canonical_key:'按来源 kind 的规范身份编码，不能只用文件路径',
  channel_id:'频道稳定标识；跨库仅逻辑引用，不能代替受信绑定',charged_calls:'生成列：取消发送前预约为 0，其余为 1',charged_tokens:'生成列：取消为 0，否则取预约与已知实际总量的较大值',
  checked_at_ms:'核验时刻，不表示无限期有效',checksum:'迁移代码/定义校验和；不是数据导入摘要',completed_at_ms:'调用终态首次/对账完成时间，见状态协议',
  conditions_json:'版本化、允许列表内的精确匹配条件，不执行表达式',config_hash:'去除密钥后的该次模型配置快照摘要',content:'主要文本：episode 的 summary_short 或 knowledge 内容',
  content_hash:'规范快照或内容版本的内容摘要，算法见目标模型',created_at_ms:'创建 UTC 毫秒；不可用于替代单调执行 fence',
  current_revision:'来源当前最新观察快照 revision；不代表该事实已验真',current_version:'逻辑记忆当前内容版本；draft 时为空',cursor_kind:'sequence / byte / none，决定 position 的单位',
  details_json:'episode 结构化经过或 knowledge 补充元数据；payload_version=1',dispatch_at_ms:'在网络发送前持久标记的发送意图；不证明供应商已收到',
  edge_id:'某内容版本内的来源关系 ID',edge_kind:'supports / context / contradicts；引用作用不等于真实性',end_position:'该证据覆盖的流结束位置（半开区间）',
  ended_at_ms:'尝试终态时间',error_code:'有界枚举错误码，不保存原始异常/密钥/HTTP 响应体',evidence_id:'本侧不可变证据快照 ID',
  expected_revision:'发布目标记录的 CAS revision',expected_verification_seq:'冻结目标版本时最新核验序号，0 表示无记录',expected_version:'冻结目标内容版本',
  family:'数据库类型标识；防止把别的 SQLite 当本库',fence:'每次成功领取单调递增的执行代际，不回收/复用',fingerprint:'规范来源身份 SHA-256，不是内容 hash',
  fingerprint_version:'来源指纹算法版本；1 保留旧语义，2 为新身份规则',forgotten_at_ms:'首次遗忘时间；不能通过重复遗忘改写',gap_code:'来源不可达/身份不确定/迁移冲突代码',
  generation:'来源流文件/连接实例代际；不是侧 binding_generation',host_kind:'来源宿主 pi/desktop/desktop-ssh/antigravity',idempotency_key:'同侧作业去重键；同键不同清单必须报冲突',
  import_id:'旧日累计导入清单 ID',import_manifest_hash:'旧数据库导入清单摘要；与 schema 迁移 checksum 分离',imported_at_ms:'旧预算累计导入时刻',
  injected_at_ms:'服务器构造接班结果并占据回执的时间，不是客户端阅读确认',input_hash:'冻结输入/目标清单摘要，不含正文副本',input_index:'输入清单内稳定序号，从 0 开始',
  job_id:'本侧后台作业 ID',kind:'来源或作业类型；准确枚举以该表 CHECK 为准',knowledge_kind:'事实、规则、角色、决定、方法、教训、检查点；episode 必须为空',
  lease_owner:'当前 Worker 随机持有者 ID',lease_until_ms:'当前作业租约到期时间；不能仅凭 owner 判定可发布',legacy_attempts:'旧库已知累计次数，不能展开成虚构 attempt 行',
  legacy_id:'旧 episode/note 的不可变 ID',legacy_kind:'旧工具的记录类型，用于无歧义别名解析',legacy_state:'旧作业状态原值；导入后不得改写',
  lifecycle:'逻辑记录生命周期，和核验结果分离',locator_json:'定位和能力描述，不是授权；路径移动只更新定位',max_attempts:'作业固定尝试上限；显式重试另建 retry_of 作业',
  method:'核验方法；typed report 只保证来源类型，语义仍需受信检查',migration_key:'稳定迁移名，不以启动时间生成',min_reader:'最低允许读版本；普通查询不自动迁移',min_writer:'最低允许写版本',
  mode:'migrating / ready / read_only；新客户端必须先检查',model_profile:'生成此内容的模型 profile 标识，不保存凭据',next_attempt_at_ms:'下一次可领取时间，非模型调用保证时间',
  observed_at_ms:'证据观察时刻',ordinal:'一个执行尝试内的模型调用序号，从 1 开始；fallback 单独占一行',origin:'manual/model/legacy；均不天然等于已核验',
  origin_job_id:'产生该输出的本侧作业；非作业写入为空',output_hash:'规范解析输出摘要；同作业不同摘要不可作为幂等重试',output_index:'作业输出内稳定序号，从 0 开始',
  owner:'执行尝试开始时的持有者，审计值不变',parent_record_id:'作为证据的同侧记忆逻辑 ID',parent_version:'依赖的确切历史版本，不能只引用当前指针',
  payload_json:'已脱敏证据快照；schema 标记在 payload_version',payload_version:'载荷格式版本，与库 schema version 分离',policy_hash:'批次生成/发布规则摘要',
  policy_json:'冻结的批次/发布规则；非实时用户模型配置，不含端点密钥',position:'流消费位置，必须与证据同事务前移',predecessor:'迁移的前驱 schema version',
  profile_id:'该次调用实际选择的用户 profile；不借用主 Agent 隐式模型',provider_model:'实际指定的 provider/model 标识',published_at_ms:'受信宿主写入发布事务的时刻',
  reason:'兼容屏障原因，legacy_coverage 或 identity_upgrade',reason_code:'遗忘原因代码，不存自由文本隐私',record_id:'稳定逻辑记忆 ID，不随新版本变化',
  record_type:'episode 或 knowledge；不另造同义 note/fact 表',redaction_version:'证据脱敏规则版本',request_deadline_ms:'此次调用的绝对截止时间；重试不能延长原调用',
  request_hash:'脱敏请求内容及固定提示版本的摘要，不保存提示全文',require_current:'1=依赖最新观察/当前版本；0=历史快照引用，仍受遗忘屏障约束',
  reserved_at_ms:'预算准入时刻；决定 UTC 计费准入日',reserved_input_tokens:'保守输入 token 预约',reserved_output_tokens:'输出硬上限预约',reserved_tokens:'生成列：输入预约＋输出预约',
  result:'核验结果 verified/stale/conflict/rejected；无核验记录即 candidate',retry_of_job_id:'手动重试来源作业；不复活原终态和旧租约',revision:'可变行的 CAS 版本，每次允许更新递增',
  runner:'http 或 pi-cli，仅审计，不在数据库内执行',schema_version:'该 family 的目标结构版本',scope_hash:'scope_kind/key/conditions 的规范摘要',scope_key:'范围稳定键；不是自由文本标签',
  scope_kind:'side/host/repository；表示适用性而非跨侧所有权',session_id:'来源、执行尝试或接班会话；身份仍由热库验证',side_id:'服务端从热库认证得到的长期侧 ID；内部 FK 总是包含它',
  singleton:'仅允许值 1 的库元数据行',slot_owner:'用户级并发预约持有者',slot_until_ms:'并发槽到期时刻；到期释放不等于退款',snapshot_hash:'接班包完整序列化结果摘要，不是回执去重键',
  source_id:'稳定的外部来源逻辑 ID',source_identity:'该流实例身份，不随正常追加变化',source_kind:'任务创建/事件/提交修订/宿主日志/显式声明/旧导入',
  source_ref_json:'原始或规范来源引用，用于解释指纹；不是 FK 替代物',source_revision:'同一来源的不可变观察版本',start_position:'该证据覆盖的流起始位置（半开区间）',
  started_at_ms:'尝试开始时刻',state:'当前运行状态；准确枚举与转换见本表 CHECK/触发器及事务文档',store_id:'实际数据库实例标识，恢复后用来发现错库/错误备份组合',
  stream_id:'来源流一个实例的 ID',stream_key:'不含实例代际的来源流稳定键',superseded_by:'同侧替代逻辑记录 ID；不擦掉原内容版本',target_record_id:'内部记录墓碑目标；外部或孤立旧墓碑为空',
  task_id:'该快照关联的热库任务 ID；只作经授权验证的逻辑引用，缺失时为 NULL',
  target_version:'内部版本墓碑目标；空表示整条逻辑记录',tokens:'遗留日 token 预约累计，非真实供应商用量',topic_key:'可空的主题分组键；不据此强制语义去重',
  updated_at_ms:'运行行最近更新时刻',usage_source:'实际用量来源 unknown/provider/cli',utc_day:'UTC 准入日 YYYY-MM-DD；新调用由预约时间生成',
  valid_from_ms:'该内容适用的最早时刻',valid_until_ms:'可空失效时间，不能替代环境/证据变化复核',verification_count:'本次发布应包含的核验记录数',verification_id:'核验动作的幂等 ID',
  verification_seq:'核验追加序列；同版本最新结果按此选择，不按模型时间排序',verifier:'实际获授权核验者标识，不从模型输出接收',version:'本表的内容版本或迁移版本，见所在表职责',
  version_count:'本次发布应包含的内容版本数'
};
const roles={
  db_meta:'每库身份、版本、兼容围栏与导入清单。不是侧身份的第二份真相。',schema_migrations:'按版本追加的结构迁移台账。checksum 校验定义，不能覆盖历史。',
  source_streams:'统一来源流实例、游标与缺口。替代两套采集进度表达。',memory_sources:'外部来源的稳定身份与最新观察指针。',evidence_snapshots:'不可变、已脱敏证据；只在确有新观察内容时增加版本。',
  source_barrier_aliases:'让新细粒度身份继续服从旧墓碑；不是权限别名。',memory_records:'经历/知识的稳定身份和生命周期。',memory_versions:'不可变内容与适用条件。',
  memory_provenance:'内容版本到证据或已发布父版本的关系。',memory_verifications:'针对精确版本与条件的追加核验结论。',memory_tombstones:'持久来源屏障；孤立引用也必须保留。',
  memory_jobs:'冻结输入策略与可变调度状态。',memory_job_inputs:'输入快照的有序不可变清单，不复制正文。',memory_job_targets:'目标内容/记录/核验状态的 CAS 前置条件。',
  memory_attempts:'每次领取及其 fence 的独立审计。',memory_calls:'每次模型请求的运行状态和已知用量持久回执；准入与预算总账仍在预算库。',memory_publications:'一次作业发布的幂等回执，和输出/终态同事务。',
  memory_injections:'严格按侧＋绑定代际＋会话的一次性接班回执。',legacy_record_ids:'旧 ID 到新逻辑 ID/确切版本的永久解释，防旧链接失效。',
  legacy_budget_balances:'无法拆成明细的旧日累计，保守保留。',model_call_ledger:'单次调用从预约到结算的唯一账本；同时表达并发槽。'
};
function checks(sql){const out=[];const re=/\bCHECK\s*\(/g;let match;while((match=re.exec(sql))){let depth=1,quote=false,i=re.lastIndex;const start=i;for(;i<sql.length;i++){const ch=sql[i];if(ch==="'"){if(quote&&sql[i+1]==="'"){i++;continue;}quote=!quote;}if(!quote){if(ch==='(')depth++;if(ch===')'&&--depth===0)break;}}out.push(sql.slice(start,i));re.lastIndex=i+1;}return out;}
const inventory={};let md='# 目标数据字典（由参考 DDL 生成）\n\n设计稿；禁止直接用于生产迁移。字段意义、约束和索引均随 DDL 校验。业务事务/授权条件还必须遵守 02/03 文档。\n\n';
for(const kind of ['memory','budget']){
 const ddl=readFileSync(join(root,'schema',`${kind}.sql`),'utf8'),db=new DatabaseSync(':memory:');db.exec(ddl);
 const ddlHash=createHash('sha256').update(ddl).digest('hex');inventory[kind]={ddlSha256:ddlHash,tables:{},views:[]};
 md+=`## ${kind}.sql\n\nDDL SHA-256：\`${ddlHash}\`。\n\n`;
 for(const {name,sql}of db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()){
  assert(roles[name],`missing table role: ${name}`);
  const columns=db.prepare(`PRAGMA table_xinfo('${name}')`).all(),fks=db.prepare(`PRAGMA foreign_key_list('${name}')`).all();
  const indexes=db.prepare(`PRAGMA index_list('${name}')`).all().map(i=>({...i,columns:db.prepare(`PRAGMA index_info('${i.name}')`).all(),sql:db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(i.name)?.sql??null}));
  const guards=db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name=? ORDER BY name").all(name);
  inventory[kind].tables[name]={columns,foreignKeys:fks,indexes,checks:checks(sql),triggers:guards};
  md+=`### ${name}\n\n${roles[name]}\n\n| 列 | SQLite 类型 | 空值 / 主键 | 默认 / 生成 | 含义 |\n|---|---|---|---|---|\n`;
  for(const c of columns){assert(glossary[c.name],`missing column description: ${name}.${c.name}`);md+=`| ${c.name} | ${c.type} | ${c.pk?`PK ${c.pk}`:c.notnull?'NOT NULL':'NULL 可用'} | ${c.hidden?'生成列':c.dflt_value??'—'} | ${glossary[c.name]} |\n`;}
  if(fks.length){md+='\n外键（同 ID 表示复合 FK）：\n';for(const fk of fks)md+=`- ${fk.id}.${fk.seq}: \`${fk.from}\` → \`${fk.table}.${fk.to}\`；update=${fk.on_update}，delete=${fk.on_delete}。\n`;}
  const cs=checks(sql);if(cs.length){md+='\nCHECK 条件：\n';for(const c of cs)md+=`- \`${c.replaceAll('\n',' ').replaceAll('|','\\|')}\`\n`;}
  if(indexes.length){md+='\n索引 / 唯一约束：\n';for(const i of indexes)md+=`- \`${i.name}\`：${i.unique?'UNIQUE；':''}${i.partial?'部分索引；':''}(${i.columns.map(c=>c.name??'<expression>').join(', ')})${i.sql?`；\`${i.sql.replaceAll('\n',' ')}\``:''}。\n`;}
  if(guards.length)md+=`\n触发器：${guards.map(g=>'`'+g.name+'`').join('、')}。完整守卫 SQL 见对应 DDL。\n`;
  md+='\n';
 }
 inventory[kind].views=db.prepare("SELECT name,sql FROM sqlite_master WHERE type='view' ORDER BY name").all();
 md+='### 派生视图\n\n';for(const v of inventory[kind].views)md+=`- \`${v.name}\`：定义见 DDL；不是另一个可写事实源。\n`;
 db.close();
}
md+='\n## 契约提示\n\n- `current_revision` / `current_version` 的循环 FK 在事务结束时检查；业务必须按文档完成指针发布。\n- STRICT 不证明授权、内容真实性、hash 正确或外部来源仍可达，这些由受信宿主检查。\n- 复合 FK 防止本库内跨侧关联；热库与预算库之间没有假造的跨文件 FK。\n- 默认不删除证据、版本、墓碑、回执、调用账本；保留政策见 04/05。\n';
const artifacts=[['data-dictionary.md',md],['catalog.json',JSON.stringify(inventory,null,2)+'\n']];
for(const [name,content]of artifacts){const path=join(root,'schema',name);if(process.argv.includes('--check'))assert.equal(readFileSync(path,'utf8'),content,`${name} differs from current DDL`);else writeFileSync(path,content);}
console.log(JSON.stringify({mode:process.argv.includes('--check')?'check':'generate',memoryTables:Object.keys(inventory.memory.tables).length,budgetTables:Object.keys(inventory.budget.tables).length,artifacts:artifacts.map(([n])=>n)}));
