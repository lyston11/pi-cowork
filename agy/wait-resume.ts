import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { resolveChannel } from "../channel.ts";
import { HandoffStore } from "../store.ts";
import { formatResumeMessage } from "../resume.ts";
import { isCoworkEnabled, resolveSideIdentity } from "../tools.ts";
import { isSidecarHeartbeatAlive } from "./board-state.ts";
import { toWslPath } from "./paths.ts";

function argValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index >= 0 && index + 1 < argv.length) return argv[index + 1];
  const prefixed = argv.find((item) => item.startsWith(`${flag}=`));
  return prefixed ? prefixed.slice(flag.length + 1) : undefined;
}

export interface WaitResumeOptions {
  cwd: string;
  sessionId: string;
  timeoutSeconds?: number;
  pollMs?: number;
  defaultName?: string;
}

export interface WaitResumeOutcome {
  status: "events" | "paused" | "archived" | "disabled" | "already_watching" | "managed_by_sidecar" | "timeout";
  sideId?: string;
  throughSeq?: number;
  message?: string;
  userAlerts?: string[];
}

export async function waitForCoworkResume(options: WaitResumeOptions, signal?: AbortSignal): Promise<WaitResumeOutcome> {
  const cwd = resolve(toWslPath(options.cwd));
  if (!isCoworkEnabled(cwd)) {
    return { status: "disabled", message: `pi-cowork is not enabled in ${cwd}` };
  }
  if (process.env.PI_COWORK_IGNORE_SIDECAR !== "1" && isSidecarHeartbeatAlive()) {
    return {
      status: "managed_by_sidecar",
      message: "Pi CoWork Auto-Resume Sidecar 已在后台托管本侧事件推送；无需挂起 wait-resume.ts 占用会话，请直接结束当前回合回到空闲态，对侧事件到达时将自动唤醒本对话。",
    };
  }

  const timeoutSeconds = Math.min(86400, Math.max(1, Math.trunc(options.timeoutSeconds ?? 3600)));
  const pollMs = Math.min(5000, Math.max(25, Math.trunc(options.pollMs ?? 1000)));
  const deadline = Date.now() + timeoutSeconds * 1000;
  const consumer = randomUUID();
  const channel = resolveChannel(cwd);
  const store = new HandoffStore(channel.rootDir);
  let heldLease = false;
  let sideId = "";

  const release = () => {
    if (heldLease && sideId) {
      try { store.releaseResume(sideId, consumer); } catch {}
      heldLease = false;
    }
  };

  try {
    const side = resolveSideIdentity({
      board: store,
      cwd,
      sessionId: options.sessionId,
      defaultName: options.defaultName || "Antigravity",
      seedPrefix: "agy:",
    });
    sideId = side.id;

    let contentionCount = 0;
    while (!signal?.aborted) {
      if (store.isSideArchived(side.id)) {
        release();
        return { status: "archived", sideId: side.id, message: "CoWork 侧已归档，停止后台事件监听。" };
      }
      const status = store.resumeStatus(side.id);
      if (!status.enabled) {
        release();
        return { status: "paused", sideId: side.id, message: `CoWork 自动续跑已暂停：${status.reason ?? "用户已暂停"}` };
      }

      const userAlerts: string[] = [];
      for (const pending of store.pendingUserRequestNotifications(side.id)) {
        const task = store.claimUserRequestNotification(side.id, pending.taskId, pending.blockSeq);
        if (task?.block?.userRequest) {
          userAlerts.push(`CoWork 需要你配合 · #${task.id} ${task.subject}：${task.block.userRequest.replace(/\s+/g, " ").slice(0, 360)}`);
        }
      }

      if (!store.acquireResume(side.id, side.sessionId, consumer)) {
        contentionCount++;
        if (contentionCount >= 3) {
          return { status: "already_watching", sideId: side.id, message: "另一监听实例正持有本侧续跑租约，当前重复监听器安全退出。" };
        }
      } else {
        heldLease = true;
        contentionCount = 0;
        store.discoverBackgroundResults(side.id, consumer);
        const batch = store.pendingResume(side.id, consumer);
        if (batch) {
          if (batch.events.length === 0) {
            store.acknowledgeResume(side.id, consumer, batch.throughSeq);
          } else {
            const message = formatResumeMessage(batch.events, store, side.id);
            store.acknowledgeResume(side.id, consumer, batch.throughSeq);
            release();
            return {
              status: "events",
              sideId: side.id,
              throughSeq: batch.throughSeq,
              message: userAlerts.length ? `${userAlerts.join("\n")}\n\n${message}` : message,
              ...(userAlerts.length ? { userAlerts } : {}),
            };
          }
        }
      }

      if (userAlerts.length) {
        release();
        return {
          status: "events",
          sideId: side.id,
          message: userAlerts.join("\n"),
          userAlerts,
        };
      }

      if (Date.now() >= deadline) {
        release();
        return { status: "timeout", sideId: side.id, message: "监听周期结束，暂无新的 CoWork 事件。" };
      }

      await new Promise<void>((done) => {
        const timer = setTimeout(done, Math.min(pollMs, Math.max(10, deadline - Date.now())));
        signal?.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true });
      });
    }

    release();
    return { status: "timeout", sideId };
  } finally {
    release();
    store.close();
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const rawCwd = argValue(argv, "--cwd") || process.env.ANTIGRAVITY_CWD || process.cwd();
  const sessionId = (argValue(argv, "--session") || process.env.ANTIGRAVITY_CONVERSATION_ID || "").trim();
  const timeoutSeconds = Number(argValue(argv, "--timeout") ?? "3600");
  const pollMs = Number(argValue(argv, "--poll-ms") ?? "1000");

  if (!sessionId) {
    console.error("Usage: wait-resume.ts --session <conversationId> [--cwd <path>] [--timeout <seconds>]");
    process.exit(2);
  }

  const controller = new AbortController();
  const onSignal = (code: number) => () => {
    controller.abort();
    process.exitCode = code;
  };
  process.on("SIGINT", onSignal(130));
  process.on("SIGTERM", onSignal(143));

  const outcome = await waitForCoworkResume({ cwd: rawCwd, sessionId, timeoutSeconds, pollMs }, controller.signal);
  if (controller.signal.aborted) process.exit(process.exitCode ?? 130);
  if (outcome.status === "events" && outcome.message) {
    process.stdout.write(`${outcome.message}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(outcome)}\n`);
  }
}
