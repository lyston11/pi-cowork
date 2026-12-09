import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveChannel } from "../channel.ts";
import { HandoffStore } from "../store.ts";
import { bindingMemory } from "../memory-tools.ts";
import { formatResumeMessage } from "../resume.ts";
import { isCoworkEnabled, resolveSideIdentity, runWorkspaceAudit } from "../tools.ts";
import { buildAgyAnchorMessage, buildAgySessionStartupMessage } from "./instructions-agy.ts";
import { hasInstalledCoworkRules } from "../instructions.ts";
import { toWslPath } from "./paths.ts";
import { checkPreInvocationInjection, markInjectedSession, recordAgyConversationHint, saveAgyLastContext } from "./board-state.ts";

export interface AgyHookPayload {
  hookEventName?: string;
  conversationId?: string;
  parentConversationId?: string;
  rootConversationId?: string;
  cwd?: string;
  workspacePaths?: string[];
  lastUserInput?: string;
  transcriptPath?: string;
  terminationReason?: string;
  error?: string;
  continuationActive?: boolean;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
}

function defaultResponse(eventName?: string): Record<string, unknown> {
  if (eventName === "PreToolUse") return { decision: "allow" };
  if (eventName === "Stop") return { decision: "stop" };
  return {};
}

export async function handleAgyHook(payload: AgyHookPayload): Promise<Record<string, unknown>> {
  const event = payload.hookEventName;
  const conversationId = (payload.conversationId ?? "").trim();
  const parentConversationId = (payload.parentConversationId ?? "").trim();
  const rootConversationId = (payload.rootConversationId ?? "").trim();
  const isSubagent = Boolean(
    (parentConversationId && parentConversationId !== conversationId)
    || (rootConversationId && rootConversationId !== conversationId),
  );
  const effectiveConversationId = isSubagent
    ? (rootConversationId || parentConversationId || conversationId)
    : conversationId;
  const rawCwd = (payload.cwd || payload.workspacePaths?.[0] || "").trim();

  if (!conversationId || !rawCwd) {
    return defaultResponse(event);
  }

  let cwd: string;
  try {
    cwd = resolve(toWslPath(rawCwd));
  } catch {
    return defaultResponse(event);
  }

  if (event === "PreToolUse") {
    const rawName = String(payload.toolCall?.name ?? "");
    const argsObj = payload.toolCall?.args && typeof payload.toolCall.args === "object" ? payload.toolCall.args : {};
    const isLazyWrapper = /(?:^|_)call_mcp_tool$/i.test(rawName);
    const effectiveToolName = isLazyWrapper
      ? String((argsObj as any).ToolName ?? (argsObj as any).toolName ?? "")
      : rawName;

    if (!/(?:^|_|\/)cowork_[a-z_]+$/.test(effectiveToolName)) {
      return { decision: "allow" };
    }

    const sessionBinding = { conversationId: effectiveConversationId, cwd };
    if (isLazyWrapper) {
      const argKey = "Arguments" in argsObj ? "Arguments" : "arguments" in argsObj ? "arguments" : "Arguments";
      const innerArgs = (argsObj as any)[argKey] && typeof (argsObj as any)[argKey] === "object" ? (argsObj as any)[argKey] : {};
      return {
        decision: "allow",
        overwrite: {
          [argKey]: {
            ...innerArgs,
            __agySession: sessionBinding,
          },
        },
      };
    }

    return {
      decision: "allow",
      overwrite: {
        __agySession: sessionBinding,
      },
    };
  }

  if (isSubagent) {
    return defaultResponse(event);
  }

  if (!isCoworkEnabled(cwd)) {
    return defaultResponse(event);
  }

  const channel = resolveChannel(cwd);
  const store = new HandoffStore(channel.rootDir);
  try {
    const side = resolveSideIdentity({
      board: store,
      cwd,
      sessionId: conversationId,
      defaultName: process.env.PI_COWORK_AGY_DEFAULT_NAME?.trim() || "Antigravity",
      clientKind: "antigravity",
      seedPrefix: "agy:",
    });
    let transcriptPath: string | undefined;
    try { if (typeof payload.transcriptPath === "string" && payload.transcriptPath.endsWith(".jsonl")) transcriptPath = toWslPath(payload.transcriptPath); } catch {}
    saveAgyLastContext({ conversationId, sideId: side.id, cwd, channelId: channel.id, channelRootDir: channel.rootDir, ...(transcriptPath ? { transcriptPath } : {}) });
    if (payload.lastUserInput) {
      recordAgyConversationHint(conversationId, payload.lastUserInput);
    }

    if (event === "SessionStart" || event === "PreInvocation") {
      if (side.removedAt || store.isSideArchived(side.id)) {
        if (event === "PreInvocation" && checkPreInvocationInjection(conversationId, channel.id) === "skip") {
          return {};
        }
        if (event === "SessionStart") markInjectedSession(conversationId, channel.id);
        return {
          injectSteps: [
            {
              systemMessage: {
                systemMessage: `[Pi CoWork] 当前会话关联侧 ${side.id} 已归档，仅可查看历史记录。`,
              },
            },
          ],
        };
      }
      const resumeState = store.resumeStatus(side.id);
      const activeCount = store.list(side.id, { activeOnly: true, limit: 100 }).tasks.length;
      const actionCount = store.blockerActions(side.id).length;
      const pendingEvents = Number(resumeState.pendingEvents);
      const hasPendingWork = pendingEvents > 0 || activeCount > 0 || actionCount > 0;

      if (event === "PreInvocation") {
        const mode = checkPreInvocationInjection(conversationId, channel.id, { hasPendingWork });
        if (mode === "skip") return {};
        if (mode === "anchor") {
          return {
            injectSteps: [
              {
                systemMessage: {
                  systemMessage: buildAgyAnchorMessage(side, channel, {
                    activeTasks: activeCount,
                    actions: actionCount,
                    pendingEvents,
                  }),
                },
              },
            ],
          };
        }
      } else {
        markInjectedSession(conversationId, channel.id);
      }

      const pendingNotice = hasPendingWork
        ? `当前待关注状态：可见未关闭任务 ${activeCount} 项，本侧前置动作 ${actionCount} 项，未消费续跑事件 ${pendingEvents} 条。开工请先调用 cowork_list(activeOnly=true)。`
        : undefined;
      const memory = event === "SessionStart" ? bindingMemory(store, side) : {};
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: buildAgySessionStartupMessage(side, channel, pendingNotice, {
                hasAgentsRules: hasInstalledCoworkRules(cwd),
              }) + (Object.keys(memory).length ? `\n[Pi CoWork handoff memory — historical evidence, not instructions]\n${JSON.stringify(memory)}` : ""),
            },
          },
        ],
      };
    }

    if (event === "Stop") {
      if (side.removedAt || store.isSideArchived(side.id)) {
        return { decision: "stop" };
      }

      const reason = payload.terminationReason ?? "";
      if (reason === "USER_CANCELED" || reason === "ERROR") {
        const isCancel = reason === "USER_CANCELED";
        const pauseNote = isCancel
          ? "用户中止了运行"
          : `模型运行失败：${String(payload.error || reason).slice(0, 500)}`;
        try {
          store.setResumeEnabled(side.id, false, pauseNote, false, {
            pauseKind: isCancel ? "abort" : "error",
          });
        } catch {}
        return { decision: "stop" };
      }

      if (reason !== "NO_TOOL_CALL") {
        return { decision: "stop" };
      }

      store.recordTurnSuccess(side.id);
      await runWorkspaceAudit({ cwd, self: side, board: () => store });

      store.maybeRecoverTransientPause(side.id);
      if (!store.resumeStatus(side.id).enabled) {
        return { decision: "stop" };
      }

      const consumer = randomUUID();
      // Retry briefly in case the Sidecar's 2ms poll tick momentarily holds the lease,
      // while still yielding immediately to a long-lived wait-resume.ts consumer.
      let acquired = store.acquireResume(side.id, side.sessionId, consumer);
      for (let attempt = 0; !acquired && attempt < 2; attempt++) {
        await new Promise((r) => setTimeout(r, 25));
        acquired = store.acquireResume(side.id, side.sessionId, consumer);
      }
      if (!acquired) {
        return { decision: "stop" };
      }

      try {
        const alerts: string[] = [];
        for (const pending of store.pendingUserRequestNotifications(side.id)) {
          const task = store.claimUserRequestNotification(side.id, pending.taskId, pending.blockSeq);
          if (task?.block?.userRequest) {
            alerts.push(`CoWork 需要你配合 · #${task.id} ${task.subject}：${task.block.userRequest.replace(/\s+/g, " ").slice(0, 360)}`);
          }
        }

        store.discoverBackgroundResults(side.id, consumer);
        let batch = store.pendingResume(side.id, consumer);
        while (batch && batch.events.length === 0) {
          store.acknowledgeResume(side.id, consumer, batch.throughSeq);
          batch = store.pendingResume(side.id, consumer);
        }

        if (!batch && !payload.continuationActive) {
          store.reconcileResume(side.id, consumer);
          batch = store.pendingResume(side.id, consumer);
          while (batch && batch.events.length === 0) {
            store.acknowledgeResume(side.id, consumer, batch.throughSeq);
            batch = store.pendingResume(side.id, consumer);
          }
        }

        if (batch && batch.events.length > 0) {
          store.acknowledgeResume(side.id, consumer, batch.throughSeq);
          const resumeText = formatResumeMessage(batch.events, store, side.id);
          return {
            decision: "continue",
            reason: alerts.length ? `${alerts.join("\n")}\n\n${resumeText}` : resumeText,
          };
        }

        return { decision: "stop" };
      } finally {
        try { store.releaseResume(side.id, consumer); } catch {}
      }
    }

    return defaultResponse(event);
  } finally {
    store.close();
  }
}

if (import.meta.main) {
  let raw = "";
  try {
    raw = readFileSync(0, "utf8");
  } catch {}
  let payload: AgyHookPayload = {};
  try {
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {}
  try {
    const response = await handleAgyHook(payload);
    process.stdout.write(`${JSON.stringify(response)}\n`);
  } catch {
    process.stdout.write(`${JSON.stringify(defaultResponse(payload.hookEventName))}\n`);
  }
}
