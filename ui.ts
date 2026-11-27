import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { BlockerAction, HandoffTask, TaskSummary } from "./types.ts";

// Task text is data: remove terminal controls before applying our own styles.
const plain = (value: string) => value.replace(/[\x00-\x1f\x7f]/g, " ");
const priorityLabels = { urgent: 'P0 紧急', high: 'P1 高', normal: 'P2 普通', low: 'P3 低' } as const;
const actionStatus = { pending: '待责任侧处理', waiting: '条件未具备', ready: '结果待复核' } as const;
const availability = { available: '', paused: ' · 责任侧续跑已暂停', offline: ' · 责任侧离线', archived: ' · 责任侧已归档' } as const;

export function actionLines(action: BlockerAction, expanded: boolean, theme: Theme, width: number): string[] {
  const lines = [`${expanded ? '▾' : '▸'} [${priorityLabels[action.priority]}] 动作 A${action.id} · #${action.taskId} · ${actionStatus[action.status]} · ${plain(action.owner.name)}${availability[action.ownerAvailability]}`,
    `  执行：${plain(action.action)}`];
  if (expanded) lines.push(`  交回给：${plain(action.requester.name)}`, `  完成条件：${plain(action.expectedResult)}`);
  if (action.evidence) lines.push(`  ${action.status === 'ready' ? '结果' : '实际阻碍与恢复条件'}：${plain(action.evidence)}`);
  return lines.flatMap(line => expanded ? wrapTextWithAnsi(line, Math.max(1, width)) : [truncateToWidth(line, width)]).map(line => theme.fg('warning', line));
}

// Show feedback before the first network wait; always clear it on failure too.
export async function loadWithStatus<T>(ctx: ExtensionContext, label: string, load: () => Promise<T>): Promise<T> {
  ctx.ui.setStatus('cowork-loading', label);
  try { return await load(); }
  finally { ctx.ui.setStatus('cowork-loading', undefined); }
}

export function taskLines(task: HandoffTask | TaskSummary, expanded: boolean, theme: Theme, width: number): string[] {
  const checked = task.items.filter((item) => item.checked).length;
  const userLabel = '需要你配合';
  const handoffReadyToClose = task.kind === "handoff" && (!task.requiresIntegration || task.integration?.state === "pushed");
  const status = task.state === "open"
    ? task.block?.userRequestNeedsReview ? "[!] 用户请求待 Agent 复核" : task.block?.userRequest ? `[! ${userLabel}]` : task.block ? task.block.needsReview ? "[!] 依赖更新待复核" : "[⏸] 被阻塞" : "[ ] 待核对/处理"
    : task.state === "completed" ? task.integration ? `[✓] 集成${({ queued: "排队中", running: "执行中", blocked: "受阻", pushed: "已推送待关闭" })[task.integration.state]}` : task.kind === "local" ? "[✓] 待本侧核查/收口" : handoffReadyToClose ? "[✓] 待核查/归档" : "[✓] 待核查/集成" : task.state === "cancelled" ? "[×] 已取消" : "[✓] 已关闭";
  const fold = expanded ? "▾" : "▸";
  const priorityLabel = priorityLabels[task.priority];
  const creator = plain(task.creator.name) + (task.creator.removedAt ? '（已归档）' : '');
  const assignee = plain(task.assignee.name) + (task.assignee.removedAt ? '（已归档）' : '');
  const responsible = task.state === 'open' && task.assignee.removedAt ? `承接侧 ${assignee}`
    : task.state === 'completed' && handoffReadyToClose && !task.assignee.removedAt && task.creator.removedAt ? `${assignee}核查并归档`
    : task.state === 'completed' && handoffReadyToClose && !task.assignee.removedAt ? `${creator}或${assignee}核查并归档`
    : task.state === 'completed' && task.requiresIntegration && !task.integration && !task.assignee.removedAt ? `${assignee}核对已有主线回执或推进集成`
    : task.block?.userRequestNeedsReview ? `${plain(task.assignee.name)}复核原授权与实际缺口` : task.block?.userRequest ? '等待用户操作或输入' : task.state === "completed" ? task.integration?.state === "queued" || task.integration?.state === "running" ? "集成队列执行"
    : `${task.integration?.reviewMode === "self" ? assignee : creator}${task.integration?.state === "blocked" ? "处理集成阻塞" : task.integration?.state === "pushed" ? "核对集成并关闭" : task.kind === "local" ? "核查并收口" : "验收"}`
    : task.block?.action ? task.block.action.status === 'ready' ? `${plain(task.assignee.name)}复核动作 A${task.block.action.id}`
      : `${plain(task.block.action.owner.name)}处理动作 A${task.block.action.id}${availability[task.block.action.ownerAvailability]}`
    : task.block && !task.block.needsReview ? `${plain(task.block.waitingFor)}提供条件`
    : `${plain(task.assignee.name)}${task.block ? "复核依赖" : "核对并处理"}`;
  const heading = `${fold} [${priorityLabel}] #${task.id} ${status} ${task.kind === "local" ? `${creator} · 本侧任务` : `${creator} → ${assignee}`} · ${plain(task.subject)} · ${checked}/${task.items.length}${task.state === "closed" || task.state === "cancelled" ? "" : ` · 下一步：${responsible}`}`;
  const lines = [heading];
  if (task.cancellation) lines.push(`  取消原因：${plain(task.cancellation.reason)}`);
  if (task.block) {
    if (task.block.userRequest) {
      const request = `  ${task.block.userRequestNeedsReview ? '原请求（待 Agent 核对，不要求用户重复批准）' : userLabel}：${plain(task.block.userRequest)}`;
      lines.push(expanded ? request : truncateToWidth(request, width));
    }
    if (expanded && task.block.userAction) {
      lines.push(`  Agent 无法完成的原因：${plain(task.block.userAction.limitation)}`);
    }
    const reason = `  阻塞：${plain(task.block.reason)}`;
    lines.push(expanded ? reason : truncateToWidth(reason, width));
    if (task.block.action && expanded) lines.push(...actionLines(task.block.action, true, theme, width));
    if (task.block.untracked) lines.push('  旧版未登记依赖或责任动作 · 由承接侧复核，不会自动派单');
    if (task.block.dependencies.length) {
      const dependencies = `  依赖：${task.block.dependencies.map((id) => `#${id}`).join("、")}`;
      lines.push(expanded ? dependencies : truncateToWidth(dependencies, width));
    }
  }
  if (expanded) {
    if ("body" in task) lines.push(...task.body.split("\n").map((line) => `  ${plain(line)}`));
    if ("events" in task) for (const reply of task.events.filter(event => event.kind === "reply")) {
      const author = reply.actor === task.creator.id ? task.creator.name : task.assignee.name;
      lines.push(`  沟通 #${reply.seq} · ${plain(author)}${reply.data.inReplyTo ? ` · 回应 #${reply.data.inReplyTo}` : ""}`);
      lines.push(...String(reply.data.message).split("\n").map(line => `    ${plain(line)}`));
    }
    lines.push(...task.items.map((item, index) => `  [${item.checked ? "✓" : " "}] ${index + 1}. ${plain(item.text)}`));
    if (task.commit) lines.push(`  commit: ${task.commit}`);
    if (task.delivery) {
      lines.push(`  固定交付: ${task.delivery.id}`);
      lines.push(`  范围: ${task.delivery.base.slice(0, 12)}..${task.delivery.tip.slice(0, 12)} · ${task.delivery.commits.length} 个提交`);
      lines.push(`  摘要: ${task.delivery.digest}`);
    }
    if (task.requiresIntegration) lines.push("  集成要求: 审查通过后合入并推送 origin/main，再关闭任务");
    if (task.integration) {
      lines.push(`  集成状态: ${task.integration.state} · ${plain(task.integration.note)}`);
      if (task.integration.reviewMode) lines.push(`  核查类型: ${task.integration.reviewMode === "self" ? "本侧核查（不等于独立审查）" : "跨侧审查"}`);
      if (task.integration.mainCommit) lines.push(`  main commit: ${task.integration.mainCommit}`);
    }
    if (task.summary) lines.push(`  完成说明: ${plain(task.summary)}`);
    if (task.reviewNote) {
      const close = "events" in task ? task.events.findLast(event => event.kind === "close") : undefined;
      const label = task.kind === "handoff" && close?.actor === task.assignee.id ? "承接侧自核归档说明" : "验收说明";
      lines.push(`  ${label}: ${plain(task.reviewNote)}`);
    }
    lines.push(...task.refs.map((ref) => `  ref: ${plain(ref)}`));
  } else if (task.commit && task.state === "completed") {
    lines.push(`  commit: ${task.commit}`);
  }
  return lines.flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width))).map((line) => {
    if (task.state === "closed" || task.state === "cancelled") return theme.fg("dim", theme.strikethrough(line));
    return task.state === "completed" ? theme.fg("success", line) : task.block ? theme.fg("warning", line) : line;
  });
}
