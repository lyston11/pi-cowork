import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Key } from "@earendil-works/pi-tui";
import { loadMemoryConfig } from "../memory-config.ts";
import { discoverLocalModels, readMemoryModelUiState, runMemoryModelAction, saveMemoryModelUiConfig } from "../memory-model-ui.ts";
import { showMemoryModels } from "../memory-panel.ts";
import { CoworkMcpServer } from "../agy/mcp-server.ts";
import { resolveChannel } from "../channel.ts";
import { HandoffStore } from "../store.ts";
import { resolveSideIdentity } from "../tools.ts";
import { startDesktopSshService } from "../desktop-ssh-service.ts";
import { readBoard } from "../desktop-board.ts";
import { serializeBoard } from "../desktop-remote-board.mjs";
import plugin from "../desktop/main.cjs";
import ssh from "../desktop-ssh-session.cjs";

function withIsolatedAgentEnv<T>(fn: (dirs: { root: string; agentDir: string; stateDir: string }) => Promise<T> | T): Promise<T> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cowork-mem-ui-")));
  const agentDir = join(root, "agent");
  const stateDir = join(root, "state");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const prevAgent = process.env.PI_CODING_AGENT_DIR;
  const prevState = process.env.PI_COWORK_STATE_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_COWORK_STATE_DIR = stateDir;
  return Promise.resolve()
    .then(() => fn({ root, agentDir, stateDir }))
    .finally(() => {
      if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgent;
      if (prevState === undefined) delete process.env.PI_COWORK_STATE_DIR;
      else process.env.PI_COWORK_STATE_DIR = prevState;
      rmSync(root, { recursive: true, force: true });
    });
}

function seedModels(agentDir: string) {
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ secretToken: "AUTH_SECRET_DO_NOT_LEAK" }), "utf8");
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
    defaultProvider: "cpr",
    defaultModel: "gpt-6.1-sol-fast",
  }), "utf8");
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      cpr: {
        baseUrl: "https://secret-proxy.example.invalid/v1",
        apiKey: "SK_SECRET_KEY_MUST_NOT_LEAK",
        headers: { "X-Secret-Header": "HEADER_SECRET_MUST_NOT_LEAK" },
        api: "openai-responses",
        models: [
          { id: "gpt-6.1-sol-fast", name: "GPT 6.1 Fast" },
          { id: "no-max-out", name: "No Budget Model", compat: { supportsMaxOutputTokens: false } },
        ],
      },
      anthropic_local: {
        api: "anthropic-messages",
        apiKey: "ANTHROPIC_SECRET_KEY",
        models: [{ id: "claude-haiku-4-5", name: "Claude Haiku 4.5" }],
      },
      gemini: {
        api: "google-generative-ai",
        models: [{ id: "gemini-2.5-flash", name: "Gemini 2.5 Flash" }],
      },
    },
  }), "utf8");
}

test("discoverLocalModels and readMemoryModelUiState discover local models with zero secret leakage", async () => {
  await withIsolatedAgentEnv(({ agentDir }) => {
    seedModels(agentDir);
    const { models, modelsSourcePath } = discoverLocalModels();
    assert.equal(modelsSourcePath, join(agentDir, "models.json"));
    assert.equal(models.length, 4);

    // Supported & Pi default sorts first
    assert.equal(models[0].ref, "cpr/gpt-6.1-sol-fast");
    assert.equal(models[0].supported, true);
    assert.equal(models[0].isPiDefault, true);

    const haiku = models.find((m) => m.ref === "anthropic_local/claude-haiku-4-5");
    assert.equal(haiku?.supported, true);

    const noMax = models.find((m) => m.ref === "cpr/no-max-out");
    assert.equal(noMax?.supported, false);
    assert.match(noMax?.unsupportedReason ?? "", /maxOutputTokens/);

    const gemini = models.find((m) => m.ref === "gemini/gemini-2.5-flash");
    assert.equal(gemini?.supported, false);
    assert.match(gemini?.unsupportedReason ?? "", /google-generative-ai/);

    const state = readMemoryModelUiState();
    const serialized = JSON.stringify(state);
    assert.doesNotMatch(serialized, /SK_SECRET_KEY_MUST_NOT_LEAK/);
    assert.doesNotMatch(serialized, /HEADER_SECRET_MUST_NOT_LEAK/);
    assert.doesNotMatch(serialized, /ANTHROPIC_SECRET_KEY/);
    assert.doesNotMatch(serialized, /AUTH_SECRET_DO_NOT_LEAK/);
    assert.doesNotMatch(serialized, /secret-proxy\.example\.invalid/);
  });
});

test("saveMemoryModelUiConfig writes 0o600 valid config, preserves custom HTTP profiles, and rejects invalid inputs", async () => {
  await withIsolatedAgentEnv(({ agentDir, stateDir }) => {
    seedModels(agentDir);
    writeFileSync(join(stateDir, "memory-config.json"), JSON.stringify({
      enabled: false,
      defaultProfile: "",
      fallbackProfiles: [],
      profiles: {
        custom_http: {
          runner: "http",
          protocol: "openai",
          baseUrl: "https://api.example.invalid/v1",
          model: "custom-mini",
          apiKeyEnv: "CUSTOM_KEY",
          timeoutMs: 45_000,
        },
      },
      maxCallsPerDay: 50,
      maxTokensPerDay: 120_000,
    }), { mode: 0o600 });

    const saved = saveMemoryModelUiConfig({
      action: "save",
      enabled: true,
      primaryModel: "cpr/gpt-6.1-sol-fast",
      fallbackModel: "anthropic_local/claude-haiku-4-5",
      maxCallsPerDay: 90,
      maxTokensPerDay: 250_000,
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.state.enabled, true);
    assert.equal(saved.state.primaryModel, "cpr/gpt-6.1-sol-fast");
    assert.equal(saved.state.fallbackModel, "anthropic_local/claude-haiku-4-5");
    assert.equal(saved.state.limits.maxCallsPerDay, 90);
    assert.equal(saved.state.limits.maxTokensPerDay, 250_000);
    assert.equal(saved.state.customProfiles.length, 1);
    assert.equal(saved.state.customProfiles[0].key, "custom_http");

    if (process.platform !== "win32") {
      assert.equal(statSync(join(stateDir, "memory-config.json")).mode & 0o777, 0o600);
    }

    const loaded = loadMemoryConfig();
    assert.equal(loaded.gap, undefined);
    assert.equal(loaded.config?.enabled, true);
    assert.equal(loaded.config?.profiles.custom_http?.runner, "http");
    assert.equal(loaded.config?.profiles.custom_http?.baseUrl, "https://api.example.invalid/v1");
    assert.equal(loaded.config?.profiles[loaded.config.defaultProfile]?.model, "cpr/gpt-6.1-sol-fast");

    // Can select custom HTTP profile as fallback and pause compression
    const paused = runMemoryModelAction({
      action: "save",
      enabled: false,
      primaryModel: "cpr/gpt-6.1-sol-fast",
      fallbackModel: "profile:custom_http",
    });
    assert.equal("ok" in paused && paused.ok, true);
    assert.equal("state" in paused && paused.state.enabled, false);
    assert.equal("state" in paused && paused.state.fallbackModel, "profile:custom_http");

    // Validation rejections
    assert.throws(() => runMemoryModelAction({ action: "save", enabled: true, primaryModel: "gemini/gemini-2.5-flash" }), /不可用/);
    assert.throws(() => runMemoryModelAction({ action: "save", enabled: true, primaryModel: "cpr/no-max-out" }), /不可用/);
    assert.throws(() => runMemoryModelAction({ action: "save", enabled: true, primaryModel: null }), /必须选择主模型/);
    assert.throws(() => runMemoryModelAction({ action: "save", enabled: true, primaryModel: "cpr/gpt-6.1-sol-fast", fallbackModel: "cpr/gpt-6.1-sol-fast" }), /不能与主模型相同/);
    assert.throws(() => runMemoryModelAction({ action: "save", enabled: true, primaryModel: "profile:missing" }), /自定义档位不存在/);
    assert.throws(() => runMemoryModelAction({ action: "save", enabled: true, primaryModel: "cpr/gpt-6.1-sol-fast", unknownField: 1 }), /不允许的配置字段/);
    assert.throws(() => runMemoryModelAction({ action: "read", extra: true }), /不接受额外字段/);
  });
});

test("Antigravity CoworkMcpServer exposes cowork_app_memory_config strictly as app-only UI tool", async () => {
  await withIsolatedAgentEnv(async ({ agentDir }) => {
    seedModels(agentDir);
    const server = new CoworkMcpServer();
    const tools = server.listTools();
    const memTool = tools.find((t: any) => t.name === "cowork_app_memory_config") as any;
    assert.ok(memTool);
    assert.deepEqual(memTool._meta?.ui?.visibility, ["app"]);

    const readRes = await server.callTool("cowork_app_memory_config", { action: "read" });
    assert.equal(readRes.isError, undefined);
    const readData = JSON.parse(readRes.content[0].text);
    assert.equal(readData.models.length, 4);
    assert.equal(readData.enabled, false);

    const saveRes = await server.callTool("cowork_app_memory_config", {
      action: "save",
      enabled: true,
      primaryModel: "cpr/gpt-6.1-sol-fast",
      fallbackModel: "anthropic_local/claude-haiku-4-5",
    });
    assert.equal(saveRes.isError, undefined);
    const saveData = JSON.parse(saveRes.content[0].text);
    assert.equal(saveData.ok, true);
    assert.equal(saveData.state.primaryModel, "cpr/gpt-6.1-sol-fast");
    assert.equal(saveData.state.fallbackModel, "anthropic_local/claude-haiku-4-5");
  });
});

test("PI-Desktop local and SSH direct-TCP panel IPC read and save memory models safely", { skip: process.platform === "win32" }, async () => {
  await withIsolatedAgentEnv(async ({ root, agentDir }) => {
    seedModels(agentDir);
    const repo = join(root, "repo");
    const dataDir = join(root, "plugin-data");
    mkdirSync(dataDir, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "config", "--local", "pi-cowork.enabled", "true"]);
    execFileSync("git", ["-C", repo, "-c", "user.email=pi@example.invalid", "-c", "user.name=Pi", "commit", "--allow-empty", "-m", "init"]);

    // 1. Local workspace IPC (works even before channel creation)
    globalThis.pi = {
      workspace: { get: async () => ({ path: repo, name: "repo" }) },
      plugin: { getDataPath: async () => dataDir },
      session: { getActive: async () => ({ sessionId: "local-chat", projectPath: repo }) },
    };
    try {
      const snap = await plugin.onPanelInvoke("cowork.board.snapshot");
      assert.ok(snap.context);
      const readState = await plugin.onPanelInvoke("cowork.board.memoryConfig", {
        context: snap.context,
        operation: { action: "read" },
      });
      assert.equal(readState.models.length, 4);
      const saved = await plugin.onPanelInvoke("cowork.board.memoryConfig", {
        context: snap.context,
        operation: { action: "save", enabled: true, primaryModel: "cpr/gpt-6.1-sol-fast", fallbackModel: null },
      });
      assert.equal(saved.ok, true);
      assert.equal(saved.state.primaryModel, "cpr/gpt-6.1-sol-fast");
    } finally {
      delete globalThis.pi;
    }

    // 2. Remote SSH bound session over loopback TCP
    const service = await startDesktopSshService(repo);
    const store = new HandoffStore(resolveChannel(repo).rootDir);
    resolveSideIdentity({ board: store, cwd: repo, sessionId: "agy:worker", defaultName: "Worker" });
    try {
      const workspace = { path: "remote-project:mem", name: "repo", remote: { path: repo } };
      let activeSession = "ssh-chat-1";
      globalThis.pi = {
        workspace: { get: async () => workspace },
        plugin: { getDataPath: async () => dataDir },
        session: { getActive: async () => ({ sessionId: activeSession, projectPath: workspace.path }) },
        fs: {
          readPreview: async () => ({
            kind: "text",
            size: 4096,
            content: serializeBoard({
              ...readBoard(repo, ""),
              interactive: true,
              manageSides: true,
              manageBranches: true,
              rpc: service.rpc,
              branchPreviews: service.branchPreviews(),
            }),
          }),
        },
      };

      // Unbound SSH session must be rejected
      const unboundSnap = await plugin.onPanelInvoke("cowork.board.snapshot");
      assert.equal(unboundSnap.selfId, undefined);
      await assert.rejects(
        plugin.onPanelInvoke("cowork.board.memoryConfig", { context: unboundSnap.context, operation: { action: "read" } }),
        /请先绑定/,
      );

      // Bind SSH session via direct TCP
      const bound = await plugin.onPanelInvoke("cowork.board.bind", { name: "Desktop-SSH" });
      assert.equal(bound.ok, true);

      // Bound SSH session can read & save memory models over direct loopback TCP
      const boundSnap = await plugin.onPanelInvoke("cowork.board.snapshot");
      assert.ok(boundSnap.selfId);
      const sshRead = await plugin.onPanelInvoke("cowork.board.memoryConfig", {
        context: boundSnap.context,
        operation: { action: "read" },
      });
      assert.equal(sshRead.primaryModel, "cpr/gpt-6.1-sol-fast");

      const sshSaved = await plugin.onPanelInvoke("cowork.board.memoryConfig", {
        context: boundSnap.context,
        operation: { action: "save", enabled: true, primaryModel: "anthropic_local/claude-haiku-4-5", fallbackModel: "cpr/gpt-6.1-sol-fast" },
      });
      assert.equal(sshSaved.ok, true);
      assert.equal(sshSaved.state.primaryModel, "anthropic_local/claude-haiku-4-5");
      assert.equal(sshSaved.state.fallbackModel, "cpr/gpt-6.1-sol-fast");

      // Unbound stranger session key cannot invoke cowork_desktop_memory_config over RPC
      activeSession = "stranger-chat";
      const strangerKey = ssh.sessionKey(dataDir, repo, activeSession, true);
      const strangerTicket = ssh.requestTicket(
        strangerKey,
        repo,
        "cowork_desktop_memory_config",
        { action: "read" },
        { serviceId: service.rpc.id },
      );
      const res = await ssh.callRemoteRpc(service.rpc, strangerTicket);
      assert.equal(res.ok, false);
      assert.match(String(res.error), /未绑定|bound|Desktop SSH/i);
    } finally {
      delete globalThis.pi;
      store.close();
      await service.close();
    }
  });
});

test("Pi CLI showMemoryModels supports non-TUI JSON output and interactive TUI selection", async () => {
  await withIsolatedAgentEnv(async ({ agentDir }) => {
    seedModels(agentDir);

    // 1. Non-TUI mode
    const notes: string[] = [];
    await showMemoryModels({
      mode: "rpc",
      ui: { notify: (msg: string) => notes.push(msg) },
    } as any);
    assert.equal(notes.length, 1);
    assert.equal(JSON.parse(notes[0]).models.length, 4);

    // 2. Interactive TUI mode
    let renderedFrames: string[][] = [];
    const tui = { terminal: { rows: 30, cols: 100 }, requestRender: () => {} };
    const theme = { fg: (_k: string, s: string) => s };
    await showMemoryModels({
      mode: "tui",
      ui: {
        custom: async (factory: any) => {
          let closed = false;
          const component = factory(tui, theme, {}, () => { closed = true; });
          component.focused = true;
          renderedFrames.push(component.render(100));
          // Row 0 is cpr/gpt-6.1-sol-fast (Pi default, supported): press '1' -> primary
          component.handleInput("1");
          assert.equal(readMemoryModelUiState().primaryModel, "cpr/gpt-6.1-sol-fast");
          assert.equal(readMemoryModelUiState().enabled, true);

          // Move down to row 1 (anthropic_local/claude-haiku-4-5): press '2' -> fallback
          component.handleInput("\x1b[B");
          component.handleInput("2");
          assert.equal(readMemoryModelUiState().fallbackModel, "anthropic_local/claude-haiku-4-5");

          // Move down to row 2 (unsupported model): press '1' -> rejected, primary unchanged
          component.handleInput("\x1b[B");
          component.handleInput("1");
          assert.equal(readMemoryModelUiState().primaryModel, "cpr/gpt-6.1-sol-fast");
          renderedFrames.push(component.render(100));
          assert.match(renderedFrames.at(-1)!.join("\n"), /不可用/);

          // Press 'c' -> clear fallback; press 'e' -> pause compression
          component.handleInput("c");
          assert.equal(readMemoryModelUiState().fallbackModel, null);
          component.handleInput("e");
          assert.equal(readMemoryModelUiState().enabled, false);

          // Escape closes panel
          component.handleInput("\x1b");
          assert.equal(closed, true);
          assert.ok(Key.escape);
        },
      },
    } as any);
  });
});
