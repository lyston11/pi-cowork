import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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

function writeAck(ack) {
  if (!child || !child.stdin || child.stdin.destroyed) return;
  try {
    child.stdin.write(`${JSON.stringify(ack)}\n`);
  } catch {}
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
    if (stopped) return;
    console.error(`[cowork-resume] daemon exited (code=${code}, signal=${signal}); restarting in 2s`);
    setTimeout(launchDaemon, 2000);
  });
}

function shutdown() {
  stopped = true;
  if (child) {
    try { child.stdin?.end(); } catch {}
    try { child.kill("SIGTERM"); } catch {}
  }
  setTimeout(() => process.exit(0), 300).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

launchDaemon();
