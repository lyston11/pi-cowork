import { backgroundMemoryTick, hasInflightMemoryWork } from "../memory-worker.ts";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { HandoffStore } from "../store.ts";
import { formatResumeMessage } from "../resume.ts";
import { inferSideClientKind, isCoworkEnabled } from "../tools.ts";
import { CoworkMcpServer } from "./mcp-server.ts";
import {
  listActiveAgySides,
  loadAgyConversationMeta,
  listKnownChannels,
  saveAgyConversationMeta,
  touchSidecarHeartbeat,
  trackActiveAgySide,
  untrackActiveAgySide,
  type AgyConversationMeta,
  type TrackedAgySide,
} from "./board-state.ts";

export interface DispatchPacket {
  type: "dispatch";
  requestId: string;
  sideId: string;
  conversationId: string;
  cwd: string;
  channelId: string;
  throughSeq: number;
  message: string;
}

export interface AckPacket {
  type: "ack";
  requestId: string;
  ok: boolean;
  busy?: boolean;
  drop?: boolean;
  error?: string;
}

interface PendingDelivery {
  requestId: string;
  side: TrackedAgySide;
  throughSeq: number;
  userAlerts: Array<{ taskId: number; blockSeq: number }>;
  sentAt: number;
}

export class ResumeDaemon {
  private readonly consumer = `agy-sidecar-${randomUUID()}`;
  private readonly stores = new Map<string, HandoffStore>();
  private readonly inflight = new Map<string, PendingDelivery>();
  private readonly recentAcked = new Map<string, { throughSeq: number; at: number }>();
  private readonly emit: (packet: DispatchPacket) => void;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;

  constructor(emit: (packet: DispatchPacket) => void) {
    this.emit = emit;
  }

  private getStore(channelRootDir: string): HandoffStore | null {
    const existing = this.stores.get(channelRootDir);
    if (existing) return existing;
    if (!existsSync(join(channelRootDir, "pi-handoff", "handoff.sqlite"))) return null;
    const store = new HandoffStore(channelRootDir);
    this.stores.set(channelRootDir, store);
    return store;
  }

  start(intervalMs = 1000): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), Math.max(50, intervalMs));
    this.timer.unref();
    this.tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const [rootDir, store] of this.stores.entries()) {
      for (const side of listActiveAgySides()) {
        if (side.channelRootDir === rootDir) {
          try { store.releaseResume(side.sideId, this.consumer); } catch {}
        }
      }
      try { store.close(); } catch {}
    }
    this.stores.clear();
    this.inflight.clear();
  }

  handleAck(ack: AckPacket): void {
    const pending = this.inflight.get(ack.requestId);
    if (!pending) return;
    this.inflight.delete(ack.requestId);

    const store = this.getStore(pending.side.channelRootDir);
    if (!store) return;

    if (ack.drop) {
      try { store.releaseResume(pending.side.sideId, this.consumer); } catch {}
      untrackActiveAgySide(pending.side.sideId);
      return;
    }

    try {
      if (ack.ok) {
        if (pending.throughSeq > 0) {
          // Ensure lease is still held even if send-message took >15s.
          store.acquireResume(pending.side.sideId, pending.side.conversationId, this.consumer);
          store.acknowledgeResume(pending.side.sideId, this.consumer, pending.throughSeq);
          this.recentAcked.set(pending.side.sideId, { throughSeq: pending.throughSeq, at: Date.now() });
        }
        // Only claim user-request notifications AFTER delivery succeeded so busy/error
        // ticks never permanently drop user alerts.
        for (const alert of pending.userAlerts) {
          try { store.claimUserRequestNotification(pending.side.sideId, alert.taskId, alert.blockSeq); } catch {}
        }
      }
    } catch {
      /* Lease may have moved; cursor remains durable for the next poll. */
    } finally {
      // Release the lease immediately after dispatch completes so Stop hook
      // reconcileResume/checkpoint checks are never starved by idle polling.
      try { store.releaseResume(pending.side.sideId, this.consumer); } catch {}
    }
  }

  inflightCount(): number {
    return this.inflight.size;
  }

  private lastDiscoveryAt = 0;
  private lastHeartbeatAt = 0;
  private lastMemoryTick = new Map<string, number>();

  private discoverPreexistingAgySides(now: number): void {
    if (now - this.lastDiscoveryAt < 10_000) return;
    this.lastDiscoveryAt = now;
    const tracked = new Set(listActiveAgySides().map((s) => s.sideId));
    for (const ch of listKnownChannels()) {
      try {
        const store = this.getStore(ch.rootDir);
        if (!store) continue;
        const current = store.sidePage({ scope: "current", limit: 100 }).sides;
        for (const s of current) {
          if (tracked.has(s.id)) continue;
          if (inferSideClientKind(s) !== "antigravity") continue;
          const cwd = s.worktree && existsSync(s.worktree) ? s.worktree : (ch.repoPath ?? "");
          if (!cwd || !isCoworkEnabled(cwd)) continue;
          trackActiveAgySide({
            sideId: s.id,
            conversationId: s.sessionId,
            cwd,
            channelId: ch.id,
            channelRootDir: ch.rootDir,
          });
          tracked.add(s.id);
        }
      } catch {}
    }
  }

  tick(): void {
    if (this.stopped) return;
    const now = Date.now();
    if (now - this.lastHeartbeatAt >= 4_000) {
      this.lastHeartbeatAt = now;
      touchSidecarHeartbeat(process.pid);
    }
    this.discoverPreexistingAgySides(now);
    for (const [reqId, item] of this.inflight.entries()) {
      const store = this.getStore(item.side.channelRootDir);
      if (now - item.sentAt > 30_000) {
        this.inflight.delete(reqId);
        try { store?.releaseResume(item.side.sideId, this.consumer); } catch {}
      } else {
        // Renew lease while a dispatch is actively in flight (send-message may take up to 20s).
        try { store?.acquireResume(item.side.sideId, item.side.conversationId, this.consumer, now); } catch {}
      }
    }
    for (const [sideId, rec] of this.recentAcked.entries()) {
      if (now - rec.at > 60_000) this.recentAcked.delete(sideId);
    }

    const sides = listActiveAgySides();
    const memoryMeta = loadAgyConversationMeta();
    for (const side of sides) {
      if (this.stopped) return;
      if ([...this.inflight.values()].some((item) => item.side.sideId === side.sideId)) continue;

      let store: HandoffStore | null = null;
      let acquired = false;
      try {
        if (!existsSync(side.cwd) || !isCoworkEnabled(side.cwd)) continue;
        store = this.getStore(side.channelRootDir);
        if (!store) continue;

        if (store.isSideArchived(side.sideId)) {
          try { store.releaseResume(side.sideId, this.consumer); } catch {}
          untrackActiveAgySide(side.sideId);
          continue;
        }

        const bound = store.sessionSide(side.conversationId);
        if (!bound || bound.id !== side.sideId) {
          try { store.releaseResume(side.sideId, this.consumer); } catch {}
          untrackActiveAgySide(side.sideId);
          continue;
        }

        // Keep active Antigravity sides marked alive with this live daemon PID
        // when their original MCP server process has restarted.
        let pidAlive = false;
        try { process.kill(bound.pid, 0); pidAlive = true; }
        catch (err) { if ((err as NodeJS.ErrnoException).code === "EPERM") pidAlive = true; }
        if (!pidAlive) {
          try { store.register({ ...bound, pid: process.pid }); } catch {}
        }

        if ((!memoryMeta[side.conversationId]?.runState || memoryMeta[side.conversationId].runState === "RUN_STATE_IDLE") && now - (this.lastMemoryTick.get(side.sideId) ?? 0) >= 60_000) {
          this.lastMemoryTick.set(side.sideId, now);
          void backgroundMemoryTick(store, bound, "antigravity", side.transcriptPath);
        }
        // Auto-recover transient model error cooldowns once retry_after elapses.
        store.maybeRecoverTransientPause(side.sideId, now);
        if (!store.resumeStatus(side.sideId).enabled) continue;

        if (!store.acquireResume(side.sideId, side.conversationId, this.consumer, now)) continue;
        acquired = true;

        // Peek user-request notifications without consuming them until ack.ok!
        const peekedAlerts = store.peekUserRequestNotifications(side.sideId);
        const alerts = peekedAlerts.map(
          (item) => `CoWork 需要你配合 · #${item.taskId} ${item.subject}：${item.userRequest.replace(/\s+/g, " ").slice(0, 360)}`,
        );

        store.discoverBackgroundResults(side.sideId, this.consumer);
        let batch = store.pendingResume(side.sideId, this.consumer);
        while (batch && batch.events.length === 0) {
          store.acknowledgeResume(side.sideId, this.consumer, batch.throughSeq);
          batch = store.pendingResume(side.sideId, this.consumer);
        }

        const hasEvents = !!batch && batch.events.length > 0;
        if (!hasEvents && !alerts.length) {
          // Release lease immediately when idle so Stop hook reconcileResume is never starved.
          store.releaseResume(side.sideId, this.consumer);
          acquired = false;
          continue;
        }

        const throughSeq = hasEvents ? batch!.throughSeq : 0;
        const recent = this.recentAcked.get(side.sideId);
        if (hasEvents && !alerts.length && recent && throughSeq <= recent.throughSeq) {
          store.acknowledgeResume(side.sideId, this.consumer, throughSeq);
          store.releaseResume(side.sideId, this.consumer);
          acquired = false;
          continue;
        }

        const requestId = randomUUID();
        const body = hasEvents ? formatResumeMessage(batch!.events, store, side.sideId) : "";
        const dedupTag = throughSeq > 0 ? `[cowork-resume seq=${throughSeq} req=${requestId.slice(0, 8)}]` : "";
        const message = [dedupTag, alerts.join("\n"), body].filter(Boolean).join("\n\n");

        this.inflight.set(requestId, {
          requestId,
          side,
          throughSeq,
          userAlerts: peekedAlerts.map(({ taskId, blockSeq }) => ({ taskId, blockSeq })),
          sentAt: now,
        });
        this.emit({
          type: "dispatch",
          requestId,
          sideId: side.sideId,
          conversationId: side.conversationId,
          cwd: side.cwd,
          channelId: side.channelId,
          throughSeq,
          message,
        });
      } catch {
        if (acquired && store) {
          try { store.releaseResume(side.sideId, this.consumer); } catch {}
        }
        /* Isolate per-side failures so one broken repo never blocks other sides. */
      }
    }
  }
}

if (import.meta.main) {
  const intervalArg = Number(process.env.PI_COWORK_RESUME_POLL_MS || "1000");
  const writeStdout = (payload: unknown) => {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  };
  const daemon = new ResumeDaemon((packet) => {
    writeStdout(packet);
  });

  const ALLOWED_UI_TOOLS = new Set([
    "cowork_app_snapshot",
    "cowork_app_branches",
    "cowork_app_action",
    "cowork_app_poll_resume",
    "cowork_app_memory_config",
  ]);
  let boardServer: CoworkMcpServer | null = null;
  const getBoardServer = (): CoworkMcpServer => {
    if (!boardServer) boardServer = new CoworkMcpServer();
    return boardServer;
  };

  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg?.type === "ack") daemon.handleAck(msg as AckPacket);
        else if (msg?.type === "sync_meta" && msg.entries && typeof msg.entries === "object") {
          saveAgyConversationMeta(msg.entries as Record<string, Partial<AgyConversationMeta>>);
        } else if (msg?.type === "tool_call" && typeof msg.requestId === "string") {
          const requestId = msg.requestId;
          const toolName = String(msg.name ?? "");
          const toolArgs = msg.arguments && typeof msg.arguments === "object"
            ? msg.arguments as Record<string, unknown>
            : {};
          if (!ALLOWED_UI_TOOLS.has(toolName)) {
            writeStdout({
              type: "tool_result",
              requestId,
              result: { isError: true, content: [{ type: "text", text: `Unsupported UI tool: ${toolName}` }] },
            });
          } else {
            void getBoardServer()
              .callTool(toolName, toolArgs)
              .then((result) => writeStdout({ type: "tool_result", requestId, result }))
              .catch((err) => writeStdout({
                type: "tool_result",
                requestId,
                result: { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }] },
              }));
          }
        }
      } catch {}
    }
  });

  let reloadTimer: ReturnType<typeof setInterval> | null = null;
  const shutdown = (exitCode = 0) => {
    if (reloadTimer) {
      clearInterval(reloadTimer);
      reloadTimer = null;
    }
    daemon.stop();
    if (boardServer) {
      void boardServer.shutdown().finally(() => process.exit(exitCode));
      return;
    }
    process.exit(exitCode);
  };
  process.stdin.on("end", () => shutdown(0));
  process.stdin.on("close", () => shutdown(0));
  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));

  if (process.env.PI_COWORK_AUTO_RELOAD !== "0") {
    const repoRoot = join(import.meta.dirname, "..");
    const watchedFiles = [
      "agy/resume-daemon.ts",
      "agy/board-state.ts",
      "agy/mcp-server.ts",
      "memory-worker.ts",
      "memory-model.ts",
      "memory-model-ui.ts",
      "memory-config.ts",
      "memory-ingest.ts",
      "memory-store.ts",
      "memory-jobs.ts",
      "memory-budget.ts",
      "memory-tools.ts",
      "memory-validation.ts",
      "store.ts",
      "tools.ts",
      "resume.ts",
      "database.ts",
      "integration.ts",
      "integration-store.ts",
    ].map((rel) => join(repoRoot, rel));
    const codeStamp = () => watchedFiles.map((file) => {
      const st = lstatSync(file, { throwIfNoEntry: false });
      return st ? `${st.ino}:${st.size}:${st.mtimeMs}` : "missing";
    }).join("|");
    const initialStamp = codeStamp();
    reloadTimer = setInterval(() => {
      if (daemon.inflightCount() > 0 || hasInflightMemoryWork()) return;
      if (codeStamp() !== initialStamp) {
        process.stderr.write("[cowork-resume] CoWork runtime code updated on disk; restarting daemon cleanly\n");
        shutdown(75);
      }
    }, 10_000);
    reloadTimer.unref();
  }

  daemon.start(Number.isFinite(intervalArg) ? intervalArg : 1000);
}
