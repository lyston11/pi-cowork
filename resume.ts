import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { HandoffStore, type ResumeEvent } from "./store.ts";
import type { PauseKind, Side } from "./types.ts";

export const RESUME_MESSAGE_TYPE = "pi-cowork-resume";
const messageType = RESUME_MESSAGE_TYPE;
export const RESUME_EVENT_ACTIONS: Record<ResumeEvent["kind"], string> = {
  created: "承接方读取任务，继续已授权工作，缺条件用 cowork_block 留痕。",
  reopen: "承接方重读退回意见，按原授权修正具体缺口，仅补查受影响部分。",
  blocked: "发起方复核阻塞回报与责任；补内部缺口或报告本人待办，不能代他侧解除阻塞。",
  dependency: "依赖变化先验证材料和授权（含新增回应），再解除或更新阻塞，不能自动放行。",
  reply: "读取对侧新增材料或澄清及必要依赖，实质回应附 inReplyTo，不复述等待。",
  priority: "按新优先级调整执行顺序，无需单独回执。",
  background: "检查 backgroundResult 实际产物或超时原因（文件出现不代表通过），不盲目重跑。",
  'action-request': '用 cowork_action(read) 读指定动作，完成后报 ready 并附证据，无需 Git 或审批。',
  'action-result': '用 cowork_action(read) 核对结果，核实后带 actionRevision 解除阻塞并继续。',
  complete: "核对交付摘要与精确提交及完整范围（或非代码产物），满足要求即集成或 cowork_close。",
  integration: "核对队列结果：pushed 则关单；排队或运行中等待事件；受阻则处理后显式 retry。",
  close: "已验收归档，继续相关待办，不重做已关闭交付。",
  cancel: "已取消：停止实施并复核相关依赖（不视为已交付）。",
  'peer-unavailable': '对侧已暂停或归档，查 cowork_sides 后改为本侧实施或改派 available 侧。',
  checkpoint: "必须重读指定未收口任务，即使摘要未变；核对阻塞、needsReview 与 userRequestNeedsReview。",
};

export const RESUME_GUIDANCE = '操作前用 cowork_read / cowork_action 核对正文及必要依赖，前后查 cowork_list(activeOnly=true)；其余只读新增、变化或仍可执行项，未变等待项不重读全文。不扩权、不轮询。';

// Strictly structured, trusted metadata only (NEVER peer-authored body/subject/reason/message)
// so user-role wakeup prompts stay bounded and immune to cross-side prompt injection.
function summarizeTrustedMetadata(event: ResumeEvent, store: HandoffStore, actor: string): string | null {
  try {
    if ((event.kind === "action-request" || event.kind === "action-result") && event.actionId !== undefined) {
      const action = store.blockerAction(event.actionId, actor);
      return `- A${action.id}(#${action.taskId}) [${action.priority} ${action.status} rev=${action.revision}]`;
    }
    const task = store.read(event.taskId, actor);
    const done = task.items.filter((i) => i.checked).length;
    const parts = [`${task.priority}/${task.state}`, `清单${done}/${task.items.length}`];
    if (event.kind === "reply" && task.lastReply) parts.push(`reply#${task.lastReply.seq}`);
    else if (event.kind === "complete" && task.commit) parts.push(`commit=${task.commit.slice(0, 8)}`);
    else if (event.kind === "complete" && !task.commit) parts.push("无commit材料交付");
    else if (event.kind === "integration" && task.integration) parts.push(`集成=${task.integration.state}`);
    else if (event.kind === "background" && task.backgroundResult) parts.push(`bg=${task.backgroundResult.state}`);
    else if (event.kind === "blocked" && task.block?.userRequest) parts.push("含用户待办");
    else if (event.kind === "peer-unavailable") {
      const peer = task.assignee.id === actor ? task.creator : task.assignee;
      parts.push(`peer=${peer.availability ?? "paused"}`);
    }
    return `- #${task.id} [${parts.join(" · ")}]`;
  } catch {
    return null;
  }
}

export function formatResumeMessage(events: ResumeEvent[], store?: HandoffStore, actor?: string): string {
  const groups = new Map<ResumeEvent['kind'], string[]>();
  for (const event of events) {
    const ids = groups.get(event.kind) ?? [];
    ids.push(event.actionId === undefined ? `#${event.taskId}` : `A${event.actionId}（#${event.taskId}）`);
    groups.set(event.kind, ids);
  }
  const plan = [...groups].map(([kind, ids]) => `${ids.join('、')} ${kind}：${RESUME_EVENT_ACTIONS[kind]}`).join('\n');
  const summaries: string[] = [];
  if (store && actor && events.length <= 6) {
    const seen = new Set<string>();
    for (const event of events) {
      const key = `${event.kind}:${event.taskId}:${event.actionId ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const line = summarizeTrustedMetadata(event, store, actor);
      if (line) summaries.push(line);
    }
  }
  const summaryBlock = summaries.length ? `\n结构化元信息：\n${summaries.join("\n")}` : "";
  return `CoWork 事件定向续跑：\n${plan}${summaryBlock}\n${RESUME_GUIDANCE}`;
}

// One consumer per side. Peer events and bounded task checkpoints are durable;
// unchanged unfinished work cannot schedule an endless model loop.
export class EventResume {
  private readonly consumer = randomUUID();
  private timer: ReturnType<typeof setInterval> | undefined;
  private pending: { throughSeq: number; at: number } | undefined;
  private recoveredSeq = 0;
  private observedSeq = 0;
  private waitingForUi = 0;
  private failure: string | undefined;
  private stopped = false;
  private reconcile = true;

  private readonly pi: ExtensionAPI;
  private readonly store: HandoffStore;
  readonly self: Side;
  private readonly ctx: ExtensionContext;

  constructor(pi: ExtensionAPI, store: HandoffStore, self: Side, ctx: ExtensionContext) {
    this.pi = pi;
    this.store = store;
    this.self = self;
    this.ctx = ctx;
  }

  start(): void {
    // A crash can occur between persisting the message and acknowledging its
    // cursor. Recover from the transcript instead of re-sending that batch.
    for (const entry of this.ctx.sessionManager.getEntries()) {
      // Read the old name only to recover delivery cursors from existing transcripts.
      if (entry.type !== "custom_message" || (entry.customType !== messageType && entry.customType !== "pi-handoff-resume")) continue;
      const details = entry.details as { sideId?: string; dbPath?: string; throughSeq?: number } | undefined;
      if (details?.sideId === this.self.id && details.dbPath === this.store.dbPath && Number.isSafeInteger(details.throughSeq)) {
        this.recoveredSeq = Math.max(this.recoveredSeq, details.throughSeq!);
      }
    }
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
    this.store.releaseResume(this.self.id, this.consumer);
  }

  runStarted(): void { this.failure = undefined; }
  uiWaiting(waiting: boolean): void { this.waitingForUi = Math.max(0, this.waitingForUi + (waiting ? 1 : -1)); }

  observeMessage(message: any): void {
    if (message.role === "assistant") {
      if (message.stopReason === "error" || message.stopReason === "aborted") this.failure = String(message.errorMessage || message.stopReason).slice(0, 500);
      return;
    }
    if (message.role !== "custom" || message.customType !== messageType) return;
    const details = message.details;
    if (details?.sideId !== this.self.id || details.dbPath !== this.store.dbPath || details.consumer !== this.consumer) return;
    // Pi emits message_end to extensions before appending the transcript.
    // Treat it as a hint and wait for a persisted entry before acknowledging.
    this.observedSeq = Math.max(this.observedSeq, details.throughSeq);
  }

  settled(aborted: boolean): void {
    if (aborted || this.failure) {
      this.pause(aborted ? "用户中止了运行" : `模型运行失败：${this.failure}`, aborted ? "abort" : "error");
      return;
    }
    this.store.recordTurnSuccess(this.self.id);
    this.reconcile = true;
    this.tick();
  }

  private pause(reason: string, pauseKind: PauseKind = "abort"): void {
    this.pending = undefined;
    let recovery = pauseKind === "error" ? "冷却后将自动恢复，或用 /cowork auto on 立即恢复。" : "用 /cowork auto on 恢复。";
    try {
      if (this.store.isSideArchived(this.self.id)) { this.stop(); return; }
      this.store.setResumeEnabled(this.self.id, false, reason, false, { pauseKind });
    } catch {
      // If storage is unavailable, stop locally as well. A failing interval
      // must not keep rescheduling messages or throw out of the event loop.
      this.stopped = true;
      clearInterval(this.timer);
      this.timer = undefined;
      recovery = "暂停状态无法写入，已停止本进程调度；修复存储后执行 /reload。";
    }
    this.ctx.ui.notify(`CoWork 自动续跑已暂停：${reason}。${recovery}`, "warning");
  }

  tick(): void {
    if (this.stopped) return;
    try {
      if (this.store.isSideArchived(this.self.id)) { this.stop(); return; }
      for (const pending of this.store.pendingUserRequestNotifications(this.self.id)) {
        const task = this.store.claimUserRequestNotification(this.self.id, pending.taskId, pending.blockSeq);
        if (task?.block?.userRequest) {
          const title = 'CoWork 需要你配合';
          this.ctx.ui.notify(`${title} · #${task.id} ${task.subject}：${task.block.userRequest.replace(/\s+/g, " ").slice(0, 360)}`, "warning");
        }
      }
      if (!this.store.acquireResume(this.self.id, this.self.sessionId, this.consumer)) return;
      if (this.recoveredSeq) {
        this.store.acknowledgeResume(this.self.id, this.consumer, this.recoveredSeq);
        this.recoveredSeq = 0;
      }
      if (this.pending && this.observedSeq >= this.pending.throughSeq) {
        const persisted = this.ctx.sessionManager.getEntries().some((entry) => {
          if (entry.type !== "custom_message" || entry.customType !== messageType) return false;
          const details = entry.details as { consumer?: string; throughSeq?: number } | undefined;
          return details?.consumer === this.consumer && details.throughSeq === this.pending!.throughSeq;
        });
        if (persisted) {
          this.store.acknowledgeResume(this.self.id, this.consumer, this.pending.throughSeq);
          this.pending = undefined;
          this.observedSeq = 0;
        }
      }
      if (this.pending) {
        if (Date.now() - this.pending.at > 30000 && this.ctx.isIdle()) this.pause("续跑消息未被 Pi 接收，事件保留，等待人工恢复");
        return;
      }
      if (!this.ctx.isIdle() || this.ctx.hasPendingMessages() || this.waitingForUi > 0) return;
      if (this.ctx.mode === "tui" && this.ctx.ui.getEditorText().trim()) return;
      this.store.discoverBackgroundResults(this.self.id, this.consumer);
      let batch = this.store.pendingResume(this.self.id, this.consumer);
      if (!batch && this.reconcile) {
        this.reconcile = false;
        const remaining = this.store.reconcileResume(this.self.id, this.consumer);
        if (remaining.stalled.length) {
          const ids = remaining.stalled.map((id) => `#${id}`).join("、");
          this.ctx.ui.notify(`CoWork 仍未收口：${ids}。本轮未完成、未登记阻塞或待复核；同一版本已自动核对过，不再重复唤起。请核对任务和授权后继续，或明确登记阻塞。`, "warning");
        }
        batch = this.store.pendingResume(this.self.id, this.consumer);
      }
      if (!batch) return;
      if (!batch.events.length) {
        this.store.acknowledgeResume(this.self.id, this.consumer, batch.throughSeq);
        return;
      }
      this.reconcile = false;
      this.pending = { throughSeq: batch.throughSeq, at: Date.now() };
      this.pi.sendMessage({
        customType: messageType,
        content: formatResumeMessage(batch.events, this.store, this.self.id),
        display: true,
        details: { sideId: this.self.id, dbPath: this.store.dbPath, consumer: this.consumer, throughSeq: batch.throughSeq,
          scope: 'targeted', events: batch.events.map(({ taskId, kind, actionId }) => ({ taskId, kind, ...(actionId === undefined ? {} : { actionId }) })) },
      }, { triggerTurn: true, deliverAs: "followUp" });
    } catch (error) {
      this.pause(`续跑调度失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
