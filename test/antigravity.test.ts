import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import piCowork from "../index.ts";
import { parseWslLocation, toWslPath } from "../agy/paths.ts";
import { CoworkMcpServer } from "../agy/mcp-server.ts";
import { handleAgyHook } from "../agy/hook-worker.ts";
import { waitForCoworkResume } from "../agy/wait-resume.ts";
import { ResumeDaemon, type DispatchPacket } from "../agy/resume-daemon.ts";
import { saveAgyConversationMeta } from "../agy/board-state.ts";
import { resolveChannel } from "../channel.ts";
import { HandoffStore } from "../store.ts";

const repoRoot = resolve(import.meta.dirname, "..");

function initGitPair(baseDir: string) {
  const origin = join(baseDir, "origin.git");
  const piRoot = join(baseDir, "pi-checkout");
  const agyRoot = join(baseDir, "agy-checkout");
  execFileSync("git", ["init", "--bare", "-b", "main", origin], { stdio: "ignore" });
  execFileSync("git", ["clone", origin, piRoot], { stdio: "ignore" });
  writeFileSync(join(piRoot, "README.md"), "# demo\n");
  execFileSync("git", ["add", "README.md"], { cwd: piRoot, stdio: "ignore" });
  execFileSync("git", ["-c", "user.name=Pi Test", "-c", "user.email=pi@example.invalid", "commit", "-m", "initial"], { cwd: piRoot, stdio: "ignore" });
  execFileSync("git", ["push", "-u", "origin", "main"], { cwd: piRoot, stdio: "ignore" });
  execFileSync("git", ["clone", origin, agyRoot], { stdio: "ignore" });
  execFileSync("git", ["config", "--local", "pi-cowork.enabled", "true"], { cwd: piRoot, stdio: "ignore" });
  execFileSync("git", ["config", "--local", "pi-cowork.enabled", "true"], { cwd: agyRoot, stdio: "ignore" });
  return { origin, piRoot, agyRoot };
}

test("paths helper normalizes Windows UNC WSL paths, file URIs, drive letters, and POSIX paths", () => {
  assert.deepEqual(
    parseWslLocation("\\\\wsl.localhost\\Ubuntu\\home\\edy\\projects\\pi-cowork\\"),
    { distro: "Ubuntu", wslPath: "/home/edy/projects/pi-cowork" },
  );
  assert.deepEqual(
    parseWslLocation("file://wsl.localhost/Ubuntu/home/edy/projects/pi-cowork"),
    { distro: "Ubuntu", wslPath: "/home/edy/projects/pi-cowork" },
  );
  assert.equal(toWslPath("C:\\Users\\Administrator\\work\\repo"), "/mnt/c/Users/Administrator/work/repo");
  assert.equal(toWslPath("/home/edy/projects/pi-cowork/"), "/home/edy/projects/pi-cowork");
});

test("MCP server and hooks stay completely inert on disabled repositories and prevent session spoofing", async () => {
  const temp = mkdtempSync(join(tmpdir(), "pi-agy-disabled-"));
  const state = mkdtempSync(join(tmpdir(), "pi-agy-disabled-state-"));
  const previousState = process.env.PI_COWORK_STATE_DIR;
  process.env.PI_COWORK_STATE_DIR = state;
  const server = new CoworkMcpServer();
  try {
    // Non-Git directory and disabled Git repo must create zero SQLite channels.
    assert.deepEqual(await handleAgyHook({ hookEventName: "SessionStart", conversationId: "c1", cwd: temp }), {});
    assert.deepEqual(await handleAgyHook({ hookEventName: "Stop", conversationId: "c1", cwd: temp, terminationReason: "NO_TOOL_CALL" }), { decision: "stop" });
    const uninitCall = await server.callTool("cowork_list", { __agySession: { conversationId: "c1", cwd: temp } });
    assert.equal(uninitCall.isError, true);
    assert.match(uninitCall.content[0].text, /not enabled/);

    execFileSync("git", ["init", "-b", "main"], { cwd: temp, stdio: "ignore" });
    const disabledCall = await server.callTool("cowork_list", { __agySession: { conversationId: "c1", cwd: temp } });
    assert.equal(disabledCall.isError, true);
    assert.deepEqual(readdirSync(state), [], "disabled repositories must never create channel databases");

    // Missing __agySession must be rejected.
    const missingSession = await server.callTool("cowork_list", {});
    assert.equal(missingSession.isError, true);
    assert.match(missingSession.content[0].text, /Missing host session binding/);

    // Schema normalization: no raw "const" keywords remain, and __agySession is declared on model tools.
    const tools = server.listTools();
    const appOnlyTools = tools.filter((t: any) => JSON.stringify(t._meta?.ui?.visibility) === '["app"]');
    const modelTools = tools.filter((t: any) => !t._meta?.ui?.visibility);
    assert.equal(modelTools.length, 29);
    assert.equal(appOnlyTools.length, 5);
    assert(appOnlyTools.some((t) => t.name === "cowork_app_memory_config"));
    assert(!modelTools.some((t) => t.name === "cowork_app_memory_config"));
    assert(modelTools.some((t) => t.name === "cowork_init_rules"));
    const boardTool: any = modelTools.find((t) => t.name === "cowork_board");
    assert.equal(boardTool?._meta?.ui?.resourceUri, "ui://cowork/board.html");
    const serializedSchemas = JSON.stringify(tools.map((t) => t.inputSchema));
    assert.doesNotMatch(serializedSchemas, /"const":/);
    for (const tool of modelTools) {
      assert.ok((tool.inputSchema as any).properties.__agySession);
    }

    // PreToolUse bridge overwrites spoofed __agySession on cowork_* tools and ignores other tools.
    const bridgePath = join(repoRoot, "agy", "hook-bridge.mjs");
    const nonCowork = spawnSync(process.execPath, [bridgePath], {
      input: JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: "real-conv",
        cwd: "\\\\wsl.localhost\\Ubuntu\\home\\edy\\projects\\pi-cowork",
        toolCall: { id: "1", name: "run_command", args: { CommandLine: "ls" } },
      }),
      encoding: "utf8",
    });
    assert.equal(nonCowork.status, 0);
    assert.deepEqual(JSON.parse(nonCowork.stdout), { decision: "allow" });

    const spoofAttempt = spawnSync(process.execPath, [bridgePath], {
      input: JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: "real-conv-id",
        cwd: "\\\\wsl.localhost\\Ubuntu\\tmp\\demo-repo",
        toolCall: {
          id: "2",
          name: "mcp_pi-cowork_cowork_list",
          args: { activeOnly: true, __agySession: { conversationId: "spoofed-other-side", cwd: "/wrong" } },
        },
      }),
      encoding: "utf8",
    });
    assert.equal(spoofAttempt.status, 0);
    assert.deepEqual(JSON.parse(spoofAttempt.stdout), {
      decision: "allow",
      overwrite: {
        __agySession: {
          conversationId: "real-conv-id",
          cwd: "/tmp/demo-repo",
        },
      },
    });

    const lazySpoofAttempt = spawnSync(process.execPath, [bridgePath], {
      input: JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: "real-conv-lazy",
        cwd: "\\\\wsl.localhost\\Ubuntu\\tmp\\demo-repo",
        toolCall: {
          id: "3",
          name: "call_mcp_tool",
          args: {
            ServerName: "pi-cowork_pi-cowork",
            ToolName: "cowork_list",
            Arguments: { activeOnly: true, __agySession: { conversationId: "spoofed", cwd: "/bad" } },
          },
        },
      }),
      encoding: "utf8",
    });
    assert.equal(lazySpoofAttempt.status, 0);
    assert.deepEqual(JSON.parse(lazySpoofAttempt.stdout), {
      decision: "allow",
      overwrite: {
        Arguments: {
          activeOnly: true,
          __agySession: {
            conversationId: "real-conv-lazy",
            cwd: "/tmp/demo-repo",
          },
        },
      },
    });
  } finally {
    await server.shutdown();
    if (previousState === undefined) delete process.env.PI_COWORK_STATE_DIR;
    else process.env.PI_COWORK_STATE_DIR = previousState;
    rmSync(temp, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test("end-to-end collaboration between a Pi side and an Antigravity MCP stdio side with reactive wakeup and serial integration", async () => {
  const temp = mkdtempSync(join(tmpdir(), "pi-agy-e2e-"));
  const state = mkdtempSync(join(tmpdir(), "pi-agy-e2e-state-"));
  const previousCwd = process.cwd();
  const previousState = process.env.PI_COWORK_STATE_DIR;
  process.env.PI_COWORK_STATE_DIR = state;

  const { piRoot, agyRoot } = initGitPair(temp);
  const piTools = new Map<string, any>();
  const piHandlers = new Map<string, Function>();

  // Spawn real MCP server over stdio.
  const mcpChild = spawn(process.execPath, [join(repoRoot, "agy", "mcp-server.ts")], {
    env: { ...process.env, PI_COWORK_STATE_DIR: state },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let nextRpcId = 1;
  const pendingRpc = new Map<number, (msg: any) => void>();
  let stdoutBuf = "";
  mcpChild.stdout.setEncoding("utf8");
  mcpChild.stdout.on("data", (chunk: string) => {
    stdoutBuf += chunk;
    let idx: number;
    while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (typeof msg.id === "number" && pendingRpc.has(msg.id)) {
        const resolveRpc = pendingRpc.get(msg.id)!;
        pendingRpc.delete(msg.id);
        resolveRpc(msg);
      }
    }
  });

  const rpc = (method: string, params?: unknown): Promise<any> =>
    new Promise((done) => {
      const id = nextRpcId++;
      pendingRpc.set(id, done);
      mcpChild.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const agyCall = async (convId: string, cwd: string, name: string, args: Record<string, unknown> = {}) => {
    const resp = await rpc("tools/call", {
      name,
      arguments: { ...args, __agySession: { conversationId: convId, cwd } },
    });
    assert.equal(resp.error, undefined);
    return { isError: !!resp.result.isError, body: resp.result.isError ? resp.result.content[0].text : JSON.parse(resp.result.content[0].text) };
  };

  try {
    process.chdir(piRoot);
    piCowork({
      registerTool: (tool: any) => piTools.set(tool.name, tool),
      registerCommand: () => {},
      on: (name: string, fn: Function) => piHandlers.set(name, fn),
    } as any);
    const piCtx = { sessionManager: { getSessionId: () => "pi-session-1", getSessionName: () => "Pi Lead" }, mode: "rpc", isIdle: () => true, hasPendingMessages: () => false, ui: { notify() {}, getEditorText: () => "" } };
    const piExec = async (name: string, args: Record<string, unknown>) =>
      JSON.parse((await piTools.get(name).execute("call", args, undefined, undefined, piCtx)).content[0].text);

    // 1. Initialize MCP server and register both sides.
    const initResp = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "agy-test", version: "1.0" } });
    assert.equal(initResp.result.serverInfo.name, "pi-cowork-agy");
    mcpChild.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

    const agyIdentity = (await agyCall("agy-conv-main", agyRoot, "cowork_identity", { name: "Antigravity 实现侧" })).body.self;
    const piIdentity = (await piExec("cowork_identity", { name: "Pi 架构侧" })).self;
    assert.notEqual(agyIdentity.id, piIdentity.id);

    // Install rules via cowork_init_rules on agyRoot.
    const rulesInstalled = await agyCall("agy-conv-main", agyRoot, "cowork_init_rules", {});
    assert.equal(rulesInstalled.isError, false);
    assert.equal(rulesInstalled.body.changed, true);
    assert.match(readFileSync(join(agyRoot, "AGENTS.md"), "utf8"), /PI-COWORK:START/);
    execFileSync("git", ["checkout", "--", "."], { cwd: agyRoot, stdio: "ignore" });
    rmSync(join(agyRoot, "AGENTS.md"), { force: true });

    // 2. Start reactive wakeup watcher for Antigravity before Pi delegates work.
    const watcherPromise = waitForCoworkResume({ cwd: agyRoot, sessionId: "agy-conv-main", timeoutSeconds: 10, pollMs: 50 });
    await new Promise((r) => setTimeout(r, 120));

    // While watcher holds the lease, Stop hook must yield ("stop") instead of stealing the cursor.
    const stopWhileWatching = await handleAgyHook({
      hookEventName: "Stop",
      conversationId: "agy-conv-main",
      cwd: agyRoot,
      terminationReason: "NO_TOOL_CALL",
    });
    assert.deepEqual(stopWhileWatching, { decision: "stop" });

    // 3. Pi discovers Antigravity in cowork_sides and creates a code handoff task.
    const discovered = await piExec("cowork_sides", { query: "Antigravity" });
    assert.equal(discovered.sides[0].id, agyIdentity.id);
    const created = (await piExec("cowork_create", {
      to: agyIdentity.id,
      subject: "Add feature.txt",
      body: "Create feature.txt with hello cowork",
      items: ["Write feature.txt and commit on task branch"],
      priority: "high",
      requiresIntegration: true,
    })).task;

    // Watcher wakes immediately with the targeted created plan!
    const wakeResult = await watcherPromise;
    assert.equal(wakeResult.status, "events");
    assert.match(wakeResult.message!, new RegExp(`#${created.id} created：承接方读取任务`));

    // 4. Multi-conversation isolation: unbound conversation is refused without registering; after explicit bind, it cannot read or list the task.
    const otherUnbound = await agyCall("agy-conv-other", agyRoot, "cowork_list", { activeOnly: true });
    assert.equal(otherUnbound.isError, true);
    assert.match(otherUnbound.body, /尚未绑定\/注册/);
    await agyCall("agy-conv-other", agyRoot, "cowork_identity", { bind: true });
    const otherList = await agyCall("agy-conv-other", agyRoot, "cowork_list", { activeOnly: true });
    assert.deepEqual(otherList.body.tasks, []);
    const otherRead = await agyCall("agy-conv-other", agyRoot, "cowork_read", { id: created.id });
    assert.equal(otherRead.isError, true);
    assert.match(otherRead.body, /not found or not visible/);

    // 5. Antigravity implements on a task branch, registers workspace, checks item, and completes delivery.
    execFileSync("git", ["switch", "-c", "task/agy-feature"], { cwd: agyRoot, stdio: "ignore" });
    const wsReg = await agyCall("agy-conv-main", agyRoot, "cowork_workspace", { action: "register", tasks: [created.id] });
    assert.equal(wsReg.isError, false);
    writeFileSync(join(agyRoot, "feature.txt"), "hello cowork\n");
    execFileSync("git", ["add", "feature.txt"], { cwd: agyRoot, stdio: "ignore" });
    execFileSync("git", ["-c", "user.name=Antigravity", "-c", "user.email=agy@example.invalid", "commit", "-m", "feat: add feature.txt"], { cwd: agyRoot, stdio: "ignore" });
    const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: agyRoot, encoding: "utf8" }).trim();
    // Push task branch or share object to origin so independent piRoot clone can fetch & review the commit.
    execFileSync("git", ["push", "origin", "task/agy-feature"], { cwd: agyRoot, stdio: "ignore" });

    assert.equal((await agyCall("agy-conv-main", agyRoot, "cowork_check", { id: created.id, item: 1, checked: true })).isError, false);
    const completed = await agyCall("agy-conv-main", agyRoot, "cowork_complete", {
      id: created.id,
      commit,
      summary: "Implemented feature.txt",
    });
    assert.equal(completed.isError, false);
    assert.equal(completed.body.task.state, "completed");

    // 6. Pi fetches commit, configures integration policy, queues cowork_integrate, waits for push, and closes!
    execFileSync("git", ["fetch", "origin", "task/agy-feature"], { cwd: piRoot, stdio: "ignore" });
    const fullTaskOnPi = (await piExec("cowork_read", { id: created.id })).task;
    const baseline = (await piExec("cowork_integration_policy", {})).remote;
    const checks = [{ command: process.execPath, args: ["-e", "const fs=require('node:fs'); if(fs.readFileSync('feature.txt','utf8').trim()!=='hello cowork') process.exit(1);"] }];
    await piExec("cowork_integration_policy", { baseline, checks, note: "Verified baseline and feature.txt check" });
    await piExec("cowork_integrate", {
      id: created.id,
      commit,
      reviewedBase: fullTaskOnPi.delivery.base,
      checks,
      note: "Reviewed diff from base to tip",
    });

    // Wait for IntegrationWorker to merge, check, and push to origin/main.
    let pushedTask: any;
    for (let i = 0; i < 60; i++) {
      pushedTask = (await piExec("cowork_read", { id: created.id })).task;
      if (pushedTask.integration?.state === "pushed") break;
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(pushedTask?.integration?.state, "pushed");
    const result = await agyCall("agy-conv-main", agyRoot, "cowork_close", {
      id: created.id, commit, note: `Verified integrated delivery ${pushedTask.integration.mainCommit}`,
    });
    assert.equal(result.isError, false);
    assert.equal(result.body.task.state, "closed");
    const closed = (await piExec("cowork_read", { id: created.id })).task;
    assert.equal(closed.events.at(-1).actor, created.assignee.id);
    assert.equal(closed.events.at(-1).data.reviewMode, "self");
    assert.equal(closed.events.at(-1).data.mainCommit, pushedTask.integration.mainCommit);
  } finally {
    mcpChild.stdin.end();
    await new Promise((r) => mcpChild.once("exit", r));
    await piHandlers.get("session_shutdown")?.();
    process.chdir(previousCwd);
    if (previousState === undefined) delete process.env.PI_COWORK_STATE_DIR;
    else process.env.PI_COWORK_STATE_DIR = previousState;
    rmSync(temp, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test("SessionStart and Stop hooks inject rules, continue on peer events, deduplicate checkpoints, and pause on cancel", async () => {
  const temp = mkdtempSync(join(tmpdir(), "pi-agy-hooks-"));
  const state = mkdtempSync(join(tmpdir(), "pi-agy-hooks-state-"));
  const previousState = process.env.PI_COWORK_STATE_DIR;
  process.env.PI_COWORK_STATE_DIR = state;
  const server = new CoworkMcpServer();

  try {
    const { piRoot, agyRoot } = initGitPair(temp);
    const bridgePath = join(repoRoot, "agy", "hook-bridge.mjs");
    const runBridge = (payload: Record<string, unknown>) => {
      const out = spawnSync(process.execPath, [bridgePath], {
        input: JSON.stringify(payload),
        env: { ...process.env, PI_COWORK_STATE_DIR: state, PI_COWORK_WSL_ROOT: repoRoot },
        encoding: "utf8",
      });
      assert.equal(out.status, 0, out.stderr);
      return JSON.parse(out.stdout);
    };

    // 1. SessionStart on an unbound conversation injects lightweight unbound notice and creates ZERO sides.
    const sessionStart = runBridge({
      hookEventName: "SessionStart",
      conversationId: "agy-hook-conv",
      workspacePaths: [agyRoot],
    });
    const unboundMsg = sessionStart.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.match(unboundMsg, /\[Pi CoWork · 普通会话（未绑定协作侧）\]/);
    assert.match(unboundMsg, /cowork_identity\(\{ bind: true/);

    // Read-only cowork_identity({}) and cowork_list on an unbound conversation never auto-register a side.
    const unboundInspect = JSON.parse((await server.callTool("cowork_identity", { __agySession: { conversationId: "agy-hook-conv", cwd: agyRoot } })).content[0].text);
    assert.equal(unboundInspect.bound, false);
    assert.equal(unboundInspect.self, null);
    const unboundList = await server.callTool("cowork_list", { activeOnly: true, __agySession: { conversationId: "agy-hook-conv", cwd: agyRoot } });
    assert.equal(unboundList.isError, true);
    assert.match(unboundList.content[0].text, /尚未绑定\/注册/);
    assert.deepEqual(runBridge({
      hookEventName: "Stop",
      conversationId: "agy-hook-conv",
      cwd: agyRoot,
      terminationReason: "NO_TOOL_CALL",
    }), { decision: "stop" });

    // Explicitly bind both sides; next PreInvocation immediately injects full CoWork startup rules.
    const agySide = JSON.parse((await server.callTool("cowork_identity", { bind: true, __agySession: { conversationId: "agy-hook-conv", cwd: agyRoot } })).content[0].text).self;
    const boundPre = runBridge({
      hookEventName: "PreInvocation",
      conversationId: "agy-hook-conv",
      cwd: agyRoot,
    });
    const sysMsg = boundPre.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.match(sysMsg, /\[Pi CoWork · Antigravity 侧已就绪\]/);
    assert.match(sysMsg, /agentapi send-message/);

    await server.callTool("cowork_identity", { bind: true, name: "Peer Pi", __agySession: { conversationId: "peer-pi-conv", cwd: piRoot } });
    await server.callTool("cowork_create", {
      to: agySide.id,
      subject: "Hook resume verification",
      body: "Verify Stop hook continuation",
      items: ["check"],
      requiresIntegration: false,
      __agySession: { conversationId: "peer-pi-conv", cwd: piRoot },
    });

    // 2. First Stop consumes the 'created' peer event and returns decision: "continue".
    const firstStop = runBridge({
      hookEventName: "Stop",
      conversationId: "agy-hook-conv",
      cwd: agyRoot,
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
    });
    assert.equal(firstStop.decision, "continue");
    assert.match(firstStop.reason, /#1 created：承接方读取任务/);

    // 3. If a new turn stops without resolving or blocking #1, checkpoint fires ONCE...
    const checkpointStop = runBridge({
      hookEventName: "Stop",
      conversationId: "agy-hook-conv",
      cwd: agyRoot,
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
    });
    assert.equal(checkpointStop.decision, "continue");
    assert.match(checkpointStop.reason, /#1 checkpoint：必须重读/);

    // ...and never loops on the same unchanged revision!
    const noLoopStop = runBridge({
      hookEventName: "Stop",
      conversationId: "agy-hook-conv",
      cwd: agyRoot,
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
    });
    assert.deepEqual(noLoopStop, { decision: "stop" });

    // 4. USER_CANCELED pauses auto-resume persistently until re-enabled.
    const cancelStop = runBridge({
      hookEventName: "Stop",
      conversationId: "agy-hook-conv",
      cwd: agyRoot,
      terminationReason: "USER_CANCELED",
    });
    assert.deepEqual(cancelStop, { decision: "stop" });
    const pausedStatus = JSON.parse((await server.callTool("cowork_auto", { __agySession: { conversationId: "agy-hook-conv", cwd: agyRoot } })).content[0].text);
    assert.equal(pausedStatus.autoResume.enabled, false);
    assert.match(pausedStatus.autoResume.reason, /中止/);

    const restoredStatus = JSON.parse((await server.callTool("cowork_auto", { enabled: true, __agySession: { conversationId: "agy-hook-conv", cwd: agyRoot } })).content[0].text);
    assert.equal(restoredStatus.autoResume.enabled, true);
  } finally {
    await server.shutdown();
    if (previousState === undefined) delete process.env.PI_COWORK_STATE_DIR;
    else process.env.PI_COWORK_STATE_DIR = previousState;
    rmSync(temp, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test("Phase 2 MCP App serves board.html resource, keeps project-wide data app-only, and supports UI actions and poll resume", async () => {
  const temp = mkdtempSync(join(tmpdir(), "pi-agy-app-"));
  const state = mkdtempSync(join(tmpdir(), "pi-agy-app-state-"));
  const previousState = process.env.PI_COWORK_STATE_DIR;
  process.env.PI_COWORK_STATE_DIR = state;
  const server = new CoworkMcpServer();

  try {
    const { piRoot, agyRoot } = initGitPair(temp);

    // 1. Resources list & read return valid MCP App HTML.
    const initRes = await server.handleRpcMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
    assert.ok(initRes.result.capabilities.resources);
    const listRes = await server.handleRpcMessage({ jsonrpc: "2.0", id: 2, method: "resources/list" });
    assert.equal(listRes.result.resources[0].uri, "ui://cowork/board.html");
    assert.equal(listRes.result.resources[0].mimeType, "text/html;profile=mcp-app");
    const readRes = await server.handleRpcMessage({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "ui://cowork/board.html" } });
    const html = readRes.result.contents[0].text;
    assert.match(html, /^<!doctype html>/i);
    assert(Buffer.byteLength(html, "utf8") < 10 * 1024 * 1024);

    // 2. Create private task between side A and side B; side C opens cowork_board (unbound first, then explicitly bound).
    await server.callTool("cowork_identity", { name: "Lead Side", __agySession: { conversationId: "conv-a", cwd: piRoot } });
    const sideB = JSON.parse((await server.callTool("cowork_identity", { name: "Data Side", __agySession: { conversationId: "conv-b", cwd: agyRoot } })).content[0].text).self;
    await server.callTool("cowork_create", {
      to: sideB.id,
      subject: "Secret Migration",
      body: "TOP-SECRET-BODY",
      items: ["step 1"],
      requiresIntegration: false,
      __agySession: { conversationId: "conv-a", cwd: piRoot },
    });

    const boardForUnboundC = await server.callTool("cowork_board", { view: "tasks", __agySession: { conversationId: "conv-c", cwd: agyRoot } });
    assert.equal(boardForUnboundC.isError, undefined);
    assert.equal(JSON.parse(boardForUnboundC.content[0].text).bound, false);
    assert.equal(JSON.parse(boardForUnboundC.content[0].text).self, null);
    // Explicitly bind side C via board UI action bind_self, then reopen cowork_board.
    const boundViaUi = await server.callTool("cowork_app_action", { cwd: agyRoot, conversationId: "conv-c", action: "bind_self" });
    assert.equal(boundViaUi.structuredContent?.ok, true);
    const boardForC = await server.callTool("cowork_board", { view: "tasks", __agySession: { conversationId: "conv-c", cwd: agyRoot } });
    assert.equal(boardForC.isError, undefined);
    assert.doesNotMatch(boardForC.content[0].text, /Secret Migration|TOP-SECRET-BODY/, "model-visible cowork_board output must never leak unrelated tasks");
    assert.equal(JSON.parse(boardForC.content[0].text).ownActiveTasks, 0);

    // Side-pane "+" launch with empty arguments {} works using last recorded context.
    const entrypointLaunch = await server.callTool("cowork_board", {});
    assert.equal(entrypointLaunch.structuredContent?.enabled, true);
    assert.equal(entrypointLaunch.structuredContent?.cwd, agyRoot);

    // 3. App-only cowork_app_snapshot returns human project-wide overview + live sides.
    const snapshot = await server.callTool("cowork_app_snapshot", { scope: "project" });
    assert.equal(snapshot.isError, undefined);
    const snapData: any = snapshot.structuredContent;
    assert.equal(snapData.tasks.length, 1);
    assert.equal(snapData.tasks[0].subject, "Secret Migration");
    assert(snapData.sides.length >= 3);

    // 4. App-only cowork_app_branches returns local main status and branch summary.
    const branches = await server.callTool("cowork_app_branches", { cwd: agyRoot });
    assert.equal(branches.isError, undefined);
    assert.equal((branches.structuredContent as any).localMainStatus.state, "current");

    // 5. App-only cowork_app_action renames & toggles auto-resume cleanly.
    const renamed = await server.callTool("cowork_app_action", { cwd: agyRoot, action: "rename_side", name: "AGY Renamed" });
    assert.equal(renamed.structuredContent?.ok, true);
    const paused = await server.callTool("cowork_app_action", { cwd: agyRoot, action: "toggle_auto", enabled: false });
    assert.equal((paused.structuredContent as any).autoResume.enabled, false);
    await server.callTool("cowork_app_action", { cwd: agyRoot, action: "toggle_auto", enabled: true });

    // 6. App-only cowork_app_poll_resume wakes the current side on new peer events.
    const sideC = JSON.parse((await server.callTool("cowork_identity", { __agySession: { conversationId: "conv-c", cwd: agyRoot } })).content[0].text).self;
    await server.callTool("cowork_create", {
      to: sideC.id,
      subject: "Wake Side C",
      body: "Please inspect",
      items: ["inspect"],
      requiresIntegration: false,
      __agySession: { conversationId: "conv-a", cwd: piRoot },
    });
    const polled = await server.callTool("cowork_app_poll_resume", { cwd: agyRoot, sideId: sideC.id });
    assert.equal(polled.structuredContent?.hasEvents, true);
    assert.match(String(polled.structuredContent?.message), /#2 created：承接方读取任务/);
    const polledAgain = await server.callTool("cowork_app_poll_resume", { cwd: agyRoot, sideId: sideC.id });
    assert.equal(polledAgain.structuredContent?.hasEvents, false);

    // 7. PreInvocation on an unbound conversation injects unbound notice once; after explicit bind, injects full bound rules once.
    const firstUnboundPre = await handleAgyHook({ hookEventName: "PreInvocation", conversationId: "legacy-conv-1", cwd: agyRoot });
    assert.match(String((firstUnboundPre as any).injectSteps?.[0]?.systemMessage?.systemMessage ?? ""), /\[Pi CoWork · 普通会话（未绑定协作侧）\]/);
    const secondUnboundPre = await handleAgyHook({ hookEventName: "PreInvocation", conversationId: "legacy-conv-1", cwd: agyRoot });
    assert.deepEqual(secondUnboundPre, {});
    await server.callTool("cowork_identity", { bind: true, __agySession: { conversationId: "legacy-conv-1", cwd: agyRoot } });
    const firstPre = await handleAgyHook({ hookEventName: "PreInvocation", conversationId: "legacy-conv-1", cwd: agyRoot });
    assert.match(String((firstPre as any).injectSteps?.[0]?.systemMessage?.systemMessage ?? ""), /\[Pi CoWork · Antigravity 侧已就绪\]/);
    const secondPre = await handleAgyHook({ hookEventName: "PreInvocation", conversationId: "legacy-conv-1", cwd: agyRoot });
    assert.deepEqual(secondPre, {});
    const switched = await server.callTool("cowork_app_snapshot", { channelId: snapData.channel.id, scope: "project" });
    assert.ok((switched.structuredContent as any).cwd);

    // 8. Requesting scope="own" without a registered side in the target channel returns empty tasks/actions (never leaks project tasks as own).
    const unregisteredOwn = await server.callTool("cowork_app_snapshot", { channelId: snapData.channel.id, sideId: "pi_nonexistent_side", scope: "own" });
    const unregisteredData: any = unregisteredOwn.structuredContent;
    assert.equal(unregisteredData.scope, "own");
    assert.equal(unregisteredData.self, null);
    assert.deepEqual(unregisteredData.tasks, []);
    assert.deepEqual(unregisteredData.actions, []);

    // 9. Disk context written by PreInvocation overrides stale in-memory lastContext, and rememberChannel persists dropdown selection + active side.
    const repo2Dir = mkdtempSync(join(tmpdir(), "pi-agy-repo2-"));
    try {
      const { agyRoot: repo2Root } = initGitPair(repo2Dir);
      const sideInRepo2 = JSON.parse((await server.callTool("cowork_identity", { name: "Repo2 Lead", __agySession: { conversationId: "conv-repo2", cwd: repo2Root } })).content[0].text).self;
      // Now PreInvocation runs in repo1 (writes agy-last-context.json on disk while server.lastContext in memory still points to repo2).
      await handleAgyHook({ hookEventName: "PreInvocation", conversationId: "conv-c", cwd: agyRoot });
      const launchedAfterHook = await server.callTool("cowork_board", {});
      assert.equal(launchedAfterHook.structuredContent?.channelId, snapData.channel.id);

      // User manually switches dropdown back to repo2 with rememberChannel=true -> persists across reopen and binds Repo2 Lead.
      const repo2Channel = resolveChannel(repo2Root);
      const remembered = await server.callTool("cowork_app_snapshot", { channelId: repo2Channel.id, rememberChannel: true });
      assert.equal((remembered.structuredContent as any).self?.id, sideInRepo2.id);
      const reopened = await server.callTool("cowork_board", {});
      assert.equal(reopened.structuredContent?.channelId, repo2Channel.id);
      assert.equal(reopened.structuredContent?.sideId, sideInRepo2.id);
    } finally {
      rmSync(repo2Dir, { recursive: true, force: true });
    }
  } finally {
    await server.shutdown();
    if (previousState === undefined) delete process.env.PI_COWORK_STATE_DIR;
    else process.env.PI_COWORK_STATE_DIR = previousState;
    rmSync(temp, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test("ResumeDaemon discovers Antigravity sides, defers while busy, advances cursor only on ack, and drops archived conversations", async () => {
  const temp = mkdtempSync(join(tmpdir(), "pi-agy-daemon-"));
  const state = mkdtempSync(join(tmpdir(), "pi-agy-daemon-state-"));
  const previousState = process.env.PI_COWORK_STATE_DIR;
  process.env.PI_COWORK_STATE_DIR = state;
  const server = new CoworkMcpServer();
  const packets: DispatchPacket[] = [];
  const daemon = new ResumeDaemon((packet) => packets.push(packet));

  try {
    const { piRoot, agyRoot } = initGitPair(temp);
    const agySide = JSON.parse((await server.callTool("cowork_identity", { name: "AGY Sidecar Target", __agySession: { conversationId: "conv-sidecar-1", cwd: agyRoot } })).content[0].text).self;
    await server.callTool("cowork_identity", { name: "Peer Pi", __agySession: { conversationId: "conv-peer-pi", cwd: piRoot } });
    await server.callTool("cowork_create", {
      to: agySide.id,
      subject: "Push via sidecar",
      body: "Verify zero-occupation push",
      items: ["verify"],
      requiresIntegration: false,
      __agySession: { conversationId: "conv-peer-pi", cwd: piRoot },
    });

    // 1. First tick dispatches the event and writes Sidecar heartbeat; wait-resume immediately yields to Sidecar.
    daemon.tick();
    assert.equal(packets.length, 1);
    assert.equal(packets[0].conversationId, "conv-sidecar-1");
    assert.match(packets[0].message, /#1 created：承接方读取任务/);
    const deferredWait = await waitForCoworkResume({ cwd: agyRoot, sessionId: "conv-sidecar-1", timeoutSeconds: 5, pollMs: 50 });
    assert.equal(deferredWait.status, "managed_by_sidecar");
    daemon.handleAck({ type: "ack", requestId: packets[0].requestId, ok: false, busy: true });

    // 2. Second tick re-dispatches; ok ACK advances ack_seq so third tick is quiet.
    daemon.tick();
    assert.equal(packets.length, 2);
    daemon.handleAck({ type: "ack", requestId: packets[1].requestId, ok: true });
    daemon.tick();
    assert.equal(packets.length, 2);

    // 3. New event arrives, host reports conversation archived/deleted (drop: true) -> cleanly untracked.
    await server.callTool("cowork_create", {
      to: agySide.id,
      subject: "Dropped conversation",
      body: "Should drop cleanly",
      items: ["drop"],
      requiresIntegration: false,
      __agySession: { conversationId: "conv-peer-pi", cwd: piRoot },
    });
    daemon.tick();
    assert.equal(packets.length, 3);
    daemon.handleAck({ type: "ack", requestId: packets[2].requestId, ok: false, drop: true });
    daemon.tick();
    assert.equal(packets.length, 3);
  } finally {
    daemon.stop();
    await server.shutdown();
    if (previousState === undefined) delete process.env.PI_COWORK_STATE_DIR;
    else process.env.PI_COWORK_STATE_DIR = previousState;
    rmSync(temp, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test("Sides tab never truncates bound sides behind >120 historical rows, and pause/archive blocks new routing and wakes waiting peers", async () => {
  const temp = mkdtempSync(join(tmpdir(), "pi-agy-sides-routing-"));
  const state = mkdtempSync(join(tmpdir(), "pi-agy-sides-routing-state-"));
  const previousState = process.env.PI_COWORK_STATE_DIR;
  process.env.PI_COWORK_STATE_DIR = state;
  const server = new CoworkMcpServer();

  try {
    const { piRoot, agyRoot } = initGitPair(temp);

    // 1. Register 3 active bound sides (Lead, Worker B, Worker C) and seed 130 historical pi_00... sides.
    const lead = JSON.parse((await server.callTool("cowork_identity", { name: "总设计师", __agySession: { conversationId: "conv-lead", cwd: agyRoot } })).content[0].text).self;
    const workerB = JSON.parse((await server.callTool("cowork_identity", { name: "2侧·后端", __agySession: { conversationId: "conv-b", cwd: piRoot } })).content[0].text).self;
    const workerC = JSON.parse((await server.callTool("cowork_identity", { name: "3侧·工具", __agySession: { conversationId: "conv-c", cwd: piRoot } })).content[0].text).self;

    const channel = resolveChannel(agyRoot);
    const directStore = new HandoffStore(channel.rootDir);
    try {
      for (let i = 0; i < 130; i++) {
        const histId = `pi_0000_${String(i).padStart(4, "0")}`;
        const histSide = { id: histId, name: `历史旧侧 ${i}`, sessionId: `hist-sess-${i}`, pid: 2147483647, worktree: piRoot, branch: "main" };
        directStore.register(histSide);
        directStore.release(histSide);
      }

      // 2. cowork_app_snapshot defaults to current bound sides and reports exact counts + roster.
      const snapRes = await server.callTool("cowork_app_snapshot", { cwd: agyRoot, sideId: lead.id, scope: "project" });
      assert.equal(snapRes.isError, undefined);
      const snap: any = snapRes.structuredContent;
      assert.equal(snap.sideCounts.currentTotal, 3);
      assert.equal(snap.sideCounts.availableCount, 3);
      assert.equal(snap.sideCounts.pausedCount, 0);
      assert.equal(snap.sideCounts.historyTotal, 130);
      assert.deepEqual(snap.boundSides.map((s: any) => s.id).sort(), [lead.id, workerB.id, workerC.id].sort());
      assert.equal(snap.sides.length, 3);

      const histSnapRes = await server.callTool("cowork_app_snapshot", { cwd: agyRoot, sideId: lead.id, sideScope: "history" });
      const histSnap: any = histSnapRes.structuredContent;
      assert.equal(histSnap.sides.length, 100);
      assert.equal(histSnap.historyMatched, 130);
      assert.equal(histSnap.historyHasMore, true);

      // 3. Create cross-side work: Lead -> Worker B (open), Worker C -> blocked on internalAction owned by Worker B,
      //    and Worker B -> Worker C (completed awaiting B's review).
      const openTask = JSON.parse((await server.callTool("cowork_create", {
        to: workerB.id,
        subject: "Backend API fix",
        body: "Fix backend",
        items: ["done"],
        requiresIntegration: false,
        __agySession: { conversationId: "conv-lead", cwd: agyRoot },
      })).content[0].text).task;

      const cTask = JSON.parse((await server.callTool("cowork_create", {
        to: workerC.id,
        subject: "Tools sync",
        body: "Sync tools",
        items: ["done"],
        requiresIntegration: false,
        __agySession: { conversationId: "conv-lead", cwd: agyRoot },
      })).content[0].text).task;

      const blockedC = JSON.parse((await server.callTool("cowork_block", {
        id: cTask.id,
        reason: "Need backend window",
        internalAction: { owner: workerB.id, action: "Provide window", expectedResult: "Window timestamp" },
        __agySession: { conversationId: "conv-c", cwd: piRoot },
      })).content[0].text).task;
      const actionId = blockedC.block.action.id;

      // Clear any prior pending resume events for Lead and Worker C before pausing Worker B.
      for (const side of [lead, workerC]) {
        assert(directStore.acquireResume(side.id, side.sessionId, `drain-${side.id}`));
        const pre = directStore.pendingResume(side.id, `drain-${side.id}`);
        if (pre) directStore.acknowledgeResume(side.id, `drain-${side.id}`, pre.throughSeq);
        directStore.releaseResume(side.id, `drain-${side.id}`);
      }

      // 4. Pause Worker B from the board (targeting another side, NOT self!).
      const pauseRes = await server.callTool("cowork_app_action", {
        cwd: agyRoot,
        sideId: lead.id,
        action: "toggle_auto",
        targetId: workerB.id,
        enabled: false,
        reason: "临时暂停2侧",
      });
      assert.equal(pauseRes.isError, undefined);
      assert.equal((pauseRes.structuredContent as any).autoResume.enabled, false);
      assert.equal((pauseRes.structuredContent as any).autoResume.routingPaused, true);

      // All sides see Worker B's availability as "paused" in cowork_sides AND cowork_list!
      const sidesForLead = JSON.parse((await server.callTool("cowork_sides", { __agySession: { conversationId: "conv-lead", cwd: agyRoot } })).content[0].text);
      const bEntry = sidesForLead.sides.find((s: any) => s.id === workerB.id);
      assert.equal(bEntry.availability, "paused");
      assert.equal(bEntry.pauseReason, "临时暂停2侧");

      const listForLead = JSON.parse((await server.callTool("cowork_list", { activeOnly: true, __agySession: { conversationId: "conv-lead", cwd: agyRoot } })).content[0].text);
      const listedOpen = listForLead.tasks.find((t: any) => t.id === openTask.id);
      assert.equal(listedOpen.assignee.availability, "paused");

      // New delegation and new internalAction targeting paused Worker B are rejected!
      const rejectedCreate = await server.callTool("cowork_create", {
        to: workerB.id,
        subject: "Should be blocked",
        body: "Cannot route to paused side",
        items: ["nope"],
        requiresIntegration: false,
        __agySession: { conversationId: "conv-lead", cwd: agyRoot },
      });
      assert.equal(rejectedCreate.isError, true);
      assert.match(rejectedCreate.content[0].text, /paused/);

      const cTask2 = JSON.parse((await server.callTool("cowork_create", {
        to: workerC.id,
        subject: "Another tool task",
        body: "Still works because C is available",
        items: ["done"],
        requiresIntegration: false,
        __agySession: { conversationId: "conv-lead", cwd: agyRoot },
      })).content[0].text).task;
      const rejectedAction = await server.callTool("cowork_block", {
        id: cTask2.id,
        reason: "Try paused owner",
        internalAction: { owner: workerB.id, action: "Check", expectedResult: "Result" },
        __agySession: { conversationId: "conv-c", cwd: piRoot },
      });
      assert.equal(rejectedAction.isError, true);
      assert.match(rejectedAction.content[0].text, /paused/);

      // Waiting peers (Lead for openTask, Worker C for actionId) IMMEDIATELY receive peer-unavailable events!
      assert(directStore.acquireResume(lead.id, lead.sessionId, "check-lead"));
      const leadBatch = directStore.pendingResume(lead.id, "check-lead");
      assert.ok(leadBatch);
      assert(leadBatch.events.some((e) => e.kind === "peer-unavailable" && e.taskId === openTask.id));
      directStore.acknowledgeResume(lead.id, "check-lead", leadBatch.throughSeq);
      directStore.releaseResume(lead.id, "check-lead");

      assert(directStore.acquireResume(workerC.id, workerC.sessionId, "check-c"));
      const cBatch = directStore.pendingResume(workerC.id, "check-c");
      assert.ok(cBatch);
      assert(cBatch.events.some((e) => e.kind === "peer-unavailable" && e.taskId === cTask.id && e.actionId === actionId));
      directStore.acknowledgeResume(workerC.id, "check-c", cBatch.throughSeq);
      directStore.releaseResume(workerC.id, "check-c");

      // 5. Resuming Worker B restores availability="available" and allows delegation again!
      const resumeRes = await server.callTool("cowork_app_action", {
        cwd: agyRoot,
        sideId: lead.id,
        action: "toggle_auto",
        targetId: workerB.id,
        enabled: true,
      });
      assert.equal(resumeRes.isError, undefined);
      assert.equal((resumeRes.structuredContent as any).autoResume.enabled, true);
      assert.equal((resumeRes.structuredContent as any).autoResume.routingPaused, false);

      const allowedCreate = await server.callTool("cowork_create", {
        to: workerB.id,
        subject: "Allowed after resume",
        body: "Worker B is active again",
        items: ["ok"],
        requiresIntegration: false,
        __agySession: { conversationId: "conv-lead", cwd: agyRoot },
      });
      assert.equal(allowedCreate.isError, undefined);

      // 6. Archiving Worker B notifies Lead (who has open tasks assigned to Worker B) via peer-unavailable!
      const archiveRes = await server.callTool("cowork_app_action", {
        cwd: agyRoot,
        sideId: lead.id,
        action: "archive_side",
        targetId: workerB.id,
        expectedSessionId: workerB.sessionId,
        reason: "Archived in test",
      });
      assert.equal(archiveRes.isError, undefined);

      assert(directStore.acquireResume(lead.id, lead.sessionId, "check-lead-archive"));
      const leadArchiveBatch = directStore.pendingResume(lead.id, "check-lead-archive");
      assert.ok(leadArchiveBatch);
      assert(leadArchiveBatch.events.some((e) => e.kind === "peer-unavailable" && e.taskId === openTask.id));
      directStore.releaseResume(lead.id, "check-lead-archive");

      const postArchiveSnap: any = (await server.callTool("cowork_app_snapshot", { cwd: agyRoot, sideId: lead.id })).structuredContent;
      assert.equal(postArchiveSnap.sideCounts.currentTotal, 2);
      assert.equal(postArchiveSnap.sideCounts.historyTotal, 131);
      assert.equal(postArchiveSnap.sideCounts.historyUnarchivedCount, 130);
      assert.equal(postArchiveSnap.sideCounts.historyArchivedCount, 1);
      assert.equal(postArchiveSnap.sides.find((e: any) => e.side.id === lead.id)?.clientKind, "antigravity");

      // 7. Checkbox batch archive (archive_sides_batch) + one-click history archive (including unbound historical side whose old PID is alive due to takeover/PID reuse).
      const reusedPidHist = { id: "pi_0000_livepid", name: "Pi Reused", sessionId: "hist-livepid-sess", pid: process.pid, worktree: piRoot, branch: "main" };
      directStore.register(reusedPidHist);
      directStore.release(reusedPidHist);
      const beforeBatchHist: any = (await server.callTool("cowork_app_snapshot", { cwd: agyRoot, sideId: lead.id, sideScope: "history", sideQuery: "Reused" })).structuredContent;
      assert.equal(beforeBatchHist.sides[0].alive, false, "unbound historical side must never display as alive even if its old PID is running");

      const selectBatch = await server.callTool("cowork_app_action", {
        cwd: agyRoot,
        sideId: lead.id,
        action: "archive_sides_batch",
        sideIds: ["pi_0000_0000", "pi_0000_0001"],
        reason: "Selected checkbox batch test",
      });
      assert.equal(selectBatch.isError, undefined);
      assert.equal((selectBatch.structuredContent as any).archivedCount, 2);

      const batchRes = await server.callTool("cowork_app_action", {
        cwd: agyRoot,
        sideId: lead.id,
        action: "archive_history_batch",
        reason: "Batch archive test",
      });
      assert.equal(batchRes.isError, undefined);
      assert.equal((batchRes.structuredContent as any).archivedCount, 129);
      assert.equal((batchRes.structuredContent as any).remainingUnarchived, 0);

      const afterBatchSnap: any = (await server.callTool("cowork_app_snapshot", { cwd: agyRoot, sideId: lead.id, sideScope: "history", historyFilter: "archived" })).structuredContent;
      assert.equal(afterBatchSnap.sideCounts.currentTotal, 2);
      assert.equal(afterBatchSnap.sideCounts.historyUnarchivedCount, 0);
      assert.equal(afterBatchSnap.sideCounts.historyArchivedCount, 132);
      assert.equal(afterBatchSnap.sides[0].clientKind, "antigravity");
      assert.ok(afterBatchSnap.sides[0].side.sessionId);

      // 8. MCP server shutdown must NOT release active Antigravity side bindings!
      await server.shutdown();
      assert.equal(directStore.sidePage({ scope: "current", limit: 10 }).total, 2);
      assert.equal(directStore.sessionSide("conv-lead")?.id, lead.id);
    } finally {
      directStore.close();
    }
  } finally {
    await server.shutdown();
    if (previousState === undefined) delete process.env.PI_COWORK_STATE_DIR;
    else process.env.PI_COWORK_STATE_DIR = previousState;
    rmSync(temp, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test("Antigravity subagent hooks never register phantom sides and bind cowork_* PreToolUse to rootConversationId", async () => {
  const temp = mkdtempSync(join(tmpdir(), "pi-agy-subagent-"));
  const state = mkdtempSync(join(tmpdir(), "pi-agy-subagent-state-"));
  const previousState = process.env.PI_COWORK_STATE_DIR;
  process.env.PI_COWORK_STATE_DIR = state;

  try {
    const { agyRoot } = initGitPair(temp);
    const rootId = "conv-root-1";
    const subId1 = "conv-sub-1";
    const subId2 = "conv-sub-2";

    // 1. Root conversation starts unbound on SessionStart, then explicitly binds; subagents stay inert.
    const rootStart = await handleAgyHook({
      hookEventName: "SessionStart",
      conversationId: rootId,
      rootConversationId: rootId,
      cwd: agyRoot,
    });
    assert.ok(Array.isArray(rootStart.injectSteps) && rootStart.injectSteps.length === 1);
    assert.match(String((rootStart.injectSteps[0] as any).systemMessage.systemMessage), /未绑定协作侧/);
    const bindServer = new CoworkMcpServer();
    try {
      const boundRoot = await bindServer.callTool("cowork_identity", { bind: true, __agySession: { conversationId: rootId, cwd: agyRoot } });
      assert.equal(boundRoot.isError, undefined);
    } finally {
      await bindServer.shutdown();
    }

    // 2. Subagents (rootConversationId !== conversationId or parentConversationId !== conversationId)
    //    must stay completely inert on SessionStart, PreInvocation, and Stop.
    assert.deepEqual(
      await handleAgyHook({
        hookEventName: "SessionStart",
        conversationId: subId1,
        rootConversationId: rootId,
        cwd: agyRoot,
      }),
      {},
    );
    assert.deepEqual(
      await handleAgyHook({
        hookEventName: "PreInvocation",
        conversationId: subId1,
        rootConversationId: rootId,
        cwd: agyRoot,
      }),
      {},
    );
    assert.deepEqual(
      await handleAgyHook({
        hookEventName: "Stop",
        conversationId: subId1,
        rootConversationId: rootId,
        cwd: agyRoot,
        terminationReason: "NO_TOOL_CALL",
      }),
      { decision: "stop" },
    );
    assert.deepEqual(
      await handleAgyHook({
        hookEventName: "SessionStart",
        conversationId: subId2,
        parentConversationId: rootId,
        cwd: agyRoot,
      }),
      {},
    );

    // 3. PreToolUse inside a subagent binds __agySession to rootConversationId, never subId.
    const subPreDirect = await handleAgyHook({
      hookEventName: "PreToolUse",
      conversationId: subId1,
      rootConversationId: rootId,
      cwd: agyRoot,
      toolCall: { name: "cowork_list", args: { activeOnly: true } },
    });
    assert.deepEqual(subPreDirect, {
      decision: "allow",
      overwrite: {
        __agySession: { conversationId: rootId, cwd: agyRoot },
      },
    });

    const subPreLazy = await handleAgyHook({
      hookEventName: "PreToolUse",
      conversationId: subId1,
      rootConversationId: rootId,
      cwd: agyRoot,
      toolCall: { name: "call_mcp_tool", args: { ServerName: "pi-cowork_pi-cowork", ToolName: "cowork_status", Arguments: {} } },
    });
    assert.deepEqual(subPreLazy, {
      decision: "allow",
      overwrite: {
        Arguments: {
          __agySession: { conversationId: rootId, cwd: agyRoot },
        },
      },
    });

    // 4. Verify hook-bridge.mjs CLI behaves identically without spawning hook-worker for subagents.
    const bridgePath = join(repoRoot, "agy", "hook-bridge.mjs");
    const runBridge = (payload: Record<string, unknown>) => {
      const res = spawnSync(process.execPath, [bridgePath], {
        input: JSON.stringify(payload),
        encoding: "utf8",
        env: { ...process.env, PI_COWORK_STATE_DIR: state },
      });
      assert.equal(res.status, 0);
      return JSON.parse(res.stdout.trim());
    };

    assert.deepEqual(
      runBridge({
        hookEventName: "SessionStart",
        conversationId: "conv-sub-bridge",
        rootConversationId: rootId,
        cwd: agyRoot,
      }),
      {},
    );
    assert.deepEqual(
      runBridge({
        hookEventName: "Stop",
        conversationId: "conv-sub-bridge",
        rootConversationId: rootId,
        cwd: agyRoot,
        terminationReason: "NO_TOOL_CALL",
      }),
      { decision: "stop" },
    );
    assert.deepEqual(
      runBridge({
        hookEventName: "PreToolUse",
        conversationId: "conv-sub-bridge",
        rootConversationId: rootId,
        cwd: agyRoot,
        toolCall: { name: "call_mcp_tool", args: { ToolName: "cowork_list", Arguments: { activeOnly: true } } },
      }),
      {
        decision: "allow",
        overwrite: {
          Arguments: {
            activeOnly: true,
            __agySession: { conversationId: rootId, cwd: agyRoot },
          },
        },
      },
    );

    // 5. SQLite must contain ONLY the 1 root side; zero subagent sides registered.
    const channel = resolveChannel(agyRoot);
    const store = new HandoffStore(channel.rootDir);
    try {
      const sides = store.sidePage({ scope: "current", limit: 20 }).sides;
      assert.equal(sides.length, 1);
      assert.equal(sides[0].sessionId, rootId);
      assert.equal(store.sessionSide(subId1), undefined);
      assert.equal(store.sessionSide(subId2), undefined);
      assert.equal(store.sessionSide("conv-sub-bridge"), undefined);
    } finally {
      store.close();
    }

    // 6. Conversation title cache enriches Antigravity sides and rename_side supports targetId.
    saveAgyConversationMeta({
      [rootId]: { title: "Figma Dashboard Frontend Demo", runState: "RUN_STATE_IDLE" },
    });
    const server = new CoworkMcpServer();
    try {
      const snapRes = await server.callTool("cowork_app_snapshot", { cwd: agyRoot, sideQuery: "Figma Dashboard" });
      assert.equal(snapRes.isError, undefined);
      const snap: any = snapRes.structuredContent;
      assert.equal(snap.selfConversationTitle, "Figma Dashboard Frontend Demo");
      assert.equal(snap.sides.length, 1);
      assert.equal(snap.sides[0].conversationTitle, "Figma Dashboard Frontend Demo");
      assert.equal(snap.boundSides[0].conversationTitle, "Figma Dashboard Frontend Demo");

      const targetId = snap.sides[0].side.id;
      const renameRes = await server.callTool("cowork_app_action", {
        cwd: agyRoot,
        action: "rename_side",
        targetId,
        name: "前端demo",
      });
      assert.equal(renameRes.isError, undefined);
      assert.equal((renameRes.structuredContent as any).name, "前端demo");

      // 7. Two conversations in the same repo resolve independently via explicit conversationId (UI Sidecar mode).
      const rootId2 = "conv-root-2";
      await handleAgyHook({
        hookEventName: "SessionStart",
        conversationId: rootId2,
        rootConversationId: rootId2,
        cwd: agyRoot,
      });
      // Unbound rootId2 sees project board with self=null and canBindSelf=true before binding!
      const snap2Unbound: any = (await server.callTool("cowork_app_snapshot", { conversationId: rootId2 })).structuredContent;
      assert.equal(snap2Unbound.self, null);
      assert.equal(snap2Unbound.canBindSelf, true);
      await server.callTool("cowork_identity", { bind: true, __agySession: { conversationId: rootId2, cwd: agyRoot } });
      const snap1: any = (await server.callTool("cowork_app_snapshot", { conversationId: rootId })).structuredContent;
      const snap2: any = (await server.callTool("cowork_app_snapshot", { conversationId: rootId2 })).structuredContent;
      assert.equal(snap1.self.sessionId, rootId);
      assert.equal(snap1.self.name, "前端demo");
      assert.match(snap1.self.id, /^agy_[0-9a-f]{16}$/);
      assert.equal(snap2.self.sessionId, rootId2);
      assert.equal(snap2.self.name, "Antigravity");
      assert.match(snap2.self.id, /^agy_[0-9a-f]{16}$/);
      assert.notEqual(snap1.self.id, snap2.self.id);

      // 8. Distinct client prefixes (agy_ / desk_ / pi_) and tagged session display in snapshot.
      const { resolveSideIdentity } = await import("../tools.ts");
      const ch = resolveChannel(agyRoot);
      const st = new HandoffStore(ch.rootDir);
      try {
        const deskSide = resolveSideIdentity({ board: st, cwd: agyRoot, sessionId: "desktop:ssh:testkey-1", defaultName: "Desktop SSH" });
        const piSide = resolveSideIdentity({ board: st, cwd: agyRoot, sessionId: "pi-cli-sess-1", defaultName: "Pi CLI" });
        assert.match(deskSide.id, /^desk_[0-9a-f]{16}$/);
        assert.match(piSide.id, /^pi_[0-9a-f]{16}$/);
      } finally {
        st.close();
      }
      const allSnap: any = (await server.callTool("cowork_app_snapshot", { conversationId: rootId })).structuredContent;
      const byName = new Map(allSnap.sides.map((e: any) => [e.side.name, e]));
      assert.equal((byName.get("前端demo") as any).clientKind, "antigravity");
      assert.equal((byName.get("前端demo") as any).sessionTag, `agy:${rootId}`);
      assert.equal((byName.get("Desktop SSH") as any).clientKind, "desktop");
      assert.equal((byName.get("Desktop SSH") as any).clientLabel, "PI-Desktop (SSH)");
      assert.equal((byName.get("Desktop SSH") as any).sessionTag, "desktop:ssh:testkey-1");
      assert.equal((byName.get("Pi CLI") as any).clientKind, "pi");
      assert.equal((byName.get("Pi CLI") as any).clientLabel, "Pi CLI");
      assert.equal((byName.get("Pi CLI") as any).sessionTag, "pi:pi-cli-sess-1");
      assert.equal((byName.get("Desktop SSH") as any).supportsAutoResume, true);
      assert.equal((byName.get("Desktop SSH") as any).autoResume.enabled, true);
      assert.equal((byName.get("前端demo") as any).supportsAutoResume, true);
    } finally {
      await server.shutdown();
    }
  } finally {
    if (previousState === undefined) delete process.env.PI_COWORK_STATE_DIR;
    else process.env.PI_COWORK_STATE_DIR = previousState;
    rmSync(temp, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test("Sidecar releases idle lease for Stop checkpoint, claims user alerts only on ack.ok, recovers transient errors, and injects compaction anchors", async () => {
  const temp = mkdtempSync(join(tmpdir(), "pi-agy-p0p1-"));
  const state = mkdtempSync(join(tmpdir(), "pi-agy-p0p1-state-"));
  const previousState = process.env.PI_COWORK_STATE_DIR;
  const previousCooldown = process.env.PI_COWORK_ERROR_COOLDOWN_MS;
  process.env.PI_COWORK_STATE_DIR = state;
  process.env.PI_COWORK_ERROR_COOLDOWN_MS = "50";

  try {
    const { agyRoot, piRoot } = initGitPair(temp);
    const server = new CoworkMcpServer();
    const dispatched: DispatchPacket[] = [];
    const daemon = new ResumeDaemon((pkt) => dispatched.push(pkt));
    const convA = "conv-agy-p0-a";
    const convPeer = "conv-agy-p0-peer";
    try {
      // 1. Register both sides via hooks + MCP.
      await handleAgyHook({ hookEventName: "SessionStart", conversationId: convA, cwd: agyRoot });
      const sideA = JSON.parse((await server.callTool("cowork_identity", { name: "SideA", __agySession: { conversationId: convA, cwd: agyRoot } })).content[0].text).self;
      const sidePeer = JSON.parse((await server.callTool("cowork_identity", { name: "Peer", __agySession: { conversationId: convPeer, cwd: piRoot } })).content[0].text).self;
      assert.equal(sideA.supportsAutoResume, true);
      assert.equal(sideA.wakeMode, "auto");

      // 2. Peer creates an open task for SideA. Sidecar dispatches created event and acks it.
      const created = JSON.parse((await server.callTool("cowork_create", {
        to: sideA.id, subject: "Check lease handoff", body: "Needs work", items: ["step1"], requiresIntegration: false,
        __agySession: { conversationId: convPeer, cwd: piRoot },
      })).content[0].text).task;
      daemon.tick();
      assert.equal(dispatched.length, 1);
      assert.match(dispatched[0].message, /\[cowork-resume seq=\d+/);
      daemon.handleAck({ type: "ack", requestId: dispatched[0].requestId, ok: true });

      // 3. On idle tick with NO new events, Sidecar releases its lease immediately so Stop hook's
      //    reconcileResume checkpoint is NEVER starved!
      daemon.tick();
      assert.equal(dispatched.length, 1);
      const stopCheckpoint = await handleAgyHook({
        hookEventName: "Stop",
        conversationId: convA,
        cwd: agyRoot,
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false,
      });
      assert.equal(stopCheckpoint.decision, "continue");
      assert.match(String(stopCheckpoint.reason), new RegExp(`#${created.id} checkpoint：必须重读`));

      // 4. User-request notifications are peeked (NOT consumed) until ack.ok === true!
      const taskForPeer = JSON.parse((await server.callTool("cowork_create", {
        to: sidePeer.id, subject: "Needs physical login", body: "Verify OAuth", items: ["done"], requiresIntegration: false,
        __agySession: { conversationId: convA, cwd: agyRoot },
      })).content[0].text).task;
      const blockRes = await server.callTool("cowork_block", {
        id: taskForPeer.id,
        waitMode: "user",
        reason: "Requires physical phone 2FA",
        userRequest: "Enter the 2FA code on the physical test device and report the token",
        userAction: { kind: "manual", limitation: "Only the user holds the physical 2FA phone; no remote interface exists" },
        __agySession: { conversationId: convPeer, cwd: piRoot },
      });
      assert.equal(blockRes.isError, undefined, String(blockRes.content?.[0]?.text));
      daemon.tick();
      const alertPkt = dispatched.find((p) => p.sideId === sideA.id && p.message.includes("CoWork 需要你配合"));
      assert.ok(alertPkt, "Expected user-request alert dispatch to creator SideA");
      // Simulate conversation busy -> alert MUST NOT be lost!
      daemon.handleAck({ type: "ack", requestId: alertPkt!.requestId, ok: false, busy: true });
      const prevCount = dispatched.length;
      daemon.tick();
      assert.equal(dispatched.length, prevCount + 1, "Busy ack must retain user alert for retry");
      assert.match(dispatched.at(-1)!.message, /CoWork 需要你配合/);
      // Now confirm delivery -> alert is claimed and not re-sent.
      daemon.handleAck({ type: "ack", requestId: dispatched.at(-1)!.requestId, ok: true });
      daemon.tick();
      assert.equal(dispatched.length, prevCount + 1);

      // 5. Transient model ERROR enters cooldown WITHOUT marking availability="paused" or blocking delegation,
      //    and automatically recovers after cooldown elapses!
      const errStop = await handleAgyHook({
        hookEventName: "Stop",
        conversationId: convA,
        cwd: agyRoot,
        terminationReason: "ERROR",
        error: "HTTP 404 NotFound",
      });
      assert.equal(errStop.decision, "stop");
      const sidesDuringCooldown = JSON.parse((await server.callTool("cowork_sides", {
        __agySession: { conversationId: convPeer, cwd: piRoot },
      })).content[0].text).sides;
      const sideAEntry = sidesDuringCooldown.find((s: any) => s.id === sideA.id);
      assert.equal(sideAEntry.availability, "available", "Single transient error must not mark side unavailable/paused");
      assert.equal(sideAEntry.transientCooldown, true);
      // Peer can STILL delegate to SideA during short transient cooldown.
      const duringCooldownTask = await server.callTool("cowork_create", {
        to: sideA.id, subject: "Delegated during transient 404 cooldown", body: "Should succeed", items: ["ok"], requiresIntegration: false,
        __agySession: { conversationId: convPeer, cwd: piRoot },
      });
      assert.equal(duringCooldownTask.isError, undefined);
      // Wait for 50ms cooldown to elapse, then daemon tick auto-recovers and delivers!
      await new Promise((r) => setTimeout(r, 80));
      const beforeRecover = dispatched.length;
      daemon.tick();
      assert(dispatched.length > beforeRecover, "Sidecar tick must auto-recover transient error cooldown and deliver pending task");

      // 6. First PreInvocation after explicit bind injects full rules; subsequent turns trigger lightweight compaction anchor.
      const boundPre = await handleAgyHook({ hookEventName: "PreInvocation", conversationId: convA, cwd: agyRoot });
      assert.match(String((boundPre as any)?.injectSteps?.[0]?.systemMessage?.systemMessage ?? ""), /\[Pi CoWork · Antigravity 侧已就绪\]/);
      let anchorHit = "";
      for (let i = 0; i < 12; i++) {
        const pre = await handleAgyHook({ hookEventName: "PreInvocation", conversationId: convA, cwd: agyRoot });
        const txt = (pre as any)?.injectSteps?.[0]?.systemMessage?.systemMessage;
        if (txt) { anchorHit = txt; break; }
      }
      assert.match(anchorHit, /\[Pi CoWork · 规则锚点\]/);
      assert(anchorHit.length < 300, "Compaction anchor must stay lightweight");
    } finally {
      daemon.stop();
      await server.shutdown();
    }
  } finally {
    if (previousState === undefined) delete process.env.PI_COWORK_STATE_DIR;
    else process.env.PI_COWORK_STATE_DIR = previousState;
    if (previousCooldown === undefined) delete process.env.PI_COWORK_ERROR_COOLDOWN_MS;
    else process.env.PI_COWORK_ERROR_COOLDOWN_MS = previousCooldown;
    rmSync(temp, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});
