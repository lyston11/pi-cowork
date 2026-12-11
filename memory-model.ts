import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { MemoryProfile } from "./memory-config.ts";

export interface MemoryModelUsage { inputTokens: number | null; outputTokens: number | null; source: "provider" | "cli" }
export interface MemoryModelResult { text: string; modelId: string; usage?: MemoryModelUsage }
export interface MemoryModelOptions { deadlineMs?: number }
// Missing, malformed and estimated usage is unknown, never a synthesized zero.
function reportedUsage(value: unknown, source: "provider" | "cli", anthropic = false): MemoryModelUsage | undefined {
  if (!record(value)) return undefined;
  const token = (v: unknown): number | null => Number.isSafeInteger(v) && (v as number) >= 0 ? v as number : null;
  let inputTokens = token(value[source === "cli" ? "inputTokens" : anthropic ? "input_tokens" : "prompt_tokens"]);
  const outputTokens = token(value[source === "cli" ? "outputTokens" : anthropic ? "output_tokens" : "completion_tokens"]);
  if (anthropic && inputTokens !== null) {
    for (const key of ["cache_read_input_tokens", "cache_creation_input_tokens"]) if (Object.hasOwn(value,key)) {
      const n = token(value[key]); inputTokens = n === null || inputTokens === null || !Number.isSafeInteger(inputTokens+n) ? null : inputTokens+n;
    }
  }
  return inputTokens === null && outputTokens === null ? undefined : { inputTokens, outputTokens, source };
}
function remaining(profile: MemoryProfile, options: MemoryModelOptions): number {
  if (options.deadlineMs === undefined) return profile.timeoutMs;
  if (!Number.isSafeInteger(options.deadlineMs) || options.deadlineMs <= Date.now()) fail("request deadline expired");
  return Math.min(profile.timeoutMs, options.deadlineMs - Date.now());
}
const maxResponseBytes = 512 * 1024;
class ModelError extends Error {}
function fail(message: string): never { throw new ModelError(`Memory model: ${message}`); }
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function validate(profile: MemoryProfile, input: string, maxOutputTokens: number): void {
  if (!record(profile) || !["http", "pi-cli"].includes(profile.runner)
      || typeof profile.model !== "string" || !profile.model.length || profile.model.length > 512
      || /[\s\x00-\x1f\x7f]/.test(profile.model)
      || !Number.isSafeInteger(profile.timeoutMs) || profile.timeoutMs < 1 || profile.timeoutMs > 300_000
      || typeof input !== "string" || !input.trim()
      || !Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1) fail("invalid request settings");
  const keys = profile.runner === "http" ? ["runner", "protocol", "baseUrl", "model", "apiKeyEnv", "timeoutMs"] : ["runner", "model", "timeoutMs"];
  if (Object.keys(profile).some(key => !keys.includes(key))) fail("invalid profile fields");
}
function endpoint(profile: MemoryProfile): URL {
  const value = profile.baseUrl;
  if (typeof value !== "string" || value.length > 2048 || /[\s\\?#]/.test(value)
      || !/^https?:\/\//.test(value)) fail("invalid HTTP base URL");
  let url: URL;
  try { url = new URL(value); } catch { return fail("invalid HTTP base URL"); }
  const authority = value.slice(value.indexOf("://") + 3).split("/")[0];
  const host = url.hostname.toLowerCase();
  const loopback = host === "localhost" || host === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(host);
  if (authority.includes("@") || url.username || url.password || url.search || url.hash
      || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback && profile.apiKeyEnv === undefined))
      || !/\/v1\/?$/.test(url.pathname) || /%(?![a-fA-F0-9]{2})/.test(value)) fail("invalid HTTP base URL");
  // baseUrl includes /v1 (optionally a proxy prefix), never a completion resource.
  url.pathname = url.pathname.replace(/\/$/, "") + (profile.protocol === "anthropic" ? "/messages" : "/chat/completions");
  return url;
}
async function boundedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const length = response.headers.get("content-length");
  if (length !== null && Number(length) > maxResponseBytes) {
    void response.body?.cancel().catch(() => {});
    fail("response exceeds 512 KiB");
  }
  if (!response.body) fail("invalid response");
  const reader = response.body.getReader();
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new ModelError("Memory model: request timed out"));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  let complete = false;
  try {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (true) {
      const { value, done } = await Promise.race([reader.read(), aborted]);
      if (done) { complete = true; break; }
      bytes += value.byteLength;
      if (bytes > maxResponseBytes) fail("response exceeds 512 KiB");
      chunks.push(value);
    }
    try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes))); }
    catch { return fail("invalid response"); }
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
async function runHttp(profile: MemoryProfile, input: string, maxOutputTokens: number, options: MemoryModelOptions): Promise<MemoryModelResult> {
  if (profile.protocol !== undefined && profile.protocol !== "openai" && profile.protocol !== "anthropic") fail("invalid HTTP protocol");
  const url = endpoint(profile);
  const anthropic = profile.protocol === "anthropic";
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  if (anthropic) headers["anthropic-version"] = "2023-06-01";
  if (profile.apiKeyEnv !== undefined) {
    if (typeof profile.apiKeyEnv !== "string" || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(profile.apiKeyEnv)) fail("invalid API key environment name");
    const key = process.env[profile.apiKeyEnv];
    if (!key?.trim() || /[\r\n\x00]/.test(key)) fail("API key environment variable is missing or invalid");
    headers[anthropic ? "x-api-key" : "authorization"] = anthropic ? key : `Bearer ${key}`;
  }
  const signal = AbortSignal.timeout(remaining(profile, options));
  try {
    // Exactly one fetch: no retries, redirect following, fallback, SDK, or tool loop.
    const response = await fetch(url, {
      method: "POST", redirect: "error", signal, headers,
      body: JSON.stringify({
        model: profile.model, messages: [{ role: "user", content: input }],
        ...(anthropic ? { max_tokens: maxOutputTokens } : { max_completion_tokens: maxOutputTokens }),
      }),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      fail("HTTP request failed");
    }
    const data = await boundedJson(response, signal);
    let text: unknown;
    if (record(data) && !Object.hasOwn(data, "error")) {
      if (anthropic && Array.isArray(data.content)) {
        if (data.content.some(block => !record(block) || typeof block.type !== "string"
            || block.type === "tool_use" || (block.type === "text" && typeof block.text !== "string"))) fail("invalid response");
        text = data.content.filter(block => block.type === "text").map(block => block.text).join("\n");
      } else if (!anthropic && Array.isArray(data.choices) && record(data.choices[0]) && record(data.choices[0].message)) {
        if (data.choices[0].message.tool_calls || data.choices[0].message.function_call) fail("invalid response");
        text = data.choices[0].message.content;
      }
    }
    if (typeof text !== "string" || !text.trim()) fail("invalid response");
    const usage = reportedUsage(record(data) ? data.usage : undefined, "provider", anthropic);
    return { text, modelId: profile.model, ...(usage ? { usage } : {}) };
  } catch (error) {
    if (signal.aborted) fail("request timed out");
    if (error instanceof ModelError) throw error;
    // Fetch/parser errors can embed URLs, request bodies, keys, or remote error bodies.
    return fail("HTTP request failed");
  }
}

/** Only this generated, dependency-free extension is loaded. Hooks/flags/settings were
 * checked against installed Pi 1.8.0. Unverified API families fail before inference.
 * Hook exceptions are swallowed by Pi, so a budget violation must exit the child. */
function budgetExtension(model: string, maxOutputTokens: number, input: string): string {
  return `import { writeFileSync } from "node:fs";
export default function(pi) {
  const expected = ${JSON.stringify(model)};
  const limit = ${maxOutputTokens};
  const input = ${JSON.stringify(input)};
  const inputLimit = Buffer.byteLength(input) + 256;
  const apis = ["openai-completions", "openai-responses", "azure-openai-responses", "openai-codex-responses", "anthropic-messages"];
  let requests = 0;
  const stop = (code = 78) => process.exit(Number.isInteger(code) ? code : 78);
  const verify = (ctx) => {
    const model = ctx.model;
    if (!model || model.provider + "/" + model.id !== expected || !apis.includes(model.api)) stop(79);
    if (model.compat?.supportsMaxOutputTokens === false) stop(80);
    return model.api;
  };
  pi.on("session_start", (_event, ctx) => { verify(ctx); pi.setActiveTools([]); });
  pi.on("before_agent_start", (_event, ctx) => { verify(ctx); });
  pi.on("message_end", event => {
    // Only explicit numeric CLI usage is retained; text mode itself has no usage contract.
    const message = event.message;
    if (message?.role !== "assistant" || !message.usage) return;
    const u = message.usage;
    const token = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
    let inputTokens = token(u.input);
    for (const key of ["cacheRead", "cacheWrite"]) if (Object.hasOwn(u, key)) {
      const n = token(u[key]); inputTokens = n === null || inputTokens === null || !Number.isSafeInteger(inputTokens+n) ? null : inputTokens+n;
    }
    const outputTokens = token(u.output);
    if (inputTokens !== null || outputTokens !== null) writeFileSync("reported-usage.json", JSON.stringify({ inputTokens, outputTokens }), { flag: "wx", mode: 0o600 });
  });
  pi.on("tool_call", stop);
  pi.on("before_provider_request", (event, ctx) => {
    try {
      const api = verify(ctx);
      if (++requests !== 1 || !event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) stop(81);
      const payload = { ...event.payload };
      // Only the provided sanitized batch enters the independent compression request.
      // Pi's coding prompt, context patches and runtime environment are not memory evidence.
      delete payload.system; delete payload.instructions; delete payload.messages; delete payload.input;
      if (api === "anthropic-messages" || api === "openai-completions") payload.messages = [{ role: "user", content: input }];
      else {
        payload.input = [{ role: "user", content: [{ type: "input_text", text: input }] }];
        payload.instructions = "Return only the requested JSON from the supplied historical evidence.";
      }
      const field = api === "anthropic-messages" ? "max_tokens"
        : api === "openai-completions" ? ("max_tokens" in payload && !("max_completion_tokens" in payload) ? "max_tokens" : "max_completion_tokens")
        : "max_output_tokens";
      const previous = payload[field];
      delete payload.max_tokens; delete payload.max_completion_tokens; delete payload.max_output_tokens;
      payload[field] = Number.isSafeInteger(previous) && previous > 0 ? Math.min(previous, limit) : limit;
      delete payload.tools; delete payload.tool_choice; delete payload.parallel_tool_calls;
      delete payload.functions; delete payload.function_call; delete payload.temperature; delete payload.best_of;
      if (api === "openai-completions") payload.n = 1;
      if (api === "anthropic-messages") delete payload.thinking;
      const bytes = value => typeof value === "string" ? Buffer.byteLength(value) :
        Array.isArray(value) ? value.reduce((n, v) => n + bytes(v), 0) :
        value && typeof value === "object" ? Object.values(value).reduce((n, v) => n + bytes(v), 0) : 0;
      if (bytes([payload.messages, payload.input, payload.instructions, payload.system]) + 64 > inputLimit) stop(82);
      writeFileSync("budget-applied", "bounded", { flag: "wx", mode: 0o600 });
      return payload;
    } catch { stop(); }
  });
}
`;
}

function invokePi(args: string[], cwd: string, input: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("pi", args, {
      cwd, shell: false, detached: process.platform !== "win32", windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: cwd, PI_CODING_AGENT_SESSION_DIR: cwd },
    });
    const output: Buffer[] = [];
    let bytes = 0;
    let failure: string | undefined;
    const terminate = (reason: string) => {
      failure ??= reason;
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch { child.kill("SIGKILL"); }
    };
    const timer = setTimeout(() => terminate("pi-cli request timed out"), timeoutMs);
    const consume = (chunk: Buffer, stdout: boolean) => {
      bytes += chunk.length;
      if (bytes > maxResponseBytes) terminate("pi-cli output exceeds 512 KiB");
      else if (stdout && !failure) output.push(chunk);
    };
    child.stdout.on("data", chunk => consume(chunk, true));
    child.stderr.on("data", chunk => consume(chunk, false)); // Count, never retain or expose diagnostics.
    child.stdin.on("error", () => terminate("pi-cli input failed"));
    child.on("error", () => { failure ??= "pi-cli could not start"; });
    child.on("close", code => {
      clearTimeout(timer);
      if (failure || code !== 0) {
        reject(new ModelError(`Memory model: ${failure ?? (code !== null && code >= 78 && code <= 82 ? `pi-cli budget guard rejected the request (${code})` : "pi-cli request failed")}`));
        return;
      }
      try { resolve(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(output))); }
      catch { reject(new ModelError("Memory model: invalid pi-cli response")); }
    });
    // stdin is literal text, not argv/@file expansion. Prefix prevents Pi slash/bang commands.
    child.stdin.end(`Memory compression request:\n\n${input}`);
  });
}

async function runPi(profile: MemoryProfile, input: string, maxOutputTokens: number, options: MemoryModelOptions): Promise<MemoryModelResult> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[^\s*?]+$/.test(profile.model)) fail("invalid pi-cli model");
  const stateDir = process.env.PI_COWORK_STATE_DIR || join(homedir(), ".pi", "agent", "state", "pi-handoff");
  if (!isAbsolute(stateDir)) fail("state directory must be absolute");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const cwd = mkdtempSync(join(stateDir, "memory-model-"));
  try {
    // Keep native auth/model resolution on this machine without copying secret bytes.
    // Pi 1.8 resolves auth symlinks for locking and writes refreshes through the alias.
    // Settings/resources remain isolated; repository endpoints cannot enter this run.
    let agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
    if (agentDir === "~" || agentDir.startsWith("~/")) agentDir = join(homedir(), agentDir.slice(2));
    if (!isAbsolute(agentDir)) fail("Pi user configuration directory must be absolute");
    for (const name of ["auth.json", "models.json"]) {
      const original = join(agentDir, name);
      if (existsSync(original)) symlinkSync(realpathSync(original), join(cwd, name), "file");
    }
    writeFileSync(join(cwd, "settings.json"), JSON.stringify({
      retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0, timeoutMs: profile.timeoutMs } },
      compaction: { enabled: false }, cacheWarming: "off", transport: "sse", enableAnalytics: false,
      quietStartup: true, packages: [], defaultProjectTrust: "never",
    }), { flag: "wx", mode: 0o600 });
    const slash = profile.model.indexOf("/");
    // Defense in depth: normal provider serialization starts from this cap as well.
    if (!existsSync(join(cwd, "models.json"))) writeFileSync(join(cwd, "models.json"), JSON.stringify({ providers: {
      [profile.model.slice(0, slash)]: { modelOverrides: { [profile.model.slice(slash + 1)]: { maxTokens: maxOutputTokens } } },
    } }), { flag: "wx", mode: 0o600 });
    const extension = join(cwd, "budget.ts");
    writeFileSync(extension, budgetExtension(profile.model, maxOutputTokens, input), { flag: "wx", mode: 0o600 });
    const text = await invokePi([
      "--print", "--model", profile.model, "--mode", "text", "--thinking", "off",
      "--no-tools", "--no-extensions", "-e", extension, "--no-mcp", "--no-skills",
      "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-session", "--no-approve", "--offline",
      "--agent-dir", cwd, "--session-dir", cwd,
      "--system-prompt", "Compress the supplied memory as requested. Return only the requested text; do not use tools.",
    ], cwd, input, remaining(profile, options));
    if (readFileSync(join(cwd, "budget-applied"), "utf8") !== "bounded") fail("pi-cli budget guard did not run");
    if (!text.trim()) fail("invalid pi-cli response");
    let usage: MemoryModelUsage | undefined;
    if (existsSync(join(cwd,"reported-usage.json"))) {
      const raw = readFileSync(join(cwd,"reported-usage.json"),"utf8");
      if (raw.length <= 1024) { try { usage = reportedUsage(JSON.parse(raw),"cli"); } catch { /* Unknown usage remains absent. */ } }
    }
    return { text: text.trim(), modelId: profile.model, ...(usage ? { usage } : {}) };
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

/** One budgeted attempt, never fallback. Limits on input/budget/concurrency belong to the caller. */
export async function runMemoryModel(profile: MemoryProfile, input: string, maxOutputTokens: number, options: MemoryModelOptions = {}): Promise<MemoryModelResult> {
  try {
    validate(profile, input, maxOutputTokens);
    remaining(profile, options);
    return await (profile.runner === "pi-cli" ? runPi(profile, input, maxOutputTokens, options) : runHttp(profile, input, maxOutputTokens, options));
  } catch (error) {
    if (error instanceof ModelError) throw error;
    return fail("request failed");
  }
}
