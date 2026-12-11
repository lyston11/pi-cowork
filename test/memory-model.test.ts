import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { loadMemoryConfig, type MemoryProfile } from "../memory-config.ts";
import { runMemoryModel } from "../memory-model.ts";

const bound = 512 * 1024;
const secret = "DO-NOT-EXPOSE-test-secret";
function env(t: TestContext, name: string, value?: string) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
}
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pi-memory-model-test-"));
  const state = join(root, "state");
  mkdirSync(state);
  env(t, "PI_COWORK_STATE_DIR", state);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(state, "memory-config.json");
  return { root, state, path, config(value: unknown) { writeFileSync(path, JSON.stringify(value)); return loadMemoryConfig(); } };
}
function http(overrides: Partial<MemoryProfile> = {}): MemoryProfile {
  return { runner: "http", baseUrl: "https://example.invalid/v1", model: "test-model", timeoutMs: 1_000, ...overrides };
}
function valid(profiles: Record<string, unknown> = { primary: http() }) { return { defaultProfile: "primary", profiles }; }
function ok(text = "summary"): Response { return Response.json({ choices: [{ message: { content: text } }] }); }
function sanitized(error: unknown): boolean {
  assert(error instanceof Error);
  assert(!String(error).includes(secret));
  assert(!error.cause);
  return true;
}
async function server(t: TestContext, handler: RequestListener): Promise<string> {
  const instance = createServer(handler);
  await new Promise<void>(resolve => instance.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => { instance.closeAllConnections(); instance.close(() => resolve()); }));
  const address = instance.address();
  assert(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}/v1`;
}

test("user config defaults, explicit selection/fallback, and disabling", t => {
  const f = fixture(t);
  const result = f.config({ profiles: { primary: { runner: "http", baseUrl: "http://127.0.0.1:8080/v1/", model: "small" }, spare: { runner: "pi-cli", model: "openai/gpt-4o-mini" } }, defaultProfile: "primary" });
  assert.equal(result.path, f.path);
  assert.equal(result.gap, undefined);
  assert.deepEqual(result.config, {
    enabled: true, defaultProfile: "primary", fallbackProfiles: [],
    profiles: {
      primary: { runner: "http", protocol: "openai", baseUrl: "http://127.0.0.1:8080/v1", model: "small", timeoutMs: 60_000 },
      spare: { runner: "pi-cli", model: "openai/gpt-4o-mini", timeoutMs: 60_000 },
    }, maxConcurrency: 1, maxAttempts: 3, debounceMs: 30_000, maxInputTokens: 6_000,
    maxOutputTokens: 2_000, maxCallsPerDay: 100, maxTokensPerDay: 200_000,
  });
  assert.equal(f.config({ ...valid(), enabled: false }).config?.enabled, false);
  assert.equal(f.config({ ...valid(), enabled: true }).config?.enabled, true);
  assert.equal(f.config({ profiles: { primary: http() } }).config?.enabled, false);
  assert.equal(f.config({}).config?.enabled, false);
  assert.deepEqual(f.config({ ...valid({ primary: http(), spare: http() }), fallbackProfiles: ["spare"] }).config?.fallbackProfiles, ["spare"]);
  assert.equal(f.config({ ...valid(), maxAttempts: 100, maxConcurrency: 16, debounceMs: 0, maxCallsPerDay: 0, maxTokensPerDay: 0 }).config?.maxAttempts, 100);
});

test("missing user config is disabled, repo files ignored, no cwd fallback or writes", t => {
  const f = fixture(t);
  const repo = join(f.root, "repo");
  mkdirSync(join(repo, ".pi"), { recursive: true });
  writeFileSync(join(repo, "memory-config.json"), JSON.stringify(valid()));
  writeFileSync(join(repo, ".pi", "memory-config.json"), JSON.stringify(valid()));
  const cwd = process.cwd();
  process.chdir(repo);
  t.after(() => process.chdir(cwd));
  const missing = loadMemoryConfig();
  assert.equal(missing.config, null);
  assert.equal(missing.path, f.path);
  assert.match(missing.gap!, /missing/);
  assert.deepEqual(readdirSync(f.state), []);
  env(t, "PI_COWORK_STATE_DIR", ".");
  assert.match(loadMemoryConfig().gap!, /absolute/);
});

test("default state path is under the user's home, not the repo", t => {
  const f = fixture(t);
  env(t, "HOME", f.root);
  env(t, "USERPROFILE", f.root);
  env(t, "PI_COWORK_STATE_DIR");
  const loaded = loadMemoryConfig();
  assert.equal(loaded.path, join(homedir(), ".pi", "agent", "state", "pi-handoff", "memory-config.json"));
  assert.equal(loaded.config, null);
  env(t, "PI_COWORK_STATE_DIR", "");
  assert.equal(loadMemoryConfig().path, loaded.path);
});

test("strict config rejects unknown fields, invalid profiles, selection and limits without leaking values", t => {
  const f = fixture(t);
  const invalid: unknown[] = [
    null, [], "bad", { unknown: secret }, { enabled: "true" }, { enabled: true }, { profiles: [] },
    { ...valid(), apiKey: secret }, { ...valid(), defaultProfile: "missing" },
    { ...valid(), fallbackProfiles: "primary" }, { ...valid(), fallbackProfiles: ["missing"] },
    { ...valid(), fallbackProfiles: ["primary", "primary"] },
    ...[
      { ...http(), apiKey: secret }, { ...http(), protocol: "unknown" }, { ...http(), apiKeyEnv: "bad-name" },
      { ...http(), apiKeyEnv: "" }, { ...http(), apiKeyEnv: null }, { ...http(), model: " " },
      { ...http(), timeoutMs: 0 }, { ...http(), timeoutMs: 300_001 }, { ...http(), runner: "unknown" },
      { runner: "pi-cli", model: "fuzzy" }, { runner: "pi-cli", model: "openai/*" },
      { runner: "pi-cli", model: "openai/model", apiKeyEnv: "KEY" },
      { runner: "pi-cli", model: "openai/model", protocol: "openai" },
    ].map(profile => valid({ primary: profile })),
    { ...valid(), profiles: JSON.parse('{"__proto__":{}}') },
    { ...valid(), maxConcurrency: 17 }, { ...valid(), maxAttempts: 101 },
    { ...valid(), profiles: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`p${i}`, http()])) },
  ];
  for (const key of ["maxConcurrency", "maxAttempts", "maxInputTokens", "maxOutputTokens", "maxCallsPerDay", "maxTokensPerDay", "debounceMs"]) {
    for (const value of [-1, 1.5, "3", null, Number.MAX_SAFE_INTEGER + 1]) invalid.push({ ...valid(), [key]: value });
  }
  for (const value of invalid) {
    const loaded = f.config(value);
    assert.equal(loaded.config, null, JSON.stringify(value));
    assert.match(loaded.gap!, /^Invalid memory configuration/);
    assert(!loaded.gap!.includes(secret));
  }
});

test("malformed, oversized and non-file config never throw or expose contents", t => {
  const f = fixture(t);
  for (const contents of [`{"${secret}":`, " ".repeat(bound + 1), Buffer.from([0xff])]) {
    writeFileSync(f.path, contents);
    const result = loadMemoryConfig();
    assert.equal(result.config, null);
    assert(!result.gap!.includes(secret));
  }
  rmSync(f.path);
  mkdirSync(f.path);
  assert.equal(loadMemoryConfig().config, null);
});

test("URLs require clean /v1 roots and HTTPS except unauthenticated loopback", t => {
  const f = fixture(t);
  for (const baseUrl of ["https://example.invalid/v1", "https://example.invalid/proxy/v1/", "http://localhost:8000/v1", "http://127.0.0.1/v1", "http://127.0.0.2/v1", "http://[::1]:8000/v1"]) {
    assert(f.config(valid({ primary: http({ baseUrl }) })).config, baseUrl);
  }
  for (const baseUrl of [
    "https://example.invalid/v1?", "https://example.invalid/v1#", `https://example.invalid/v1?key=${secret}`,
    `https://user:${secret}@example.invalid/v1`, "https://@example.invalid/v1", "http://example.invalid/v1",
    "http://127.0.0.1.example.invalid/v1", "http://192.168.1.1/v1", "ftp://example.invalid/v1",
    "https://example.invalid", "https://example.invalid/v1/chat/completions", "https://example.invalid/v1/messages",
    "https://example.invalid/%no/v1", "https://example.invalid\\v1", "https://example.invalid/v1\n", "not a URL", "/v1",
  ]) assert.equal(f.config(valid({ primary: http({ baseUrl }) })).config, null, baseUrl);
  assert.equal(f.config(valid({ primary: http({ baseUrl: "http://localhost/v1", apiKeyEnv: "KEY" }) })).config, null);
  assert(f.config(valid({ primary: http({ apiKeyEnv: "KEY" }) })).config);
});

test("OpenAI uses one bounded POST, default protocol and max_completion_tokens (no temperature)", async t => {
  env(t, "MEMORY_TEST_KEY", secret);
  const calls: [unknown, RequestInit | undefined][] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, options?: RequestInit) => { calls.push([url, options]); return ok(); });
  assert.deepEqual(await runMemoryModel(http({ baseUrl: "https://example.invalid/proxy/v1/", apiKeyEnv: "MEMORY_TEST_KEY" }), "private input", 37), { text: "summary", modelId: "test-model" });
  assert.equal(calls.length, 1);
  const [url, request] = calls[0];
  assert.equal(String(url), "https://example.invalid/proxy/v1/chat/completions");
  assert.equal(request?.method, "POST");
  assert.equal(request?.redirect, "error");
  assert(request?.signal instanceof AbortSignal);
  assert.equal((request?.headers as Record<string, string>).authorization, `Bearer ${secret}`);
  assert.deepEqual(JSON.parse(String(request?.body)), { model: "test-model", messages: [{ role: "user", content: "private input" }], max_completion_tokens: 37 });
});

test("Anthropic uses /messages, version/key headers and max_tokens", async t => {
  env(t, "MEMORY_TEST_KEY", secret);
  let seen: RequestInit | undefined;
  t.mock.method(globalThis, "fetch", async (url: unknown, options?: RequestInit) => {
    assert.equal(String(url), "https://example.invalid/v1/messages"); seen = options;
    return Response.json({ content: [{ type: "text", text: "first" }, { type: "text", text: "second" }] });
  });
  assert.deepEqual(await runMemoryModel(http({ protocol: "anthropic", apiKeyEnv: "MEMORY_TEST_KEY" }), "input", 41), { text: "first\nsecond", modelId: "test-model" });
  assert.equal((seen?.headers as Record<string, string>)["anthropic-version"], "2023-06-01");
  assert.equal((seen?.headers as Record<string, string>)["x-api-key"], secret);
  assert.equal((seen?.headers as Record<string, string>).authorization, undefined);
  assert.deepEqual(JSON.parse(String(seen?.body)), { model: "test-model", messages: [{ role: "user", content: "input" }], max_tokens: 41 });
});

test("configured key is required and read fresh locally; no implicit provider env lookup", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => ok());
  for (const key of [undefined, "", "  ", `${secret}\n`]) {
    env(t, "MEMORY_TEST_KEY", key);
    await assert.rejects(runMemoryModel(http({ apiKeyEnv: "MEMORY_TEST_KEY" }), "input", 10), error => sanitized(error) && /environment/.test(String(error)));
  }
  assert.equal(fetch.mock.callCount(), 0);
  env(t, "MEMORY_TEST_KEY", "rotated-key");
  await runMemoryModel(http({ apiKeyEnv: "MEMORY_TEST_KEY" }), "input", 10);
  assert.equal(((fetch.mock.calls[0].arguments as unknown as [URL, RequestInit])[1].headers as Record<string, string>).authorization, "Bearer rotated-key");
});

test("loopback no-auth endpoints get no ambient credentials, for either protocol", async t => {
  env(t, "OPENAI_API_KEY", secret); env(t, "ANTHROPIC_API_KEY", secret);
  let count = 0;
  const baseUrl = await server(t, (request, response) => {
    count++;
    assert.equal(request.headers.authorization, undefined); assert.equal(request.headers["x-api-key"], undefined);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(request.url === "/v1/messages" ? { content: [{ type: "text", text: "local" }] } : { choices: [{ message: { content: "local" } }] }));
  });
  for (const protocol of ["openai", "anthropic"] as const) assert.equal((await runMemoryModel(http({ baseUrl, protocol }), "input", 10)).text, "local");
  assert.equal(count, 2);
});

test("HTTP rejects malformed responses, non-text/tool payloads and never leaks remote bodies", async t => {
  const bad = ["bad JSON " + secret, "null", "[]", "{}", JSON.stringify({ error: secret }),
    JSON.stringify({ choices: [] }), JSON.stringify({ choices: [{ message: { content: " " } }] }),
    JSON.stringify({ choices: [{ message: { content: [secret] } }] }),
    JSON.stringify({ choices: [{ message: { content: "text", tool_calls: [{}] } }] }),
  ];
  for (const body of bad) {
    const mock = t.mock.method(globalThis, "fetch", async () => new Response(body));
    await assert.rejects(runMemoryModel(http(), "input", 10), error => sanitized(error) && /invalid response/.test(String(error)));
    assert.equal(mock.mock.callCount(), 1); mock.mock.restore();
  }
  for (const content of [[], [{ type: "text", text: 7 }], [{ type: "tool_use" }], [null]]) {
    const mock = t.mock.method(globalThis, "fetch", async () => Response.json({ content }));
    await assert.rejects(runMemoryModel(http({ protocol: "anthropic" }), "input", 10), sanitized); mock.mock.restore();
  }
  const mock = t.mock.method(globalThis, "fetch", async () => new Response(secret, { status: 503 }));
  await assert.rejects(runMemoryModel(http(), "input", 10), sanitized);
  assert.equal(mock.mock.callCount(), 1); mock.mock.restore();
  t.mock.method(globalThis, "fetch", async () => { throw new Error(`sensitive request ${secret}`); });
  await assert.rejects(runMemoryModel(http(), "input", 10), sanitized);
});

test("HTTP output is bounded by decoded bytes, including content-length and streamed bodies", async t => {
  const overhead = JSON.stringify({ choices: [{ message: { content: "" } }] }).length;
  let mock = t.mock.method(globalThis, "fetch", async () => ok("x".repeat(bound - overhead)));
  assert.equal((await runMemoryModel(http(), "input", 10)).text.length, bound - overhead); mock.mock.restore();
  for (const response of [ok("x".repeat(bound)), ok("汉".repeat(bound / 2)), new Response("{}", { headers: { "content-length": String(bound + 1) } })]) {
    mock = t.mock.method(globalThis, "fetch", async () => response);
    await assert.rejects(runMemoryModel(http(), "input", 10), /exceeds 512 KiB/); mock.mock.restore();
  }
  let cancelled = false;
  mock = t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(bound)); controller.enqueue(new Uint8Array(1)); },
    cancel() { cancelled = true; },
  })));
  await assert.rejects(runMemoryModel(http(), "input", 10), /exceeds 512 KiB/);
  assert(cancelled); mock.mock.restore();
  t.mock.method(globalThis, "fetch", async () => new Response(new Uint8Array([0xff])));
  await assert.rejects(runMemoryModel(http(), "input", 10), /invalid response/);
});

test("HTTP timeouts cover headers and stalled response bodies; redirects never followed", async t => {
  let requests = 0;
  let mode = "headers";
  const baseUrl = await server(t, (_request, response) => {
    requests++;
    if (mode === "body") { response.writeHead(200, { "content-type": "application/json" }); response.write("{"); }
    else if (mode === "redirect") { response.writeHead(302, { location: "/target" }); response.end(); }
  });
  for (mode of ["headers", "body"]) {
    const start = Date.now();
    await assert.rejects(runMemoryModel(http({ baseUrl, timeoutMs: 70 }), "input", 10), /timed out/);
    assert(Date.now() - start < 2_000);
  }
  mode = "redirect";
  const before = requests;
  await assert.rejects(runMemoryModel(http({ baseUrl }), "input", 10), /HTTP request failed/);
  assert.equal(requests, before + 1);
});

test("runner validates direct caller profiles and token limits before sending", async t => {
  const mock = t.mock.method(globalThis, "fetch", async () => ok());
  for (const profile of [
    http({ baseUrl: `https://user:${secret}@example.invalid/v1` }), http({ baseUrl: "http://example.invalid/v1" }),
    http({ baseUrl: "http://localhost/v1", apiKeyEnv: "KEY" }), http({ timeoutMs: 0 }),
    http({ timeoutMs: 300_001 }), http({ protocol: "bad" as never }), { ...http(), apiKey: secret },
  ]) await assert.rejects(runMemoryModel(profile, "input", 10), sanitized);
  for (const limit of [0, -1, 1.5, Infinity]) await assert.rejects(runMemoryModel(http(), "input", limit), /invalid request/);
  await assert.rejects(runMemoryModel(http(), "", 10), /invalid request/);
  assert.equal(mock.mock.callCount(), 0);
});

// This executable replaces only PATH's `pi`. It executes the REAL generated budget extension,
// registers its hooks, and simulates provider serialization without making any model calls.
const mockPi = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path"), { pathToFileURL } = require("node:url");
(async () => {
  const args = process.argv.slice(2), cwd = process.cwd();
  let input = ""; for await (const chunk of process.stdin) input += chunk;
  const captured = { args, cwd, input, pid: process.pid,
    authTarget: fs.existsSync(path.join(cwd, "auth.json")) ? fs.realpathSync(path.join(cwd, "auth.json")) : null,
    modelsLinked: fs.lstatSync(path.join(cwd, "models.json")).isSymbolicLink(),
    settings: JSON.parse(fs.readFileSync(path.join(cwd, "settings.json"))),
    models: JSON.parse(fs.readFileSync(path.join(cwd, "models.json"))),
    mode: fs.statSync(cwd).mode & 0o777 };
  const save = () => fs.writeFileSync(process.env.MEMORY_TEST_PI_CAPTURE, JSON.stringify(captured)); save();
  const mode = process.env.MEMORY_TEST_PI_MODE || "ok";
  if (mode === "sleep") { process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); return; }
  const hooks = {}, pi = { on: (name, handler) => { hooks[name] = handler; }, setActiveTools: tools => { captured.tools = tools; } };
  const extension = args[args.indexOf("-e") + 1];
  if (mode !== "no-hook") {
    (await import(pathToFileURL(extension).href)).default(pi);
    const selected = process.env.MEMORY_TEST_PI_SELECTED || args[args.indexOf("--model") + 1];
    const slash = selected.indexOf("/");
    const api = process.env.MEMORY_TEST_PI_API || "openai-responses";
    const ctx = { model: { provider: selected.slice(0, slash), id: selected.slice(slash + 1), api } };
    hooks.session_start({}, ctx); hooks.before_agent_start({}, ctx);
    const payload = { model: ctx.model.id, tools: [{}], tool_choice: "auto", temperature: 1, n: 7 };
    if (api === "anthropic-messages" || mode === "legacy-completions") payload.max_tokens = 999999;
    else if (api === "openai-completions") payload.max_completion_tokens = 999999;
    else payload.max_output_tokens = 999999;
    captured.payload = hooks.before_provider_request({ payload: mode === "bad-payload" ? null : payload }, ctx); save();
    if (mode === "twice") hooks.before_provider_request({ payload }, ctx);
    if (mode === "tool") hooks.tool_call({}, ctx);
    if (mode === "usage") hooks.message_end({ message:{ role:"assistant",usage:{ input:7,output:3,cacheRead:2 } } },ctx);
  }
  if (mode === "error") { process.stderr.write("DO-NOT-EXPOSE-test-secret"); process.exitCode = 2; return; }
  if (mode === "stdout-limit") { process.stdout.write("x".repeat(512 * 1024 + 1)); return; }
  if (mode === "stderr-limit") { process.stderr.write("x".repeat(512 * 1024 + 1)); return; }
  if (mode === "empty") { process.stdout.write("  "); return; }
  if (mode === "utf8") { process.stdout.write(Buffer.from([0xff])); return; }
  process.stdout.write("mock summary\\n");
})().catch(() => { process.exitCode = 2; });
`;
function cliFixture(t: TestContext) {
  const f = fixture(t), bin = join(f.root, "bin"), capture = join(f.root, "capture.json");
  mkdirSync(bin); writeFileSync(join(bin, "pi"), mockPi); chmodSync(join(bin, "pi"), 0o700);
  env(t, "PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
  env(t, "MEMORY_TEST_PI_CAPTURE", capture); env(t, "MEMORY_TEST_PI_MODE");
  env(t, "MEMORY_TEST_PI_API"); env(t, "MEMORY_TEST_PI_SELECTED");
  env(t, "PI_CODING_AGENT_DIR", join(f.root, "user-agent"));
  return { ...f, bin, capture, seen() { return JSON.parse(readFileSync(capture, "utf8")); } };
}
function cli(overrides: Partial<MemoryProfile> = {}): MemoryProfile {
  return { runner: "pi-cli", model: "openai/test-model", timeoutMs: 3_000, ...overrides };
}

test("pi-cli uses the real pi argv contract, one trusted budget extension, isolated settings and stdin", async t => {
  const f = cliFixture(t);
  const result = await runMemoryModel(cli(), `!echo ${secret}\n@/sensitive/file`, 33);
  assert.deepEqual(result, { text: "mock summary", modelId: "openai/test-model" });
  const seen = f.seen();
  assert.deepEqual(seen.args.slice(0, 3), ["--print", "--model", "openai/test-model"]);
  for (const flag of ["--no-tools", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-session", "--no-approve", "--offline"]) assert(seen.args.includes(flag), flag);
  assert.equal(seen.args.filter((arg: string) => arg === "-e").length, 1);
  assert.equal(seen.args[seen.args.indexOf("--agent-dir") + 1], seen.cwd);
  assert.equal(seen.args[seen.args.indexOf("--session-dir") + 1], seen.cwd);
  assert.equal(seen.mode, 0o700);
  assert.notEqual(seen.cwd, process.cwd()); assert(seen.cwd.startsWith(f.state));
  assert(!seen.args.some((arg: string) => arg.includes(secret)));
  assert.equal(seen.input, `Memory compression request:\n\n!echo ${secret}\n@/sensitive/file`);
  assert.deepEqual(seen.tools, []);
  assert.equal(seen.settings.retry.enabled, false); assert.equal(seen.settings.retry.provider.maxRetries, 0);
  assert.equal(seen.settings.compaction.enabled, false); assert.equal(seen.settings.cacheWarming, "off");
  assert.equal(seen.settings.transport, "sse"); assert.equal(seen.models.providers.openai.modelOverrides["test-model"].maxTokens, 33);
  assert.equal(seen.payload.max_output_tokens, 33);
  assert.deepEqual(seen.payload.input, [{ role: "user", content: [{ type: "input_text", text: `!echo ${secret}\n@/sensitive/file` }] }]);
  assert.equal(seen.payload.messages, undefined); assert.equal(seen.payload.system, undefined);
  assert.equal(seen.payload.tools, undefined); assert.equal(seen.payload.temperature, undefined);
  assert(!existsSync(seen.cwd)); assert.deepEqual(readdirSync(f.state), []);
});

test("pi budget hook caps verified provider payloads including legacy compatible endpoints", async t => {
  const f = cliFixture(t);
  for (const [api, field, mode] of [
    ["openai-completions", "max_completion_tokens", "ok"], ["openai-completions", "max_tokens", "legacy-completions"],
    ["openai-responses", "max_output_tokens", "ok"], ["azure-openai-responses", "max_output_tokens", "ok"],
    ["openai-codex-responses", "max_output_tokens", "ok"], ["anthropic-messages", "max_tokens", "ok"],
  ]) {
    env(t, "MEMORY_TEST_PI_API", api); env(t, "MEMORY_TEST_PI_MODE", mode);
    await runMemoryModel(cli(), "input", 25);
    const seen = f.seen(); assert.equal(seen.payload[field], 25);
    if (api === "openai-completions") assert.equal(seen.payload.n, 1);
  }
});

test("pi budget guard rejects another request/tool, unsupported API, fuzzy selection or absent hook", async t => {
  const f = cliFixture(t);
  for (const mode of ["twice", "tool", "bad-payload", "no-hook"]) {
    env(t, "MEMORY_TEST_PI_MODE", mode);
    await assert.rejects(runMemoryModel(cli(), "input", 10), sanitized);
    assert.deepEqual(readdirSync(f.state), []);
  }
  env(t, "MEMORY_TEST_PI_MODE", "ok");
  env(t, "MEMORY_TEST_PI_API", "unverified-provider-api");
  await assert.rejects(runMemoryModel(cli(), "input", 10), /budget guard/);
  env(t, "MEMORY_TEST_PI_API", "openai-responses");
  env(t, "MEMORY_TEST_PI_SELECTED", "openai/different-model");
  await assert.rejects(runMemoryModel(cli(), "input", 10), /budget guard/);
});

test("pi-cli times out and kills its process, bounds both output streams and sanitizes all failures", async t => {
  const f = cliFixture(t);
  for (const mode of ["stdout-limit", "stderr-limit", "empty", "utf8", "error"]) {
    env(t, "MEMORY_TEST_PI_MODE", mode);
    await assert.rejects(runMemoryModel(cli(), secret, 10), error => sanitized(error) && (!mode.endsWith("limit") || /512 KiB/.test(String(error))));
    assert(!existsSync(f.seen().cwd));
  }
  env(t, "MEMORY_TEST_PI_MODE", "sleep");
  const start = Date.now();
  await assert.rejects(runMemoryModel(cli({ timeoutMs: 350 }), "input", 10), /timed out/);
  assert(Date.now() - start < 2_000);
  assert.throws(() => process.kill(f.seen().pid, 0), { code: "ESRCH" });
  assert(!existsSync(f.seen().cwd));
});

test("missing pi binary and invalid CLI profiles fail locally without output leakage", async t => {
  const f = cliFixture(t);
  env(t, "PATH", join(f.root, "empty-bin"));
  await assert.rejects(runMemoryModel(cli(), secret, 10), error => sanitized(error) && /could not start/.test(String(error)));
  for (const model of ["fuzzy", "provider/*", "provider/?model"]) await assert.rejects(runMemoryModel(cli({ model }), "input", 10), /invalid pi-cli model/);
  assert.deepEqual(readdirSync(f.state), []);
});


test("pi-cli reuses native user auth and models by same-machine links without copying secret bytes", async t => {
  const f = cliFixture(t), user = process.env.PI_CODING_AGENT_DIR!;
  mkdirSync(user);
  const auth = JSON.stringify({ openai: { type: "api_key", key: secret } });
  writeFileSync(join(user, "auth.json"), auth, { mode: 0o600 });
  writeFileSync(join(user, "models.json"), JSON.stringify({ providers: { openai: { baseUrl: "https://user-config.invalid/v1" } } }));
  await runMemoryModel(cli(), "input", 10);
  const seen = f.seen();
  assert.equal(seen.authTarget, join(user, "auth.json")); assert.equal(seen.modelsLinked, true);
  assert.equal(readFileSync(join(user, "auth.json"), "utf8"), auth);
  assert(!JSON.stringify(seen).includes(secret)); assert(!existsSync(seen.cwd));
});


test("provider usage is optional, partial counts remain partial and malformed counts are not invented", async t => {
  for (const [usage, expected] of [
    [undefined, undefined], [{ prompt_tokens:7,completion_tokens:3 },{ inputTokens:7,outputTokens:3,source:"provider" }],
    [{ completion_tokens:0 },{ inputTokens:null,outputTokens:0,source:"provider" }],
    [{ prompt_tokens:-1,completion_tokens:"3" },undefined],
  ] as const) {
    const mock = t.mock.method(globalThis,"fetch",async () => Response.json({ choices:[{ message:{ content:"result" } }],usage }));
    assert.deepEqual((await runMemoryModel(http(),"input",10)).usage,expected); mock.mock.restore();
  }
  t.mock.method(globalThis,"fetch",async () => Response.json({ content:[{ type:"text",text:"result" }],usage:{ input_tokens:7,output_tokens:3,cache_read_input_tokens:2,cache_creation_input_tokens:4 } }));
  assert.deepEqual((await runMemoryModel(http({ protocol:"anthropic" }),"input",10)).usage,{ inputTokens:13,outputTokens:3,source:"provider" });
});

test("CLI only reports explicit usage captured by its trusted extension", async t => {
  cliFixture(t); env(t,"MEMORY_TEST_PI_MODE","usage");
  assert.deepEqual((await runMemoryModel(cli(),"input",10)).usage,{ inputTokens:9,outputTokens:3,source:"cli" });
});

test("expired absolute deadline prevents dispatch", async t => {
  const mock = t.mock.method(globalThis,"fetch",async () => ok());
  await assert.rejects(runMemoryModel(http(),"input",10,{ deadlineMs:Date.now()-1 }),/deadline expired/);
  assert.equal(mock.mock.callCount(),0);
});
