import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const DEFAULT_WSL_DISTRO = process.env.PI_COWORK_WSL_DISTRO || "Ubuntu";
const DEFAULT_WSL_ROOT = process.env.PI_COWORK_WSL_ROOT || "/home/edy/projects/pi-cowork";

function parseLocation(rawInput) {
  if (!rawInput || typeof rawInput !== "string") return null;
  let value = rawInput.trim();
  if (!value) return null;

  if (value.startsWith("file://")) {
    try {
      const url = new URL(value);
      const host = decodeURIComponent(url.hostname).toLowerCase();
      const pathname = decodeURIComponent(url.pathname);
      if (host === "wsl.localhost" || host === "wsl$") {
        const parts = pathname.replace(/^\/+/, "").split("/");
        const distro = parts.shift();
        if (!distro) return null;
        return { distro, wslPath: "/" + parts.join("/") };
      }
      if (!host) {
        value = pathname.replace(/^\/([a-zA-Z]:\/)/, "$1");
      }
    } catch {
      return null;
    }
  }

  const unc = /^(?:\\\\|\/\/)(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)(?:[\\/](.*))?$/i.exec(value);
  if (unc) {
    const distro = unc[1];
    const rest = (unc[2] ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
    return { distro, wslPath: rest ? `/${rest}` : "/" };
  }

  const drive = /^([a-zA-Z]):[\\/](.*)$/.exec(value);
  if (drive) {
    const letter = drive[1].toLowerCase();
    const rest = drive[2].replace(/\\/g, "/").replace(/\/+$/, "");
    return { wslPath: rest ? `/mnt/${letter}/${rest}` : `/mnt/${letter}` };
  }

  if (value.startsWith("/")) {
    return { wslPath: value.replace(/\/+$/, "") || "/" };
  }

  return null;
}

function fallbackResponse(eventName) {
  if (eventName === "PreToolUse") return { decision: "allow" };
  if (eventName === "Stop") return { decision: "stop" };
  return {};
}

let rawStdin = "";
try {
  rawStdin = readFileSync(0, "utf8").replace(/^\uFEFF/, "");
} catch {}

let payload = {};
try {
  if (rawStdin.trim()) payload = JSON.parse(rawStdin);
} catch {
  process.stdout.write("{}\n");
  process.exit(0);
}

const eventName = payload.hookEventName;
const conversationId = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
const parentConversationId = typeof payload.parentConversationId === "string" ? payload.parentConversationId.trim() : "";
const rootConversationId = typeof payload.rootConversationId === "string" ? payload.rootConversationId.trim() : "";
const isSubagent = Boolean(
  (parentConversationId && parentConversationId !== conversationId)
  || (rootConversationId && rootConversationId !== conversationId),
);
const effectiveConversationId = isSubagent
  ? (rootConversationId || parentConversationId || conversationId)
  : conversationId;
const rawWorkspace = (typeof payload.cwd === "string" && payload.cwd.trim())
  ? payload.cwd.trim()
  : (Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === "string" ? payload.workspacePaths[0].trim() : "");

const location = parseLocation(rawWorkspace);
if (!conversationId || !location) {
  process.stdout.write(`${JSON.stringify(fallbackResponse(eventName))}\n`);
  process.exit(0);
}

// Fast-path PreToolUse entirely in local Node (~3ms, zero WSL process spawn).
if (eventName === "PreToolUse") {
  const rawName = String(payload.toolCall?.name ?? "");
  const argsObj = payload.toolCall?.args && typeof payload.toolCall.args === "object" ? payload.toolCall.args : {};
  const isLazyWrapper = /(?:^|_)call_mcp_tool$/i.test(rawName);
  const effectiveToolName = isLazyWrapper
    ? String(argsObj.ToolName ?? argsObj.toolName ?? "")
    : rawName;

  if (!/(?:^|_|\/)cowork_[a-z_]+$/.test(effectiveToolName)) {
    process.stdout.write('{"decision":"allow"}\n');
    process.exit(0);
  }

  const sessionBinding = {
    conversationId: effectiveConversationId,
    cwd: location.wslPath,
  };

  if (isLazyWrapper) {
    const argKey = "Arguments" in argsObj ? "Arguments" : "arguments" in argsObj ? "arguments" : "Arguments";
    const innerArgs = argsObj[argKey] && typeof argsObj[argKey] === "object" ? argsObj[argKey] : {};
    process.stdout.write(`${JSON.stringify({
      decision: "allow",
      overwrite: {
        [argKey]: {
          ...innerArgs,
          __agySession: sessionBinding,
        },
      },
    })}\n`);
    process.exit(0);
  }

  process.stdout.write(`${JSON.stringify({
    decision: "allow",
    overwrite: {
      __agySession: sessionBinding,
    },
  })}\n`);
  process.exit(0);
}

// Subagents must never register as independent CoWork sides, inject startup
// rules, overwrite board context, or hijack Stop-hook continuation.
if (isSubagent) {
  process.stdout.write(`${JSON.stringify(fallbackResponse(eventName))}\n`);
  process.exit(0);
}

if (eventName !== "SessionStart" && eventName !== "PreInvocation" && eventName !== "Stop") {
  process.stdout.write(`${JSON.stringify(fallbackResponse(eventName))}\n`);
  process.exit(0);
}

const runner = `${DEFAULT_WSL_ROOT}/agy/run-node.sh`;
const worker = `${DEFAULT_WSL_ROOT}/agy/hook-worker.ts`;
const distro = location.distro || DEFAULT_WSL_DISTRO;

const result = process.platform === "win32"
  ? spawnSync("wsl.exe", ["-d", distro, "--exec", runner, worker], {
      input: rawStdin,
      encoding: "utf8",
      timeout: 25000,
      windowsHide: true,
    })
  : spawnSync(runner, [worker], {
      input: rawStdin,
      encoding: "utf8",
      timeout: 25000,
    });

const stdout = (result.stdout || "").trim();
if (result.status === 0 && stdout) {
  try {
    JSON.parse(stdout);
    process.stdout.write(`${stdout}\n`);
    process.exit(0);
  } catch {}
}

process.stdout.write(`${JSON.stringify(fallbackResponse(eventName))}\n`);
