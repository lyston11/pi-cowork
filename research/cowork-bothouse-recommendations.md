---
lang: zh
template: doc
title: CoWork 可以向 BotHouse 学什么
subtitle: 先把下一步和验收依据放到同一张任务卡
source: BotHouse c080b55 · CoWork 当前工作树
---

## A 首做｜卡片显示当前责任方

BotHouse 把交回、提问和失败投影到「等你定」，把执行和暂停分开。CoWork 可沿用这种分组思路。CoWork 的任务双方都可以在已有授权内推进集成或关闭。用户待办限于已核实、只有本人能提供的操作或输入。

桌面端已展示创建侧、承接侧和阻塞摘要。任务模型还记录了前置动作的责任方、结果与复核状态。用这些字段派生「谁做什么」，先在卡片落地。用同一套派生逻辑生成待办筛选。

| 现有事实 | 建议显示 |
|---|---|
| 开放且可执行 | 承接侧 · 执行并提交 |
| 前置动作待处理 | 前置动作责任侧 · 完成动作，附依赖任务号 |
| 前置动作已报告就绪 | 请求侧 · 复核证据 |
| 已提交且待集成 | 任一获授权参与侧 · 核对交付并入队 |
| 集成排队或运行 | 集成队列 · 等待执行结果 |
| 已验证推送或纯材料交付 | 合资格参与侧 · 核对后关闭 |

前置动作变为就绪后，卡片应把下一步交回请求侧。发起侧暂停时，获授权的承接侧仍应看到自己可推进的集成。明确要求独立审查的任务应显示对应待办方。

[BotHouse 看板分组](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/dsh/packages/client-ui-discord/src/client/task-board.ts#L18) · [types.ts:30](/home/edy/projects/pi-cowork/types.ts:30) · [instructions.ts:30](/home/edy/projects/pi-cowork/instructions.ts:30) · [desktop/renderer/board.js:132](/home/edy/projects/pi-cowork/desktop/renderer/board.js:132)

## B 首做｜展开卡片即可核对交付

BotHouse 用 `FactStage` 区分开 PR、CI、合并、部署和真人验收。CoWork 已冻结交付范围，并记录集成回执和关闭意见。桌面任务栏的集成摘要只有状态。Antigravity 任务详情已有主线提交和集成说明，可作为展示起点。

```flow LR
交付已提交 -> 主线推送已核实: 代码交付
主线推送已核实 -> 任务已关闭: 核对原要求
交付已提交 -> 任务已关闭: 纯材料通过验收
```

在详情里显示交付提交、检查结果或来源、主线提交和关闭意见。集成审查和任务关闭各自标注自核或对侧复核。推送回执来自其他任务时，显示来源任务与回执。部署有回执时单独列出。

纯材料可显示已验收且无需集成。代码推送后仍可显示待关闭。直发跳过的检查显示未运行。复用其他任务的推送回执时，应能追到原回执。

[BotHouse 事实阶段](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/core/model/task.go#L24) · [desktop-board.ts:63](/home/edy/projects/pi-cowork/desktop-board.ts:63) · [agy/board-src/app.ts:267](/home/edy/projects/pi-cowork/agy/board-src/app.ts:267) · [store.ts:1718](/home/edy/projects/pi-cowork/store.ts:1718) · [integration.ts:24](/home/edy/projects/pi-cowork/integration.ts:24)

## C 后做｜推送失联时先查询远端

BotHouse 把任务绑定消息的模糊投递结果保存为 `unknown`。CoWork 的续跑已用会话记录恢复投递游标。集成队列也会保存候选提交，并在关闭时核对远端主线。

若推送请求报错，现有分支会抓取最新主线，并在允许时进入下一轮。下一轮可能再执行合并后检查。先用故障注入覆盖「服务端已收下提交、客户端丢失响应」的情形。根据结果补上候选提交的远端核对。若远端暂不可查，显示待确认。确认时校验目标、候选提交和适用的检查回执。

同一个候选已在目标主线时，记录推送结果并复用适用的检查回执。查询失败时，任务仍显示待确认。待确认时保留候选提交和检查依据。

远端看板已有生成时间，以及缺失、过期和读取失败的提示。新鲜度表示快照何时生成。分支关系来自本地缓存的 `origin/main`。展示主线集成证据时标出来源。

[BotHouse 模糊投递](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/core/task_text_delivery.go#L311) · [resume.ts:64](/home/edy/projects/pi-cowork/resume.ts:64) · [integration.ts:181](/home/edy/projects/pi-cowork/integration.ts:181) · [desktop/remote-board.cjs:22](/home/edy/projects/pi-cowork/desktop/remote-board.cjs:22) · [desktop-branch-board.ts:51](/home/edy/projects/pi-cowork/desktop-branch-board.ts:51)

## D 按需｜复用项目里有来源的定案

BotHouse 的 wiki 保存有来源的症状、根因和修法。查询当前 PR 或部署状态时回到权威入口。CoWork 已约定将规范和证据放在项目原有位置，任务用引用关联。

如果换侧后再次调查同一问题，就在现有文档试记「定案、适用范围、来源、取代关系」。收录经核实且可跨任务复用的定案。当前任务和发布状态仍查看板或发布平台。

新接手的一侧应能从旧任务引用定位当前定案及其适用版本。定案更新后，旧引用应能追到取代它的那一条。

[BotHouse wiki 规则](https://github.com/zuiho-kai/bothouse/blob/c080b5551ba046bec17bbd6180a053f8255b7fc6/bridge/contrib/wiki/README.md#L14) · [instructions.ts:13](/home/edy/projects/pi-cowork/instructions.ts:13)

## E 核对范围

建议来自 BotHouse 固定提交和 CoWork 当前工作树的静态源码对照。页面中的验收示例用于后续实现。CoWork 测试未运行。
