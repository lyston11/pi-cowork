import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { HandoffStore } from "../store.ts";
import { formatResumeMessage } from "../resume.ts";
import { isCoworkEnabled } from "../tools.ts";
import { listActiveAgySides, listKnownChannels, touchSidecarHeartbeat, trackActiveAgySide, untrackActiveAgySide, type TrackedAgySide } from "./board-state.ts";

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
  sentAt: number;
}

export class ResumeDaemon {
  private readonly consumer = `agy-sidecar-${randomUUID()}`;
  private readonly stores = new Map<string, HandoffStore>();
  private readonly inflight = new Map<string, PendingDelivery>();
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

    if (ack.ok && pending.throughSeq > 0) {
      try {
        store.acknowledgeResume(pending.side.sideId, this.consumer, pending.throughSeq);
      } catch {
        /* Lease may have lapsed if delivery took >15s; next tick will re-acquire safely. */
      }
    }
  }

  private lastDiscoveryAt = 0;
  private lastHeartbeatAt = 0;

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
          const expectedAgyId = `pi_${createHash("sha256").update(`agy:${s.sessionId}`).digest("hex").slice(0, 24)}`;
          if (s.id !== expectedAgyId) continue;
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
      if (now - item.sentAt > 30_000) this.inflight.delete(reqId);
    }

    const sides = listActiveAgySides();
    for (const side of sides) {
      if (this.stopped) return;
      if ([...this.inflight.values()].some((item) => item.side.sideId === side.sideId)) continue;

      try {
        if (!existsSync(side.cwd) || !isCoworkEnabled(side.cwd)) continue;
        const store = this.getStore(side.channelRootDir);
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

        if (!store.resumeStatus(side.sideId).enabled) continue;

        if (!store.acquireResume(side.sideId, side.conversationId, this.consumer)) continue;

        const alerts: string[] = [];
        for (const pending of store.pendingUserRequestNotifications(side.sideId)) {
          const task = store.claimUserRequestNotification(side.sideId, pending.taskId, pending.blockSeq);
          if (task?.block?.userRequest) {
            alerts.push(`CoWork 需要你配合 · #${task.id} ${task.subject}：${task.block.userRequest.replace(/\s+/g, " ").slice(0, 360)}`);
          }
        }

        store.discoverBackgroundResults(side.sideId, this.consumer);
        let batch = store.pendingResume(side.sideId, this.consumer);
        while (batch && batch.events.length === 0) {
          store.acknowledgeResume(side.sideId, this.consumer, batch.throughSeq);
          batch = store.pendingResume(side.sideId, this.consumer);
        }

        const hasEvents = !!batch && batch.events.length > 0;
        if (!hasEvents && !alerts.length) continue;

        const body = hasEvents ? formatResumeMessage(batch!.events) : "";
        const message = [alerts.join("\n"), body].filter(Boolean).join("\n\n");
        const requestId = randomUUID();
        const throughSeq = hasEvents ? batch!.throughSeq : 0;

        this.inflight.set(requestId, { requestId, side, throughSeq, sentAt: now });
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
        /* Isolate per-side failures so one broken repo never blocks other sides. */
      }
    }
  }
}

if (import.meta.main) {
  const intervalArg = Number(process.env.PI_COWORK_RESUME_POLL_MS || "1000");
  const daemon = new ResumeDaemon((packet) => {
    process.stdout.write(`${JSON.stringify(packet)}\n`);
  });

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
      } catch {}
    }
  });

  const shutdown = () => {
    daemon.stop();
    process.exit(0);
  };
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  daemon.start(Number.isFinite(intervalArg) ? intervalArg : 1000);
}
