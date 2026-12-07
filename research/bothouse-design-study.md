---
title: BotHouse 设计深度研究
subtitle: 从现有 Agent 到可追踪的团队协作
lang: zh
template: doc
theme: blueprint
版本: Release v0.1.104
提交: c080b5551ba046bec17bbd6180a053f8255b7fc6
---

BotHouse 在认领工作区时记录任务归属，接收结果后安排验收，发送任务文本时要求平台回执。多入口共用这套机制，也给状态同步和故障恢复带来了维护成本。

研究依据为固定提交的源码与隔离环境测试。真实模型与聊天平台的联调留待验证。

## A 它解决什么问题

### 产品定位

它给用户已有的 Claude Code、Codex、Gemini、DSH 提供共同协作入口。成员各自保留身份、后端与会话，在频道里接话、派工和交回。长期经验进入可检索的 wiki。

这是面向持续协作的运行层。成员可以间隔多轮接续任务，其他成员仍能查到任务归属、进展和交回结果。

| 设计选择 | 带来的价值 | 相应代价 |
| --- | --- | --- |
| 频道作为统一入口 | 用户沿用聊天、点名、回复的习惯 | 指令、讨论和外部内容混在同一消息流 |
| 成员身份独立于模型 | 同一种 CLI 也能组成多角色团队 | 同模型成员仍可能有相同判断偏差 |
| 主频道负责协调，工作区负责执行 | 大量执行过程可以离开公共讨论 | 用户需要理解工作区、交回和验收 |
| 复用现有 CLI 与 ACP | 保留现有工具、登录态和原生会话 | 各后端的恢复、审批和事件能力不同 |
| wiki 保存长期经验 | 记忆可读、可编辑、可追溯 | 需要整理、纠错、权限与成本管理 |

协作界面能显示谁在执行、进展如何、等谁决定。聊天回复、工作区报告和任务卡各自承担不同的交互职责。

### 适用边界

- 已有 CLI 工作流的小团队、需要跨会话记忆的项目和个人工作台，可以直接利用现有协作设计。
- 共享主机部署需要单独配置系统账号、工具权限、目录和记忆访问。
- 互不信任的角色或强审计场景，需要补齐凭证签发和审批约束。

源码入口：[产品目标](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/docs/GOALS.md)，[同模型多成员指南](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/docs/single-cli-team.md)。

## B 架构边界是否合理

```flow LR
聊天平台 -> 平台适配器: 消息与身份
DSH 频道服务 -> 平台适配器: cloud_web 协议
自建网页 hub -> 平台适配器: cloud_web 协议
平台适配器 -> *Engine: 统一入站
Engine -> Agent 适配器: 会话与事件
Agent 适配器 -> 本机 CLI 或 ACP: 执行
Engine -> gate 服务: 接话与上下文
gate 服务 -> Markdown wiki: 检索
会话整理程序 -> Markdown wiki: 更新
```

图中省略输出回流。DSH 频道服务和自建网页 hub 是不同实现，共用 cloud_web 接入协议。

### 稳定的边缘接口，集中的核心协调

`Platform`、`Agent`、`AgentSession` 是关键接口。平台和后端适配器依赖 core，彼此不直接依赖。core 通过接口调用它们，避免逐个平台与逐个模型组合实现。

平台适配器负责身份与消息，Agent 适配器负责进程、会话和事件。卡片、附件、引用回复和严格恢复由可选能力接口声明。功能是否可用取决于对应入口和后端。

| 模块 | 权威职责 | 研究判断 |
| --- | --- | --- |
| Go `bridge/core` | 消息主链路、会话、任务、团队、管理与向导 | 协调集中，状态耦合也集中 |
| `bridge/platform/*` | 平台身份、消息和交互能力 | 扩平台时较少触碰 Agent 协议 |
| `bridge/agent/*` | CLI 或 ACP 启动、事件、恢复、审批 | 保留原生能力，需要能力契约测试 |
| Python gate | 接话判断、上下文、任务板脚本、记忆排序 | 能独立迭代，但增加进程与协议边界 |
| Python wiki | 会话导出、整理、反思和主题页维护 | 长期经验独立于某个模型会话 |
| Node DSH collab | 频道、消息、成员和协作页面 | 作为适配层复用桥的团队逻辑 |
| role-household、角色插件与集成 | 自建入口、语音设备、角色事件和外部扩展 | 体现扩展能力，也扩大维护范围 |

### DSH 的关键选择：减少重复的业务权威

DSH 插件把成员交给桥运行，将频道消息和成员保存在 SQLite。团队派工、工作区和任务板由桥负责。`bridge-tasks.mjs` 负责将任务板映射到频道页面。模型上下文仍保存在后端会话中。

接入 cloud_web 还需要对齐历史接口、消息字段、预览回执和平台能力。每项能力都应对应协议测试。

源码：[接口定义](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/core/interfaces.go)（`Platform` 第 10 行，`Agent` 第 630 行），[消息主链路](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/core/engine.go)（`handleMessage` 第 1455 行），[DSH 适配层说明](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/dsh/collab/README.md)（第 3 行），[任务板映射](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/dsh/collab/bridge-tasks.mjs)。

## C 任务闭环是最有价值的设计

### 从聊天承诺转向明确状态

`TeamTaskState` 有七个状态。图中展示主要路径，完整转换规则见源码。

```flow LR
派工 dispatched -> 执行 working: 首次进展
执行 working -> 交回 returned: 提交结果
交回 returned -> 关闭 closed: 接受或终止
交回 returned -> 派工 dispatched: 退回重做
执行 working -> 提问 asking: 等待答复
提问 asking -> 派工 dispatched: 继续任务
执行 working -> 暂停 paused: 释放工作区
暂停 paused -> 派工 dispatched: 恢复
执行 working -> 失败 failed: 失败交回
失败 failed -> 派工 dispatched: 重新派发
```

这里有两个关键实现。

第一，任务通过任务板 ID 绑定工作区。认领时，任务状态、交接和工作区归属写进同一个文件，再原子保存。它避免了“一处认领成功，另一处仍然空闲”的局部更新。

第二，状态来自显式事件。代码注释记录过四处状态不一致的实际故障。当前设计用集中转换函数约束流转，减少从回复文字和标题中猜状态。

### 三种状态各有用途

| 状态层 | 关注的问题 | 不能据此推断 |
| --- | --- | --- |
| `TeamTaskState` | 团队任务是否在工作区、交回或暂停 | 外部成果已经生效 |
| 公开 `TaskState` | 已接收、进行中、等待、结果就绪、完成 | `result_ready` 就是真人验收 |
| `FactStage` | 已改代码、开 PR、CI 通过、合并、部署、真人验收 | 前一阶段自然包含后一阶段 |

我认可这种区分。协作状态与交付事实回答不同问题。下一步应明确每层权威和投影关系，避免再产生一份可独立修改的镜像。

### 验收有机制，也有降级

验收分配会考虑作者、指定审查人、负载和额度。候选忙时可开旁路会话。没有其他可用候选时，代码允许作者在新会话复核。

单角色团队也能完成复核。作者开新会话后仍承担验收，独立性限于上下文。作者识别使用负责人文本中的名称匹配，角色改名会影响识别。

另有中文正则守卫，用于拦下“尚未核完却放行”的报告。它能减少某类明显失误，无法证明需求已满足。

可以用稳定 ID 记录作者和审查人。验收策略明确选择“允许作者新会话”或“必须不同角色”，并在任务卡上显示实际采用的方式。

源码：[任务状态及转换](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/core/team_task_state.go)（第 12、29、79、95 行），[原子认领](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/core/team_workspace.go)（第 1418 行）。

[公开任务与事实阶段](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/core/model/task.go)（第 14、28 行），[验收分配与降级](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/core/team_task_review.go)（第 349、372、466 行），[报告措辞守卫](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/core/team_report_verdict_gate.go)。

## D 可靠性设计重视外部副作用

### 恢复执行与重新执行分开

`TurnJournal` 在轮次开始时持久化记录。正常结束后删除，中断时保留供恢复。排队消息也有持久化副本。

CLI 会话、桥的日志和外部平台各有自己的提交点。恢复时需要按这些边界判断哪些操作已经完成。

### 文本交付显式保留 unknown

绑定任务的文本发送，先保存正文、分片与投递 ID，再进入发送。

```sequence num
participants: 任务日志, 桥, 平台
桥 -> 任务日志: 持久化正文与 pending
桥 -> 任务日志: 记录 sending
桥 -> 平台: 发送一个分片
平台 --> 桥: 回执或错误
桥 -> 任务日志: sent、pending、rejected 或 unknown
note 桥, 平台: 传输错误不能证明平台未收到
```

| 机制 | 作用 | 边界 |
| --- | --- | --- |
| 投递 ID 与正文哈希 | 相同请求可以查询既有记录 | 不同内容不能复用同一个 ID |
| 非空平台回执 | 防止把空返回记作成功 | 依赖平台实现真实回执 |
| 明确未受理才重试 | 减少重复发送 | 不确定交付需要处置 |
| 中断后标记 `unknown` | 承认“已发送但未记账”的窗口 | 不能自动知道用户是否看见 |
| 人工处置需附证据 | 保留确认依据 | 证据仍需要可信操作方提供 |

网络异常时保留 `unknown`，可以减少重复发送。`ResolveTaskText` 只允许在该状态确认已发或未受理。

此机制仅用于绑定任务的文本。普通回复、任务卡、工作区交回、原生 DSH 和语音各有交付路径。

### 本地持久化也有运行前提

DSH 使用 SQLite，并有单实例锁测试。桥的文件状态则依赖单个数据目录由一个桥进程写入。原子替换保护单次落盘，不提供跨进程的分布式事务。

桥不可用时，DSH 任务接口返回空任务列表。界面因此无法区分没有任务与任务数据暂不可读。

可增加独立的可用性字段。读取失败时保留最近快照并显示更新时间和故障原因。

源码：[轮次日志](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/core/turn_journal.go)（第 17 行），[任务文本交付](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/core/task_text_delivery.go)（第 13、59、135 行），[交付范围](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/docs/TASK_TEXT_DELIVERY.md)，[DSH 空列表行为](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/dsh/collab/plugin.mjs)（第 630 行），[本地数据存储](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/dsh/collab/store.mjs)。

## E 记忆设计有特色，反馈质量仍需验证

```flow LR
原始会话 -> 导出与整理
导出与整理 -> 主题 wiki: 来源与历史
主题 wiki -> 检索与过滤
检索与过滤 -> 本轮上下文
本轮上下文 -> 引用记录
引用记录 -> 结果反馈: 用户纠正与机械信号
结果反馈 -> 检索与过滤: 调整排序
```

### 值得借鉴的部分

记忆以 Markdown 主题页保存，支持角色 wiki 与主 wiki。它独立于后端会话，可人工检查、修改和追溯。整理流程也强调区分长期事实与需要即时查询的运行状态。

检索先使用逐行 BM25 和中文分词。配置向量后，`match_wiki` 用 RRF 融合结果。随后结合相关性、项目、记忆评分及过滤规则选取上下文。

记忆条目七天内保留原权重，之后每十四天减半，最低保留 0.3。匹配用户定案或常驻规则的内容保留原权重。

角色自报引用只留下引用记录。排序采用外部结果信号和 Wilson 下界。低分内容折叠，历史内容可保留供回查。

### 最需要验证的是归因

`score_night.py` 把用户下一句是否纠正作为结果信号。返工、hook 拒绝和命令失败也可形成负反馈。

| 当前信号 | 可以说明什么 | 不能直接说明什么 |
| --- | --- | --- |
| 用户下一句没有纠正 | 未观察到立即纠正 | 记忆正确、成果合格 |
| 用户下一句纠正 | 本轮有内容需要修正 | 所有被引用记忆都错误 |
| 命令失败或任务返工 | 执行遇到问题 | 问题由检索记忆导致 |
| 条目获得正反馈 | 该条目历史表现较好 | 换项目后仍然适用 |

分数跨角色、跨频道共享，能传播经验，也会传播归因偏差。内容哈希参与条目标识，改写后的反馈继承还需要明确规则。

这套系统能追踪记忆来源、引用和反馈。回放评估仍需量化这些信号对任务表现的影响。

### 我会怎样验证它

可以建一个固定的脱敏回放集，覆盖用户约定、过时状态、冲突记忆和错误教训。分别评估关闭长期记忆、只用 BM25 和启用完整策略三种配置。

记录答案来源正确率、过时记忆误用率、错误跨频道传播率、注入 token 数和用户纠正率。将“明确验收”“无纠正”和“执行失败”分开统计。用户没回应的轮次保留为未知。

### 默认行为需要分入口说明

向导默认给新角色准备记忆和反思。已有用户主 wiki 只供检索。gate 在仅点名模式仍可提供上下文。语义自动接话需要配置判断模型。底层 API 兼容旧默认与已保存配置。

源码：[wiki 流程](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/contrib/wiki/README.md)，[检索融合](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/contrib/gate/ctxsvc.py)（第 709 行），[衰减规则](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/contrib/gate/wiki_search.py)（第 18 行）。

[共享评分](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/contrib/gate/forum_scores.py)（第 14 行），[反馈归因](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/contrib/gate/score_night.py)（第 2 行）。

[角色记忆默认值](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/core/rolewiki.go)（第 3 行），[gate 模式](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/core/setup_wizard.go)（第 83、94、2073 行）。

## F 权限设计方向正确，调用方绑定需要补齐

### 有价值的权限分层

系统区分平台真人、机器人、定时任务和本地输入。桥能按轮次签发五分钟有效的 Ed25519 凭证。参考关口 `bothouse guard` 验签后，按平台账号和管理员策略执行固定命令，并写审计。

主动接单另有 `off`、`observe`、`auto` 模式。授权来自可信入口和确定规则。wiki、gate 或外部上下文不能自证真人授权。

模型解释请求，关口检查可信身份和可执行动作。部署时由管理员保护签名私钥、策略和工具权限。

### 本次发现的具体边界

```callout warn 身份凭证接口缺少请求者与会话的绑定
`identity.sock` 以 0666 开放。取凭证接口接收项目名和会话名，随后调用 `IssueCallerToken`。这条路径没有把连接进程绑定到目标会话。
```

`handleIdentityToken` 根据查询参数选择 Engine。`IssueCallerToken` 检查轮次是否有效，再签发凭证。该路径缺少对端身份校验和会话专属凭证。

因此，身份签发依赖 socket 访问控制与本机信任。分开桥与角色的系统账号可以保护私钥，跨角色取证仍需独立的调用方绑定。

此结论来自源码检查。当前环境缺少 Go，动态验证尚未完成。

若目标只是单个可信用户的本机工作台，信任前提较宽。若目标是互不信任的角色或多人权限隔离，应在部署前解决此处。

建议先选一种绑定机制。可将 OS 对端身份映射到允许访问的项目。也可给每轮工具注入专属 capability，禁止跨会话使用。需要限制具体动作时，再增加动作摘要绑定。要求一次性操作时，由关口记录并消耗 nonce。

### 其他保证也要标明层级

| 机制 | 实际能提供的保证 | 所需前提 |
| --- | --- | --- |
| 独立会话 | 上下文与会话号分开 | 共享文件、工具和 wiki 仍可能传递信息 |
| 频道隔离 | 限制指定入口读取记忆、任务与会话 | 该功能默认关闭；OS 文件权限另行落实 |
| CLI hooks | 在已接线工具入口检查规则 | 角色不能自行绕开或改写配置，才有强约束 |
| 短期签名凭证 | 证明桥记录的轮次发起人 | 签发者可信，凭证取得方式也须受控 |
| `guard` 固定动作表 | 按可信身份限制可执行命令 | 密钥、策略、审计和实际权限由管理员保护 |
| 自然语言验收规则 | 拦截已知形式的不合格报告 | 不能代替语义验收或工具结果校验 |

文档已经明确指出同账号可读私钥、凭证可在有效期内重放。这些限制不应在产品表述中被“有签名”“有 hooks”掩盖。

源码：[身份接口](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/core/identity_api.go)（第 24、35、58 行），[凭证签发](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/core/caller_identity.go)（第 284 行），[关口与信任前提](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/docs/CALLER_IDENTITY.md)（第 126 行），[主动授权](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/docs/PROACTIVE_AUTHORIZATION.md)，[频道隔离](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/docs/CHANNEL_ISOLATION.md)，[hooks 边界](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/contrib/hooks/README.md)。

## G 我会按什么顺序改进

### 先降低状态认知成本

在 `bridge/core` 及子目录中，478 个非测试 Go 文件共有 152788 行，653 个测试 Go 文件共有 151189 行。统计含空行与注释。

核心同时承担运行时协调、管理配置和平台能力适配。跨状态恢复需要协调这些职责，改动时应优先检查权威记录和恢复顺序。

我会先补一张权威状态表：每个实体由谁写、哪些地方只是投影、恢复时读哪份记录、失败时允许怎样推进。再沿已有职责边界拆分任务转换、交付、授权和安装向导。保留 Engine 作为协调入口，逐步缩小它需要直接知道的细节。

### 改进优先级

| 优先级与条件 | 具体动作 | 可检查的完成标准 |
| --- | --- | --- |
| P0：用于不可信角色或多人权限隔离前 | 给身份取证绑定请求者与目标会话 | 角色 A 无法取得 B 的活跃轮次凭证 |
| P1：提升任务流程可信度 | 使用稳定作者 ID，公开验收降级策略 | 必须独立验收的任务无法由作者放行 |
| P1：改善运行诊断 | 区分空任务板、不可用、过期快照与 unknown 投递 | 断桥不会被显示为“没有任务” |
| P1：降低状态维护成本 | 明确权威记录、投影和恢复顺序 | 同一场景无须独立修改多份业务状态 |
| P2：验证记忆收益 | 弱反馈分层，加入固定回放集 | 能量化过时记忆误用与错误传播 |
| P2：收敛安装和发布契约 | 统一入口说明，核对生成资产与源码版本 | 发布包能力可检查，失败步骤能被识别 |
| P2：控制团队运行成本 | 按任务统计协调、执行、验收、记忆整理开销 | 能比较同任务单成员与团队模式的收益 |

这些是研究建议，没有修改项目实现。

### 打包和文档的一致性应当成为验收项

发布流程先生成 DSH 插件资产，再将它们嵌入 Go 二进制。嵌入目录在 Git 中只保存安装脚本。完整插件需要独立的构建步骤。

JiuwenSwarm 插件按版本和文件哈希应用补丁。两者不匹配时，人设和记忆改为消息前缀。新增上游版本时需要更新兼容规则。

`GOALS.md` 对基础向导与记忆的描述比当前角色 wiki 默认行为更保守。`dsh/README.md` 保留早期原生成员路径，`collab/README.md` 已说明成员交给桥。可以按入口生成能力表，减少默认行为的文档偏差。

最值得移植的四个点是：任务与执行资源原子认领、结果就绪与验收分离、显式 unknown 交付、带来源的长期记忆。移植时应保留各自前提，避免把局部机制宣传为全系统保证。

源码：[架构与模块职责](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/docs/ARCHITECTURE.md)，[DSH 嵌入前提](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/core/setup_dsh_embed.go)（第 24 行），[资产生成脚本](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/dsh/scripts/bundle.mjs)，[发布流程](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/.github/workflows/release.yml)，[JiuwenSwarm 兼容边界](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/jiuwenswarm/plugin-pkg/README.md)。

## H 验证结果与研究范围

### 固定研究版本

研究使用 `zuiho-kai/bothouse` 的 `Release v0.1.104 (#2678)`，提交为 `c080b5551ba046bec17bbd6180a053f8255b7fc6`。

项目源码在独立研究副本中保持干净。全部源码链接固定在研究提交。

### 实际运行的检查

| 测试范围 | 数量 | 本轮结果 |
| --- | --- | --- |
| gate 上下文 `test_ctxsvc.py` | 61 | ok 全部通过 |
| 记忆论坛 `test_memory_forum.py` | 11 | ok 全部通过 |
| 点名与接话 `test_gate_addressee.py` | 67 | ok 全部通过 |
| 夜间评分 `test_score_night.py` | 8 | ok 全部通过 |
| 任务板 `test_board.py` | 54 | ok 全部通过 |
| 频道隔离 `test_channel_isolation.py` | 9 | ok 全部通过 |
| 向量检索 `test_vector_search.py` | 3 | ok 全部通过 |
| wiki 限额 `test_wiki_limits.py` | 1 | ok 通过 |
| DSH 单实例锁 `instance-lock.test.mjs` | 13 | ok 全部通过 |
| DSH 桥二进制选择 `bridge-bin-2366.test.mjs` | 2 | ok 全部通过 |
| DSH 任务板 `bridge-tasks.test.mjs` | 5 | warn 4 项通过，1 项启动超时 |

Python 共 214 项通过。DSH 共运行 20 项，19 项通过、1 项在子进程启动阶段超时。

直接加载 DSH 插件时得到 `ERR_MODULE_NOT_FOUND: Cannot find package 'ws'`。HTTP 任务板集成测试仍待安装对应依赖后验证。

Python 测试使用临时数据与替身模型。DSH 测试使用临时目录、内存数据库及测试替身。结果覆盖表中的局部机制。

### 尚未验证的内容

- 环境没有 Go，未运行 Go 测试或完整构建；`bridge/go.mod` 要求 Go 1.25.0。
- 未运行完整 DSH Host、前端构建和真实浏览器任务流程。
- 未调用真实 Claude、Codex、Gemini 或 DSH 模型。
- 未连接真实聊天频道，未测试生产升级、部署和长时间故障恢复。
- 未动态复现身份取证边界，未开展完整安全审计。
- role-household、JiuwenSwarm、设备与插件仅做职责和接入边界核查。

因此，本报告对接口、状态、回执和评分实现的判断有源码依据。对任务质量、吞吐、成本、记忆收益和部署安全性，还需要相应环境中的验证。

本地验证记录：`research/bothouse-validation.json`、`research/bothouse-validation.log`、`research/bothouse-dsh-validation.json`、`research/bothouse-dsh-validation.log`。
