import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_WSL_DISTRO = process.env.PI_COWORK_WSL_DISTRO || "Ubuntu";
const DEFAULT_WSL_ROOT = process.env.PI_COWORK_WSL_ROOT || "/home/edy/projects/pi-cowork";
const LS_ADDRESS = (process.env.ANTIGRAVITY_LS_ADDRESS || "").trim();
const CSRF_TOKEN = (process.env.ANTIGRAVITY_CSRF_TOKEN || "").trim();

function resolveAgentApiCommand() {
  if (process.platform !== "win32") {
    return { command: "agentapi", prefixArgs: [] };
  }
  const candidates = [
    join(homedir(), ".gemini", "antigravity", "bin", "agentapi.bat"),
    ...(process.env.PATH || "").split(";").map((dir) => join(dir.trim(), "agentapi.bat")),
  ];
  for (const bat of candidates) {
    try {
      if (!existsSync(bat)) continue;
      const text = readFileSync(bat, "utf8");
      const match = /"([^"]+language_server\.exe)"\s+agentapi/i.exec(text);
      if (match && existsSync(match[1])) {
        return { command: match[1], prefixArgs: ["agentapi"] };
      }
    } catch {}
  }
  return { command: "agentapi.bat", prefixArgs: [] };
}

const agentApi = resolveAgentApiCommand();

async function checkConversationState(conversationId) {
  if (!LS_ADDRESS || !CSRF_TOKEN) {
    return { status: "idle" };
  }
  try {
    const resp = await fetch(`http://${LS_ADDRESS}/product.v1.ConversationService/GetConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": CSRF_TOKEN,
      },
      body: JSON.stringify({ conversationId }),
      signal: AbortSignal.timeout(5000),
    });
    if (resp.status === 404) return { status: "drop" };
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      if (/not[_\s-]?found/i.test(text)) return { status: "drop" };
      return { status: "error", error: `HTTP ${resp.status}: ${text.slice(0, 200)}` };
    }
    const data = await resp.json();
    const conv = data?.conversation ?? data;
    if (conv?.annotations?.archived === true) return { status: "drop" };
    const parentId = typeof conv?.metadata?.parentConversationId === "string" ? conv.metadata.parentConversationId.trim() : "";
    const rootId = typeof conv?.metadata?.rootConversationId === "string" ? conv.metadata.rootConversationId.trim() : "";
    if ((parentId && parentId !== conversationId) || (rootId && rootId !== conversationId)) {
      return { status: "drop" };
    }
    const runState = String(conv?.state?.runState ?? "");
    if (runState && runState !== "RUN_STATE_IDLE") {
      return { status: "busy", runState };
    }
    return { status: "idle" };
  } catch (error) {
    return { status: "error", error: error instanceof Error ? error.message : String(error) };
  }
}

function sendAgentApiMessage(conversationId, message) {
  return new Promise((done, fail) => {
    execFile(
      agentApi.command,
      [...agentApi.prefixArgs, "send-message", "--title=CoWork 事件定向续跑", conversationId, message],
      {
        env: process.env,
        timeout: 20_000,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          fail(new Error(stderr?.trim() || stdout?.trim() || error.message));
          return;
        }
        done(stdout?.trim() || "");
      },
    );
  });
}

let child = null;
let stopped = false;
let metaSyncTimer = null;
let webApp = null;
const pendingToolCalls = new Map();

function writeToDaemon(payload) {
  if (!child || !child.stdin || child.stdin.destroyed) return false;
  try {
    child.stdin.write(`${JSON.stringify(payload)}\n`);
    return true;
  } catch {
    return false;
  }
}

function writeAck(ack) {
  writeToDaemon(ack);
}

function callDaemonTool(name, args) {
  return new Promise((resolve, reject) => {
    if (!child || !child.stdin || child.stdin.destroyed) {
      reject(new Error("CoWork daemon is restarting; please retry in a moment."));
      return;
    }
    const requestId = randomUUID();
    const timer = setTimeout(() => {
      pendingToolCalls.delete(requestId);
      reject(new Error(`CoWork tool ${name} timed out`));
    }, 20_000);
    timer.unref();
    pendingToolCalls.set(requestId, { resolve, reject, timer });
    const ok = writeToDaemon({ type: "tool_call", requestId, name, arguments: args ?? {} });
    if (!ok) {
      clearTimeout(timer);
      pendingToolCalls.delete(requestId);
      reject(new Error("Failed to send tool call to CoWork daemon"));
    }
  });
}

async function loadSidecarSdk() {
  try {
    return await import("sidecar_sdk");
  } catch {
    const appDataDir = (process.env.ANTIGRAVITY_APP_DATA_DIR || "").trim() || join(homedir(), ".gemini", "antigravity");
    const fallbackPath = join(appDataDir, "lib", "node_modules", "sidecar_sdk", "index.mjs");
    if (!existsSync(fallbackPath)) {
      throw new Error(`sidecar_sdk not found at ${fallbackPath}`);
    }
    return await import(pathToFileURL(fallbackPath).href);
  }
}

function readBoardHtml() {
  const candidates = [
    join(import.meta.dirname, "board-sidecar.html"),
    join(DEFAULT_WSL_ROOT, "agy", "board-sidecar.html"),
  ];
  for (const path of candidates) {
    if (existsSync(path)) return readFileSync(path, "utf8");
  }
  return '<!doctype html><html><body><p>board-sidecar.html missing. Re-run npm run build:agy-board && npm run install:agy.</p></body></html>';
}

async function startWebUiIfConfigured() {
  if (!process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) return;
  try {
    const { SidecarApp } = await loadSidecarSdk();
    const app = new SidecarApp();
    app.page("/", () => readBoardHtml());
    app.api("/api/cowork/tool", async (data) => {
      const name = String(data?.name ?? "");
      const args = data?.arguments && typeof data.arguments === "object" ? data.arguments : {};
      return await callDaemonTool(name, args);
    }, "POST");
    await app.run();
    webApp = app;
    console.log(`[cowork-resume] sidecar web UI listening on port=${process.env.ANTIGRAVITY_SIDECAR_WEB_PORT}`);
  } catch (error) {
    console.error(`[cowork-resume] failed to start sidecar web UI: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function syncConversationMetadata() {
  if (stopped || !LS_ADDRESS || !CSRF_TOKEN || !child) return;
  try {
    const entries = {};
    let pageToken = "";
    for (let page = 0; page < 3; page++) {
      const resp = await fetch(`http://${LS_ADDRESS}/product.v1.ConversationService/ListConversations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": CSRF_TOKEN,
        },
        body: JSON.stringify({
          pageSize: 100,
          includeArchived: true,
          ...(pageToken ? { pageToken } : {}),
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (!resp.ok) break;
      const data = await resp.json();
      for (const conv of data?.conversations ?? []) {
        const id = typeof conv?.id === "string" ? conv.id.trim() : "";
        if (!id) continue;
        const parentId = typeof conv?.metadata?.parentConversationId === "string" ? conv.metadata.parentConversationId.trim() : "";
        const rootId = typeof conv?.metadata?.rootConversationId === "string" ? conv.metadata.rootConversationId.trim() : "";
        if ((parentId && parentId !== id) || (rootId && rootId !== id)) continue;
        const title = typeof conv?.annotations?.title === "string" ? conv.annotations.title.trim() : "";
        const summary = typeof conv?.state?.summary === "string" ? conv.state.summary.trim() : "";
        const runState = typeof conv?.state?.runState === "string" ? conv.state.runState.trim() : "";
        const updatedAt = typeof conv?.state?.updateTime === "string" ? conv.state.updateTime.trim() : new Date().toISOString();
        entries[id] = {
          ...(title ? { title } : {}),
          ...(summary ? { summary } : {}),
          ...(runState ? { runState } : {}),
          archived: conv?.annotations?.archived === true,
          updatedAt,
        };
      }
      pageToken = typeof data?.nextPageToken === "string" ? data.nextPageToken.trim() : "";
      if (!pageToken) break;
    }
    if (Object.keys(entries).length > 0) {
      writeToDaemon({ type: "sync_meta", entries });
    }
  } catch {
    /* Best-effort title sync for human board UI. */
  }
}

async function handleDispatch(packet) {
  const { requestId, sideId, conversationId, throughSeq, message } = packet;
  try {
    const state = await checkConversationState(conversationId);
    if (state.status === "drop") {
      console.log(`[cowork-resume] dropping archived/missing conversation ${conversationId} (${sideId})`);
      writeAck({ type: "ack", requestId, ok: false, drop: true });
      return;
    }
    if (state.status === "busy") {
      writeAck({ type: "ack", requestId, ok: false, busy: true });
      return;
    }
    if (state.status === "error") {
      console.error(`[cowork-resume] GetConversation failed for ${conversationId}: ${state.error}`);
      writeAck({ type: "ack", requestId, ok: false, error: state.error });
      return;
    }

    await sendAgentApiMessage(conversationId, message);
    console.log(`[cowork-resume] delivered seq=${throughSeq} to conversation=${conversationId} (${sideId})`);
    writeAck({ type: "ack", requestId, ok: true });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[cowork-resume] send-message failed for ${conversationId}: ${msg}`);
    writeAck({ type: "ack", requestId, ok: false, error: msg });
  }
}

function launchDaemon() {
  if (stopped) return;
  const runner = `${DEFAULT_WSL_ROOT}/agy/run-node.sh`;
  const script = `${DEFAULT_WSL_ROOT}/agy/resume-daemon.ts`;
  child = process.platform === "win32"
    ? spawn("wsl.exe", ["-d", DEFAULT_WSL_DISTRO, "--exec", runner, script], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      })
    : spawn(runner, [script], {
        stdio: ["pipe", "pipe", "pipe"],
      });

  console.log(`[cowork-resume] started WSL resume daemon pid=${child.pid} agentapi=${agentApi.command}`);
  void syncConversationMetadata();
  if (metaSyncTimer) clearInterval(metaSyncTimer);
  metaSyncTimer = setInterval(() => void syncConversationMetadata(), 15_000);
  metaSyncTimer.unref();

  let stdoutBuf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      try {
        const packet = JSON.parse(line);
        if (packet?.type === "dispatch") {
          void handleDispatch(packet);
        } else if (packet?.type === "tool_result" && typeof packet.requestId === "string") {
          const pending = pendingToolCalls.get(packet.requestId);
          if (pending) {
            pendingToolCalls.delete(packet.requestId);
            clearTimeout(pending.timer);
            pending.resolve(packet.result);
          }
        }
      } catch (error) {
        console.error(`[cowork-resume] malformed daemon line: ${line.slice(0, 200)}`);
      }
    }
  });

  child.stderr.on("data", (chunk) => {
    process.stderr.write(chunk);
  });

  child.on("exit", (code, signal) => {
    child = null;
    for (const [reqId, pending] of pendingToolCalls.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`CoWork daemon exited (code=${code}, signal=${signal})`));
      pendingToolCalls.delete(reqId);
    }
    if (stopped) return;
    console.error(`[cowork-resume] daemon exited (code=${code}, signal=${signal}); restarting in 2s`);
    setTimeout(launchDaemon, 2000);
  });
}

function shutdown() {
  stopped = true;
  if (metaSyncTimer) {
    clearInterval(metaSyncTimer);
    metaSyncTimer = null;
  }
  if (webApp) {
    try { void webApp.close(); } catch {}
    webApp = null;
  }
  if (child) {
    try { child.stdin?.end(); } catch {}
    try { child.kill("SIGTERM"); } catch {}
  }
  setTimeout(() => process.exit(0), 300).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

launchDaemon();
void startWebUiIfConfigured();
