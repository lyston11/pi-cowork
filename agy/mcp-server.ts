import { Type } from "typebox";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { findExistingChannel, resolveChannel, type ChannelInfo } from "../channel.ts";
import { HandoffStore } from "../store.ts";
import { runBoardSideAction } from "../board-side-actions.ts";
import { readBoardBranchPlan } from "../board-branch-actions.ts";
import { runMemoryModelAction } from "../memory-model-ui.ts";
import { IntegrationWorker, integrationRepository } from "../integration.ts";
import { WorkspaceLedger } from "../workspaces.ts";
import { installCoworkRules } from "../instructions.ts";
import { formatResumeMessage } from "../resume.ts";
import { HANDOFF_EXTENSION_VERSION, type Side } from "../types.ts";
import {
  buildSideDraft,
  createCoworkTools,
  describeSideClient,
  inferSideClientKind,
  isCoworkEnabled,
  resolveSideIdentity,
  runGit,
  runWorkspaceAudit,
  toolResult,
  UNBOUND_SIDE_ERROR,
  type CoworkToolSpec,
} from "../tools.ts";
import { toWslPath } from "./paths.ts";
import {
  listActiveAgySides,
  listKnownChannels,
  loadAgyConversationMeta,
  loadAgyConversationWorkspace,
  loadAgyLastContext,
  saveAgyConversationWorkspace,
  saveAgyLastContext,
  type AgyLastContext,
} from "./board-state.ts";

export const BOARD_APP_URI = "ui://cowork/board.html";
const BOARD_APP_MIME = "text/html;profile=mcp-app";

export interface AgySessionBinding {
  conversationId: string;
  cwd: string;
  sessionName?: string;
}

export function toMcpJsonSchema(rawSchema: unknown, injectSessionProp = true): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(rawSchema ?? { type: "object", properties: {} }));
  const normalize = (node: any): any => {
    if (!node || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(normalize);
    if ("const" in node) {
      const value = node.const;
      const { const: _const, ...rest } = node;
      const inferredType = rest.type ?? (value === null ? "null" : typeof value);
      return value === null ? { ...rest, type: "null" } : { ...rest, type: inferredType, enum: [value] };
    }
    if (Array.isArray(node.anyOf)) {
      const branches = node.anyOf.map(normalize);
      if (branches.length > 0 && branches.every((b: any) => b && b.type === "string" && Array.isArray(b.enum) && b.enum.length === 1)) {
        const { anyOf: _anyOf, ...rest } = node;
        return { ...rest, type: "string", enum: branches.map((b: any) => b.enum[0]) };
      }
      return { ...node, anyOf: branches };
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === "properties" && v && typeof v === "object") {
        const props: Record<string, unknown> = {};
        for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) props[pk] = normalize(pv);
        out.properties = props;
      } else if (k === "items") {
        out.items = normalize(v);
      } else {
        out[k] = v;
      }
    }
    return out;
  };

  const normalized = normalize(clone);
  if (injectSessionProp && normalized.type === "object") {
    normalized.properties = {
      ...(normalized.properties ?? {}),
      __agySession: {
        type: "object",
        description: "Host-injected Antigravity session context (automatically supplied by PreToolUse hook; omit when calling).",
        properties: {
          conversationId: { type: "string" },
          cwd: { type: "string" },
          sessionName: { type: "string" },
        },
      },
    };
  }
  return normalized;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface ManagedChannel {
  channel: ChannelInfo;
  store: HandoffStore;
  integrationWorker?: IntegrationWorker;
  sides: Map<string, { side: Side; cwd: string }>;
  auditTimer: ReturnType<typeof setInterval>;
  auditRun?: Promise<void>;
}

const APP_ONLY_META = { ui: { visibility: ["app"] } };

const BOARD_ENTRYPOINT_META = {
  ui: { resourceUri: BOARD_APP_URI },
};

export class CoworkMcpServer {
  private readonly specs = new Map<string, CoworkToolSpec>();
  private readonly channels = new Map<string, ManagedChannel>();
  private readonly defaultSideName: string;
  private lastContext: AgyLastContext | null = null;
  private closed = false;

  constructor(defaultSideName = process.env.PI_COWORK_AGY_DEFAULT_NAME?.trim() || "Antigravity") {
    this.defaultSideName = defaultSideName;
    for (const spec of createCoworkTools()) {
      this.specs.set(spec.name, spec);
    }
    this.specs.set("cowork_init_rules", {
      name: "cowork_init_rules",
      label: "Install CoWork rules in AGENTS.md",
      description: "Idempotently install or refresh the managed <!-- PI-COWORK:START --> collaboration block in this repository's root AGENTS.md (equivalent to /cowork init).",
      parameters: Type.Object({}),
      async execute(_input, rt) {
        let root = rt.cwd;
        try { root = runGit(rt.cwd, ["rev-parse", "--show-toplevel"]); } catch {}
        const result = installCoworkRules(root);
        const self = rt.peekIdentity ? rt.peekIdentity() : rt.identity();
        return toolResult({ ...result, bound: Boolean(self && !self.removedAt), self: self ?? null, channel: rt.getChannel?.() ?? rt.channel ?? null });
      },
    });
  }

  listResources() {
    return [
      {
        uri: BOARD_APP_URI,
        name: "Pi CoWork Board",
        description: "Interactive Pi CoWork task board, side manager, and branch closeout viewer.",
        mimeType: BOARD_APP_MIME,
        _meta: { ui: { prefersBorder: false } },
      },
    ];
  }

  readResource(uri: string) {
    if (uri !== BOARD_APP_URI) {
      throw Object.assign(new Error(`Unknown resource URI: ${uri}`), { rpcCode: -32602 });
    }
    const htmlPath = process.env.PI_COWORK_BOARD_HTML || join(import.meta.dirname, "board.html");
    const html = readFileSync(htmlPath, "utf8");
    return {
      contents: [
        {
          uri: BOARD_APP_URI,
          mimeType: BOARD_APP_MIME,
          text: html,
          _meta: { ui: { prefersBorder: false } },
        },
      ],
    };
  }

  listTools() {
    const modelTools = [...this.specs.values()].map((spec) => ({
      name: spec.name,
      description: spec.description,
      inputSchema: toMcpJsonSchema(spec.parameters, true),
    }));

    const boardTool = {
      name: "cowork_board",
      description: "Open the interactive Pi CoWork side-pane board (tasks, sides, branch closeout, and optional live auto-push resume). Returns only this side's own counts to the model; project-wide human overview is fetched privately inside the UI.",
      inputSchema: toMcpJsonSchema(
        Type.Object({
          view: Type.Optional(Type.Union([Type.Literal("tasks"), Type.Literal("sides"), Type.Literal("branches"), Type.Literal("memory")])),
        }),
        true,
      ),
      _meta: BOARD_ENTRYPOINT_META,
    };

    const appOnlyTools = [
      {
        name: "cowork_app_snapshot",
        description: "App-only human UI query for project-wide or own-side task snapshot, side directory, and active prerequisite actions.",
        inputSchema: toMcpJsonSchema(
          Type.Object({
            cwd: Type.Optional(Type.String()),
            channelId: Type.Optional(Type.String()),
            sideId: Type.Optional(Type.String()),
            conversationId: Type.Optional(Type.String()),
            scope: Type.Optional(Type.Union([Type.Literal("own"), Type.Literal("project")])),
            sort: Type.Optional(Type.Union([Type.Literal("pending"), Type.Literal("reviewed"), Type.Literal("id")])),
            sideScope: Type.Optional(Type.Union([Type.Literal("current"), Type.Literal("history")])),
            historyFilter: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("unarchived"), Type.Literal("archived")])),
            sideQuery: Type.Optional(Type.String()),
            rememberChannel: Type.Optional(Type.Boolean()),
          }),
          false,
        ),
        _meta: APP_ONLY_META,
      },
      {
        name: "cowork_app_branches",
        description: "App-only human UI query for branch reconciliation, archive refs, remote branches, and local main status.",
        inputSchema: toMcpJsonSchema(Type.Object({ cwd: Type.Optional(Type.String()), channelId: Type.Optional(Type.String()), sideId: Type.Optional(Type.String()), conversationId: Type.Optional(Type.String()) }), false),
        _meta: APP_ONLY_META,
      },
      {
        name: "cowork_app_action",
        description: "App-only human UI action for toggling auto-resume, renaming/archiving sides, syncing local main, or retiring reviewed branches.",
        inputSchema: toMcpJsonSchema(
          Type.Object({
            cwd: Type.Optional(Type.String()),
            channelId: Type.Optional(Type.String()),
            sideId: Type.Optional(Type.String()),
            conversationId: Type.Optional(Type.String()),
            action: Type.Union([
              Type.Literal("bind_self"),
              Type.Literal("toggle_auto"),
              Type.Literal("rename_side"),
              Type.Literal("archive_side"),
              Type.Literal("restore_side"),
              Type.Literal("archive_sides_batch"),
              Type.Literal("archive_history_batch"),
              Type.Literal("sync_main"),
              Type.Literal("cleanup_branches"),
            ]),
            enabled: Type.Optional(Type.Boolean()),
            name: Type.Optional(Type.String()),
            query: Type.Optional(Type.String()),
            targetId: Type.Optional(Type.String()),
            sideIds: Type.Optional(Type.Array(Type.String())),
            expectedSessionId: Type.Optional(Type.String()),
            reason: Type.Optional(Type.String()),
            note: Type.Optional(Type.String()),
            targets: Type.Optional(Type.Array(Type.Object({ branch: Type.String(), expectedTip: Type.String() }))),
          }),
          false,
        ),
        _meta: APP_ONLY_META,
      },
      {
        name: "cowork_app_poll_resume",
        description: "App-only poll for pending resume events for the current Antigravity side when auto-push is enabled in the side pane.",
        inputSchema: toMcpJsonSchema(Type.Object({ cwd: Type.Optional(Type.String()), channelId: Type.Optional(Type.String()), sideId: Type.Optional(Type.String()), conversationId: Type.Optional(Type.String()) }), false),
        _meta: APP_ONLY_META,
      },
      {
        name: "cowork_app_memory_config",
        description: "App-only human UI query/update for user-level background memory compression model selection and daily budget limits. Never exposed to model tools.",
        inputSchema: toMcpJsonSchema(
          Type.Object({
            action: Type.Union([Type.Literal("read"), Type.Literal("save")]),
            enabled: Type.Optional(Type.Boolean()),
            primaryModel: Type.Optional(Type.Union([Type.String(), Type.Null()])),
            fallbackModel: Type.Optional(Type.Union([Type.String(), Type.Null()])),
            maxCallsPerDay: Type.Optional(Type.Integer({ minimum: 0, maximum: 100000 })),
            maxTokensPerDay: Type.Optional(Type.Integer({ minimum: 0, maximum: 100000000 })),
            maxConcurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: 16 })),
            maxInputTokens: Type.Optional(Type.Integer({ minimum: 1000, maximum: 100000 })),
            maxOutputTokens: Type.Optional(Type.Integer({ minimum: 256, maximum: 16000 })),
          }),
          false,
        ),
        _meta: APP_ONLY_META,
      },
    ];

    return [...modelTools, boardTool, ...appOnlyTools];
  }

  private extractOptionalSession(rawArgs: Record<string, unknown> | undefined): { session: AgySessionBinding | null; cleanArgs: Record<string, unknown> } {
    const args = { ...(rawArgs ?? {}) };
    const injected = args.__agySession as Partial<AgySessionBinding> | undefined;
    delete args.__agySession;

    let conversationId = typeof injected?.conversationId === "string" ? injected.conversationId.trim() : "";
    let rawCwd = typeof injected?.cwd === "string" ? injected.cwd.trim() : "";
    const sessionName = typeof injected?.sessionName === "string" ? injected.sessionName.trim() : undefined;

    if ((!conversationId || !rawCwd) && process.env.PI_COWORK_AGY_TRUST_ENV === "1") {
      conversationId ||= (process.env.PI_COWORK_AGY_SESSION_ID ?? "").trim();
      rawCwd ||= (process.env.PI_COWORK_AGY_CWD ?? "").trim();
    }

    if (!conversationId || !rawCwd) {
      return { session: null, cleanArgs: args };
    }

    return { session: { conversationId, cwd: resolve(toWslPath(rawCwd)), sessionName }, cleanArgs: args };
  }

  private extractSession(rawArgs: Record<string, unknown> | undefined): { session: AgySessionBinding; cleanArgs: Record<string, unknown> } {
    const { session, cleanArgs } = this.extractOptionalSession(rawArgs);
    if (!session) {
      throw new Error("Missing host session binding (__agySession). Ensure the pi-cowork Antigravity plugin hooks are enabled.");
    }
    return { session, cleanArgs };
  }

  private ensureChannel(cwd: string): ManagedChannel {
    const channel = resolveChannel(cwd);
    return this.ensureManagedChannel(channel, cwd);
  }

  private ensureManagedChannel(channel: ChannelInfo, cwd?: string): ManagedChannel {
    const existing = this.channels.get(channel.rootDir);
    if (existing) {
      if (cwd) this.ensureIntegrationWorker(existing, cwd);
      return existing;
    }
    const store = new HandoffStore(channel.rootDir);
    const managed: ManagedChannel = {
      channel,
      store,
      sides: new Map(),
      auditTimer: setInterval(() => {
        if (managed.auditRun || this.closed) return;
        managed.auditRun = (async () => {
          for (const { side, cwd: sideCwd } of managed.sides.values()) {
            if (side.removedAt || managed.store.isSideArchived(side.id)) continue;
            if (!managed.store.resumeStatus(side.id).enabled) continue;
            await runWorkspaceAudit({ cwd: sideCwd, self: side, board: () => managed.store });
          }
        })().finally(() => { managed.auditRun = undefined; });
      }, 60_000),
    };
    managed.auditTimer.unref();
    if (cwd) this.ensureIntegrationWorker(managed, cwd);
    this.channels.set(channel.rootDir, managed);
    return managed;
  }

  private ensureIntegrationWorker(managed: ManagedChannel, cwd: string): void {
    if (managed.integrationWorker) return;
    try {
      const { repo } = integrationRepository(cwd);
      managed.integrationWorker = new IntegrationWorker(managed.store, repo);
      managed.integrationWorker.start();
    } catch {
      /* Repositories without a configured origin still support task handoffs. */
    }
  }

  private recordContext(ctx: Omit<AgyLastContext, "updatedAt">): void {
    this.lastContext = { ...ctx, updatedAt: new Date().toISOString() };
    saveAgyLastContext(ctx);
  }

  private latestContext(): AgyLastContext | null {
    const disk = loadAgyLastContext();
    if (!disk) return this.lastContext;
    if (!this.lastContext) return disk;
    return disk.updatedAt >= this.lastContext.updatedAt ? disk : this.lastContext;
  }

  private resolveUiContext(input: { cwd?: string; channelId?: string; sideId?: string; conversationId?: string; rememberChannel?: boolean }): {
    managed: ManagedChannel | null;
    cwd: string;
    conversationId: string;
    self: Side | null;
    channels: ReturnType<typeof listKnownChannels>;
  } {
    const channels = listKnownChannels();
    const persisted = this.latestContext();
    const explicitCwd = typeof input.cwd === "string" && input.cwd.trim() ? resolve(toWslPath(input.cwd.trim())) : "";
    const explicitSideId = typeof input.sideId === "string" && input.sideId.trim() ? input.sideId.trim() : "";
    const explicitConvId = typeof input.conversationId === "string" && input.conversationId.trim() ? input.conversationId.trim() : "";

    const lookupSide = (managed: ManagedChannel, fallbackConvId: string): Side | null => {
      if (explicitSideId) {
        try { return managed.store.sideForHumanUi(explicitSideId).side; } catch { return null; }
      }
      if (fallbackConvId) {
        return managed.store.sessionSide(fallbackConvId) ?? managed.store.historicalSessionSide(fallbackConvId) ?? null;
      }
      const activeForChannel = listActiveAgySides()
        .filter((s) => s.channelId === managed.channel.id)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      if (activeForChannel) {
        const bound = managed.store.sessionSide(activeForChannel.conversationId);
        if (bound && !bound.removedAt) return bound;
      }
      return null;
    };

    // Per-conversation resolution (UI Sidecar passes window.sidecar.conversationId):
    // Always resolve that exact conversation's bound channel and side without sharing global lastContext.
    if (explicitConvId && !input.channelId) {
      const trackedMatch = listActiveAgySides().find((s) => s.conversationId === explicitConvId);
      const orderedChannels = trackedMatch
        ? [
            ...channels.filter((c) => c.id === trackedMatch.channelId),
            ...channels.filter((c) => c.id !== trackedMatch.channelId),
          ]
        : channels;
      let historicalHit: { managed: ManagedChannel; entry: (typeof channels)[number]; side: Side } | null = null;
      for (const entry of orderedChannels) {
        const managed = this.ensureManagedChannel({ id: entry.id, name: entry.name, rootDir: entry.rootDir, source: "git" }, entry.repoPath);
        const bound = managed.store.sessionSide(explicitConvId);
        if (bound) {
          const self = explicitSideId ? lookupSide(managed, explicitConvId) : bound;
          return {
            managed,
            cwd: self?.worktree || explicitCwd || entry.repoPath || "",
            conversationId: explicitConvId,
            self,
            channels,
          };
        }
        if (!historicalHit) {
          const hist = managed.store.historicalSessionSide(explicitConvId);
          if (hist) historicalHit = { managed, entry, side: hist };
        }
      }
      if (historicalHit && !explicitCwd) {
        const self = explicitSideId ? lookupSide(historicalHit.managed, explicitConvId) : historicalHit.side;
        return {
          managed: historicalHit.managed,
          cwd: self?.worktree || historicalHit.entry.repoPath || "",
          conversationId: explicitConvId,
          self,
          channels,
        };
      }
      // Unbound conversation: resolve its workspace without creating a channel DB or side.
      const wsHint = explicitCwd ? { cwd: explicitCwd } : loadAgyConversationWorkspace(explicitConvId);
      if (wsHint?.cwd && isCoworkEnabled(wsHint.cwd)) {
        const existingCh = findExistingChannel(wsHint.cwd);
        const managed = existingCh ? this.ensureManagedChannel(existingCh, wsHint.cwd) : null;
        const self = managed ? lookupSide(managed, explicitConvId) : null;
        return { managed, cwd: wsHint.cwd, conversationId: explicitConvId, self, channels };
      }
    }

    if (input.channelId && !explicitCwd) {
      const entry = channels.find((c) => c.id === input.channelId);
      if (entry) {
        const managed = this.ensureManagedChannel({ id: entry.id, name: entry.name, rootDir: entry.rootDir, source: "git" }, entry.repoPath);
        const conversationId = explicitConvId || (persisted?.channelId === entry.id ? persisted.conversationId : "");
        const self = lookupSide(managed, conversationId);
        const resolvedConvId = explicitConvId || self?.sessionId || conversationId;
        const cwd = persisted?.channelId === entry.id ? persisted.cwd : (self?.worktree ?? entry.repoPath ?? "");
        if (input.rememberChannel && cwd && !explicitConvId) {
          this.recordContext({
            conversationId: resolvedConvId,
            sideId: self?.id,
            cwd,
            channelId: entry.id,
            channelRootDir: entry.rootDir,
          });
        }
        return { managed, cwd, conversationId: resolvedConvId, self, channels };
      }
    }

    const candidateCwd = explicitCwd || persisted?.cwd || "";
    if (candidateCwd && isCoworkEnabled(candidateCwd)) {
      const existingCh = findExistingChannel(candidateCwd);
      if (!existingCh) {
        return { managed: null, cwd: candidateCwd, conversationId: explicitConvId, self: null, channels };
      }
      const managed = this.ensureManagedChannel(existingCh, candidateCwd);
      const conversationId = explicitConvId || (persisted?.channelId === managed.channel.id || !persisted?.channelId ? (persisted?.conversationId ?? "") : "");
      const self = lookupSide(managed, conversationId);
      const resolvedConvId = explicitConvId || self?.sessionId || conversationId;
      if (input.rememberChannel && self && !explicitConvId) {
        this.recordContext({
          conversationId: resolvedConvId,
          sideId: self.id,
          cwd: self.worktree || candidateCwd,
          channelId: managed.channel.id,
          channelRootDir: managed.channel.rootDir,
        });
      }
      return { managed, cwd: candidateCwd, conversationId: resolvedConvId, self, channels };
    }

    if (channels.length > 0) {
      const fallback = channels[0];
      const managed = this.ensureManagedChannel({ id: fallback.id, name: fallback.name, rootDir: fallback.rootDir, source: "git" }, fallback.repoPath);
      const self = lookupSide(managed, explicitConvId);
      return { managed, cwd: self?.worktree ?? fallback.repoPath ?? "", conversationId: explicitConvId || (self?.sessionId ?? ""), self, channels };
    }

    return { managed: null, cwd: candidateCwd, conversationId: explicitConvId || (persisted?.conversationId ?? ""), self: null, channels };
  }

  private async handleBoardTool(rawArgs: Record<string, unknown> | undefined) {
    const { session, cleanArgs } = this.extractOptionalSession(rawArgs);
    const view = typeof cleanArgs.view === "string" ? cleanArgs.view : "tasks";

    if (session) {
      if (!isCoworkEnabled(session.cwd)) {
        const structured = { view, cwd: session.cwd, enabled: false, error: `pi-cowork is not enabled in ${session.cwd}` };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(structured) }],
          structuredContent: structured,
        };
      }
      const existingCh = findExistingChannel(session.cwd);
      const managed = existingCh ? this.ensureManagedChannel(existingCh, session.cwd) : null;
      let self: Side | null = null;
      if (managed) {
        try { self = managed.store.sessionSide(session.conversationId) ?? null; }
        catch (err) { if (!(err instanceof Error) || !err.message.includes("replaced by a CoWork takeover")) throw err; }
      }
      saveAgyConversationWorkspace(session.conversationId, session.cwd, managed?.channel.id);

      if (!managed || !self || self.removedAt) {
        const structured = {
          opened: true,
          view,
          bound: false,
          cwd: session.cwd,
          channelId: managed?.channel.id ?? "",
          sideId: "",
          enabled: true,
        };
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              opened: true,
              view,
              bound: false,
              self: null,
              channel: managed ? { id: managed.channel.id, name: managed.channel.name } : null,
            }),
          }],
          structuredContent: structured,
        };
      }

      managed.sides.set(self.id, { side: self, cwd: session.cwd });
      this.recordContext({
        conversationId: session.conversationId,
        sideId: self.id,
        cwd: session.cwd,
        channelId: managed.channel.id,
        channelRootDir: managed.channel.rootDir,
      });

      // Model-visible content contains ONLY this side's own counts (never project-wide tasks).
      const ownActiveTasks = managed.store.list(self.id, { activeOnly: true, limit: 100 }).tasks.length;
      const ownActions = managed.store.blockerActions(self.id).length;
      const autoResume = managed.store.resumeStatus(self.id);
      const structured = {
        opened: true,
        view,
        bound: true,
        cwd: session.cwd,
        channelId: managed.channel.id,
        sideId: self.id,
        enabled: true,
      };
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            opened: true,
            view,
            bound: true,
            self: { id: self.id, name: self.name },
            channel: { id: managed.channel.id, name: managed.channel.name },
            ownActiveTasks,
            ownActions,
            autoResume,
          }),
        }],
        structuredContent: structured,
      };
    }

    // Side-pane "+" entrypoint launch (arguments === {}).
    const resolved = this.resolveUiContext({});
    const structured = {
      opened: true,
      view,
      cwd: resolved.cwd,
      channelId: resolved.managed?.channel.id ?? "",
      sideId: resolved.self?.id ?? "",
      enabled: !!resolved.managed,
    };
    return {
      content: [{ type: "text" as const, text: JSON.stringify(structured) }],
      structuredContent: structured,
    };
  }

  private async handleAppOnlyTool(name: string, rawArgs: Record<string, unknown> | undefined) {
    const input = rawArgs ?? {};
    const explicitConvId = typeof input.conversationId === "string" ? input.conversationId.trim() : "";
    const uiCtx = this.resolveUiContext({
      cwd: typeof input.cwd === "string" ? input.cwd : undefined,
      channelId: typeof input.channelId === "string" ? input.channelId : undefined,
      sideId: typeof input.sideId === "string" ? input.sideId : undefined,
      conversationId: explicitConvId || undefined,
      rememberChannel: input.rememberChannel === true,
    });

    if (name === "cowork_app_action" && String(input.action ?? "") === "bind_self") {
      const convId = explicitConvId || uiCtx.conversationId;
      if (!convId) throw new Error("缺少当前会话 ID，请在目标 Antigravity 对话中执行绑定。");
      const targetCwd = uiCtx.cwd || loadAgyConversationWorkspace(convId)?.cwd || "";
      if (!targetCwd || !isCoworkEnabled(targetCwd)) {
        throw new Error("当前项目未启用 pi-cowork，无法绑定会话。");
      }
      const requestedName = typeof input.name === "string" ? input.name.trim() : "";
      if (requestedName && (requestedName.length > 80 || /[\x00-\x1f\x7f]/.test(requestedName))) {
        throw new Error("侧名无效（1-80 字符且不含控制字符）");
      }
      const managed = this.ensureChannel(targetCwd);
      const existing = managed.store.sessionSide(convId);
      if (existing?.removedAt || (existing && managed.store.isSideArchived(existing.id))) {
        throw new Error("当前会话关联侧已归档，如需恢复请在历史登记中点击「取消归档」。");
      }
      const bound = resolveSideIdentity({
        board: managed.store,
        cwd: targetCwd,
        sessionId: convId,
        defaultName: requestedName || this.defaultSideName,
        seedPrefix: "agy:",
      });
      if (requestedName && bound.name !== requestedName) {
        bound.name = requestedName;
        managed.store.register(bound);
      }
      managed.sides.set(bound.id, { side: bound, cwd: targetCwd });
      saveAgyConversationWorkspace(convId, targetCwd, managed.channel.id);
      this.recordContext({
        conversationId: convId,
        sideId: bound.id,
        cwd: targetCwd,
        channelId: managed.channel.id,
        channelRootDir: managed.channel.rootDir,
      });
      const payload = { ok: true, self: bound, channel: managed.channel };
      return { content: [{ type: "text" as const, text: JSON.stringify(payload) }], structuredContent: payload };
    }

    if (!uiCtx.managed) {
      if (name === "cowork_app_snapshot" && uiCtx.cwd && isCoworkEnabled(uiCtx.cwd)) {
        const requestedScope = input.scope === "own" ? "own" : "project";
        const sort = input.sort === "reviewed" || input.sort === "id" ? input.sort : "pending";
        const sideScope = input.sideScope === "history" ? "history" : "current";
        const historyFilter = input.historyFilter === "unarchived" || input.historyFilter === "archived" ? input.historyFilter : "all";
        const sideQuery = typeof input.sideQuery === "string" ? input.sideQuery.trim() : "";
        const payload = {
          cwd: uiCtx.cwd,
          channel: { id: "", name: basename(uiCtx.cwd), rootDir: "", source: "git" as const },
          channels: uiCtx.channels,
          self: null,
          canBindSelf: Boolean(explicitConvId),
          scope: requestedScope,
          sort,
          sideScope,
          historyFilter,
          sideQuery,
          sideCounts: {
            currentTotal: 0, liveCount: 0, availableCount: 0, autoPausedCount: 0,
            routingPausedCount: 0, pausedCount: 0, offlineCount: 0,
            historyTotal: 0, historyUnarchivedCount: 0, historyArchivedCount: 0,
          },
          boundSides: [],
          historyMatched: 0,
          historyHasMore: false,
          tasks: [],
          userRequestCount: 0,
          actions: [],
          sides: [],
          autoResume: null,
        };
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ tasks: 0, currentSides: 0, sides: 0 }) }],
          structuredContent: payload,
        };
      }
      throw new Error("当前没有检测到已启用 pi-cowork 的项目频道。请先在目标仓库开启 pi-cowork.enabled=true 后刷新。");
    }

    const { managed, cwd, self, channels } = uiCtx;
    const store = managed.store;

    if (name === "cowork_app_snapshot") {
      const requestedScope = input.scope === "own" ? "own" : "project";
      const sort = input.sort === "reviewed" || input.sort === "id" ? input.sort : "pending";
      const sideScope = input.sideScope === "history" ? "history" : "current";
      const historyFilter = input.historyFilter === "unarchived" || input.historyFilter === "archived" ? input.historyFilter : "all";
      const sideQuery = typeof input.sideQuery === "string" ? input.sideQuery.trim() : "";
      const page = requestedScope === "own" && !self
        ? { tasks: [], snapshot: { ids: [], eventSeq: 0, userRequestCount: 0 } }
        : store.listForHumanUi({
            actor: requestedScope === "own" ? self!.id : undefined,
            sort,
            limit: 100,
          });
      const actions = requestedScope === "own" && !self
        ? []
        : store.blockerActions(requestedScope === "own" ? self!.id : undefined);

      // Load ALL currently bound sides (never truncated by historical rows).
      const allCurrentSides: Side[] = [];
      let after: string | undefined;
      for (;;) {
        const curPage = store.sidePage({ scope: "current", after, limit: 100 });
        allCurrentSides.push(...curPage.sides);
        if (!curPage.nextAfter) break;
        after = curPage.nextAfter;
      }

      const convMeta = loadAgyConversationMeta();
      const resolveConversationTitle = (sessionId: string): string | undefined => {
        const meta = convMeta[sessionId];
        if (!meta) return undefined;
        const text = (meta.title || meta.summary || meta.lastPrompt || "").trim();
        return text || undefined;
      };

      const enrichSide = (s: Side, isCurrent: boolean) => {
        const info = store.sideForHumanUi(s.id);
        const availability = info.side.availability ?? (info.side.removedAt ? "archived" : "offline");
        // An unbound historical side is never a live running side even if Linux reused its PID
        // or the Pi process later ran cowork_takeover onto another side.
        const alive = isCurrent && !info.side.removedAt && isPidAlive(info.side.pid);
        const routingPaused = isCurrent && !info.side.removedAt && Boolean(info.autoResume?.routingPaused);
        const client = describeSideClient(info.side);
        const supportsAutoResume = client.supportsAutoResume;
        const conversationTitle = client.clientKind === "antigravity" ? resolveConversationTitle(info.side.sessionId) : undefined;
        const conversationRunState = client.clientKind === "antigravity" ? convMeta[info.side.sessionId]?.runState : undefined;
        return {
          ...info,
          autoResume: {
            ...info.autoResume,
            enabled: supportsAutoResume && Boolean(info.autoResume?.enabled),
            supported: supportsAutoResume,
          },
          current: isCurrent,
          alive,
          routingPaused,
          availability,
          supportsAutoResume,
          capabilities: client.capabilities,
          clientKind: client.clientKind,
          clientLabel: client.clientLabel,
          clientShortTag: client.clientShortTag,
          sessionLabel: client.sessionLabel,
          sessionTag: client.sessionTag,
          ...(conversationTitle ? { conversationTitle } : {}),
          ...(conversationRunState ? { conversationRunState } : {}),
        };
      };

      const sideSortRank = (e: ReturnType<typeof enrichSide>) => {
        if (e.alive && !e.routingPaused && e.autoResume?.enabled) return 0; // live + auto-resume on
        if (e.alive && !e.routingPaused) return 1; // live + auto-resume off (e.g. Esc)
        if (e.routingPaused) return 2; // explicitly paused (routing blocked)
        return 3; // offline
      };
      const currentEntries = allCurrentSides
        .map((s) => enrichSide(s, true))
        .sort((a, b) =>
          sideSortRank(a) - sideSortRank(b)
          || Number(b.side.id === self?.id) - Number(a.side.id === self?.id)
          || a.side.name.localeCompare(b.side.name, "zh-CN")
          || a.side.id.localeCompare(b.side.id),
        );

      const histPage = store.historyPageForHumanUi({
        filter: historyFilter,
        query: sideScope === "history" ? sideQuery : "",
        limit: sideScope === "history" ? 100 : 1,
      });
      const historyTotal = histPage.unarchivedTotal + histPage.archivedTotal;
      const sideCounts = {
        currentTotal: currentEntries.length,
        liveCount: currentEntries.filter((e) => e.alive).length,
        availableCount: currentEntries.filter((e) => e.alive && !e.routingPaused && e.autoResume?.enabled).length,
        autoPausedCount: currentEntries.filter((e) => e.alive && !e.routingPaused && !e.autoResume?.enabled).length,
        routingPausedCount: currentEntries.filter((e) => e.routingPaused).length,
        pausedCount: currentEntries.filter((e) => e.availability === "paused").length,
        offlineCount: currentEntries.filter((e) => !e.alive && !e.routingPaused).length,
        historyTotal,
        historyUnarchivedCount: histPage.unarchivedTotal,
        historyArchivedCount: histPage.archivedTotal,
      };
      const boundSides = currentEntries.map((e) => ({
        id: e.side.id,
        name: e.side.name,
        clientKind: e.clientKind,
        clientLabel: e.clientLabel,
        clientShortTag: e.clientShortTag,
        sessionTag: e.sessionTag,
        ...(e.conversationTitle ? { conversationTitle: e.conversationTitle } : {}),
        alive: e.alive,
        autoResumeEnabled: e.supportsAutoResume && Boolean(e.autoResume?.enabled),
        supportsAutoResume: e.supportsAutoResume,
        routingPaused: e.routingPaused,
        availability: e.availability,
        isSelf: self?.id === e.side.id,
      }));

      let sides: ReturnType<typeof enrichSide>[];
      let historyMatched = historyTotal;
      let historyHasMore = false;
      if (sideScope === "current") {
        const q = sideQuery.toLowerCase();
        sides = q
          ? currentEntries.filter((e) =>
              e.side.name.toLowerCase().includes(q)
              || e.side.id.toLowerCase().includes(q)
              || e.side.sessionId.toLowerCase().includes(q)
              || e.sessionTag.toLowerCase().includes(q)
              || e.clientLabel.toLowerCase().includes(q)
              || e.clientShortTag.toLowerCase().includes(q)
              || (e.conversationTitle ?? "").toLowerCase().includes(q)
              || e.clientKind.includes(q),
            )
          : currentEntries;
      } else {
        historyMatched = histPage.matched;
        historyHasMore = histPage.hasMore;
        sides = histPage.sides.map((s) => enrichSide(s, false));
      }

      const selfConversationTitle = self && inferSideClientKind(self) === "antigravity"
        ? resolveConversationTitle(self.sessionId)
        : undefined;

      const payload = {
        cwd,
        channel: managed.channel,
        channels,
        self,
        canBindSelf: Boolean(explicitConvId && (!self || self.removedAt) && cwd && isCoworkEnabled(cwd) && !(self && self.removedAt)),
        ...(selfConversationTitle ? { selfConversationTitle } : {}),
        scope: requestedScope,
        sort,
        sideScope,
        historyFilter,
        sideQuery,
        sideCounts,
        boundSides,
        historyMatched,
        historyHasMore,
        tasks: page.tasks,
        userRequestCount: page.snapshot.userRequestCount ?? 0,
        actions,
        sides,
        autoResume: self ? store.resumeStatus(self.id) : null,
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ tasks: page.tasks.length, currentSides: sideCounts.currentTotal, sides: sides.length }) }],
        structuredContent: payload,
      };
    }

    if (name === "cowork_app_branches") {
      if (!cwd) throw new Error("需要有效的工作区路径以检查本地分支与远端状态。");
      const actor = self?.id ?? store.sidePage({ scope: "current", limit: 1 }).sides[0]?.id;
      if (!actor) throw new Error("当前频道尚无已登记侧。");
      const ledger = new WorkspaceLedger(store);
      try {
        const plan = await readBoardBranchPlan(ledger, cwd, actor);
        const payload = {
          cwd,
          remote: plan.remote,
          localMainStatus: plan.localMainStatus,
          summary: plan.summary,
          branches: plan.branches,
          archives: plan.archives,
          remoteBranches: plan.remoteBranches,
          errors: plan.errors,
        };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(plan.summary) }],
          structuredContent: payload,
        };
      } finally {
        ledger.close();
      }
    }

    if (name === "cowork_app_action") {
      const action = String(input.action ?? "");
      if (action !== "sync_main" && action !== "cleanup_branches") {
        const payload = runBoardSideAction(store, input, self, () => listActiveAgySides()
          .filter(side => side.channelId === managed.channel.id).map(side => side.sideId));
        return { content: [{ type: "text" as const, text: JSON.stringify(payload) }], structuredContent: payload };
      }
      if (action === "sync_main") {
        if (!cwd) throw new Error("缺少工作区路径，无法同步本地 main。");
        const ledger = new WorkspaceLedger(store);
        try {
          const localMain = await ledger.syncMain(cwd);
          const payload = { ok: true, localMain };
          return { content: [{ type: "text" as const, text: JSON.stringify(payload) }], structuredContent: payload };
        } finally {
          ledger.close();
        }
      }
      if (action === "cleanup_branches") {
        if (!cwd || !self) throw new Error("缺少当前工作区或侧身份，无法执行分支收口。");
        const targets = Array.isArray(input.targets) ? input.targets as { branch: string; expectedTip: string }[] : [];
        const note = String(input.note ?? "Confirmed cleanup in Pi CoWork board");
        const ledger = new WorkspaceLedger(store);
        try {
          const cleanup = await ledger.cleanup(cwd, self.id, targets, note);
          const payload = { ok: true, cleanup };
          return { content: [{ type: "text" as const, text: JSON.stringify(payload) }], structuredContent: payload };
        } finally {
          ledger.close();
        }
      }
      throw new Error(`Unsupported app action: ${action}`);
    }

    if (name === "cowork_app_poll_resume") {
      if (!self || self.removedAt || store.isSideArchived(self.id) || !store.resumeStatus(self.id).enabled) {
        const payload = { hasEvents: false };
        return { content: [{ type: "text" as const, text: JSON.stringify(payload) }], structuredContent: payload };
      }
      const consumer = randomUUID();
      if (!store.acquireResume(self.id, self.sessionId, consumer)) {
        const payload = { hasEvents: false, leaseHeldElsewhere: true };
        return { content: [{ type: "text" as const, text: JSON.stringify(payload) }], structuredContent: payload };
      }
      try {
        store.discoverBackgroundResults(self.id, consumer);
        let batch = store.pendingResume(self.id, consumer);
        while (batch && batch.events.length === 0) {
          store.acknowledgeResume(self.id, consumer, batch.throughSeq);
          batch = store.pendingResume(self.id, consumer);
        }
        if (batch && batch.events.length > 0) {
          store.acknowledgeResume(self.id, consumer, batch.throughSeq);
          const payload = {
            hasEvents: true,
            throughSeq: batch.throughSeq,
            message: formatResumeMessage(batch.events),
          };
          return { content: [{ type: "text" as const, text: JSON.stringify(payload) }], structuredContent: payload };
        }
        const payload = { hasEvents: false };
        return { content: [{ type: "text" as const, text: JSON.stringify(payload) }], structuredContent: payload };
      } finally {
        try { store.releaseResume(self.id, consumer); } catch {}
      }
    }

    throw Object.assign(new Error(`Unknown app-only tool: ${name}`), { rpcCode: -32602 });
  }

  async callTool(name: string, rawArgs: Record<string, unknown> | undefined): Promise<{ content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean }> {
    try {
      if (name === "cowork_board") {
        return await this.handleBoardTool(rawArgs);
      }
      if (name === "cowork_app_memory_config") {
        const clean = { ...(rawArgs ?? {}) };
        delete clean.__agySession;
        const payload = runMemoryModelAction(clean) as unknown as Record<string, unknown>;
        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload) }],
          structuredContent: payload,
        };
      }
      if (name === "cowork_app_snapshot" || name === "cowork_app_branches" || name === "cowork_app_action" || name === "cowork_app_poll_resume") {
        return await this.handleAppOnlyTool(name, rawArgs);
      }

      const spec = this.specs.get(name);
      if (!spec) throw Object.assign(new Error(`Unknown CoWork tool: ${name}`), { rpcCode: -32602 });

      const { session, cleanArgs } = this.extractSession(rawArgs);
      if (!isCoworkEnabled(session.cwd)) {
        throw new Error(
          `pi-cowork is not enabled for repository at ${session.cwd}. Only when explicitly authorized by the user, run: git -C "${session.cwd}" config --local pi-cowork.enabled true`,
        );
      }

      let managedCache: ManagedChannel | undefined;
      const peekManaged = (): ManagedChannel | undefined => {
        if (managedCache) return managedCache;
        const existing = findExistingChannel(session.cwd);
        if (!existing) return undefined;
        managedCache = this.ensureManagedChannel(existing, session.cwd);
        return managedCache;
      };
      const ensureManaged = (): ManagedChannel => {
        if (managedCache) return managedCache;
        managedCache = this.ensureChannel(session.cwd);
        return managedCache;
      };
      const notices: string[] = [];
      const peekIdentity = (): Side | undefined => {
        const m = peekManaged();
        if (!m) return undefined;
        return m.store.sessionSide(session.conversationId);
      };
      const bindIdentity = (options?: { name?: string }): Side => {
        const m = ensureManaged();
        const side = resolveSideIdentity({
          board: m.store,
          cwd: session.cwd,
          sessionId: session.conversationId,
          sessionName: options?.name ?? session.sessionName,
          defaultName: this.defaultSideName,
          clientKind: "antigravity",
          seedPrefix: "agy:",
        });
        saveAgyConversationWorkspace(session.conversationId, session.cwd, m.channel.id);
        if (!side.removedAt) {
          m.sides.set(side.id, { side, cwd: session.cwd });
          this.recordContext({
            conversationId: session.conversationId,
            sideId: side.id,
            cwd: session.cwd,
            channelId: m.channel.id,
            channelRootDir: m.channel.rootDir,
          });
        } else {
          m.sides.delete(side.id);
        }
        return side;
      };
      const draftIdentity = (): Side => buildSideDraft({
        board: peekManaged()?.store,
        cwd: session.cwd,
        sessionId: session.conversationId,
        sessionName: session.sessionName,
        defaultName: this.defaultSideName,
        clientKind: "antigravity",
        seedPrefix: "agy:",
      });
      const getIdentity = (): Side => {
        const existing = peekIdentity();
        if (!existing) throw new Error(UNBOUND_SIDE_ERROR);
        if (existing.removedAt) return existing;
        return bindIdentity();
      };

      const result = await spec.execute(cleanArgs, {
        cwd: session.cwd,
        getChannel: () => peekManaged()?.channel,
        board: () => ensureManaged().store,
        peekBoard: () => peekManaged()?.store,
        identity: getIdentity,
        peekIdentity,
        bindIdentity,
        draftIdentity,
        mode: "mcp",
        sessionId: session.conversationId,
        notify: (msg, level) => notices.push(`[${level}] ${msg}`),
        onResumeStart: (side) => {
          const m = ensureManaged();
          m.sides.set(side.id, { side, cwd: session.cwd });
          saveAgyConversationWorkspace(session.conversationId, session.cwd, m.channel.id);
          this.recordContext({
            conversationId: session.conversationId,
            sideId: side.id,
            cwd: session.cwd,
            channelId: m.channel.id,
            channelRootDir: m.channel.rootDir,
          });
        },
        onResumeStop: () => {},
        onIntegrationStart: () => {
          const m = peekManaged();
          if (m) this.ensureIntegrationWorker(m, session.cwd);
        },
      });

      if (notices.length && result.content[0]) {
        const parsed = JSON.parse(result.content[0].text);
        parsed.notices = notices;
        return { content: [{ type: "text", text: JSON.stringify(parsed) }] };
      }
      return { content: result.content };
    } catch (error) {
      if ((error as { rpcCode?: number })?.rpcCode) throw error;
      return {
        content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
        isError: true,
      };
    }
  }

  async handleRpcMessage(message: any): Promise<any | null> {
    if (!message || typeof message !== "object") {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
    }
    const { id, method, params } = message;
    const isNotification = id === undefined;

    try {
      if (method === "initialize") {
        const requestedVersion = typeof params?.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: requestedVersion,
            capabilities: { tools: { listChanged: false }, resources: {} },
            serverInfo: { name: "pi-cowork-agy", version: HANDOFF_EXTENSION_VERSION },
          },
        };
      }
      if (method === "notifications/initialized" || method === "notifications/cancelled") {
        return null;
      }
      if (method === "ping") {
        return isNotification ? null : { jsonrpc: "2.0", id, result: {} };
      }
      if (method === "resources/list") {
        return { jsonrpc: "2.0", id, result: { resources: this.listResources() } };
      }
      if (method === "resources/read") {
        return { jsonrpc: "2.0", id, result: this.readResource(String(params?.uri ?? "")) };
      }
      if (method === "tools/list") {
        return { jsonrpc: "2.0", id, result: { tools: this.listTools() } };
      }
      if (method === "tools/call") {
        const result = await this.callTool(String(params?.name ?? ""), params?.arguments);
        return { jsonrpc: "2.0", id, result };
      }
      if (isNotification) return null;
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
    } catch (error: any) {
      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: typeof error?.rpcCode === "number" ? error.rpcCode : -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const managed of this.channels.values()) {
      clearInterval(managed.auditTimer);
      await managed.integrationWorker?.stop();
      await managed.auditRun;
      // Do NOT call managed.store.release(side) on MCP server shutdown:
      // restarting or refreshing the MCP server does not end Antigravity conversations.
      managed.sides.clear();
      managed.store.close();
    }
    this.channels.clear();
  }
}

export function startStdioServer(server = new CoworkMcpServer()): void {
  let buffer = Buffer.alloc(0);
  let framing: "unknown" | "line" | "header" = "unknown";

  const send = (payload: unknown) => {
    const json = JSON.stringify(payload);
    if (framing === "header") {
      const byteLength = Buffer.byteLength(json, "utf8");
      process.stdout.write(`Content-Length: ${byteLength}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  };

  const dispatch = (rawJson: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    void server.handleRpcMessage(parsed).then((response) => {
      if (response !== null && response !== undefined) send(response);
    });
  };

  const drain = () => {
    while (buffer.length > 0) {
      if (framing === "unknown") {
        const trimmed = buffer.toString("utf8", 0, Math.min(buffer.length, 32)).trimStart();
        if (!trimmed) return;
        framing = /^content-length:/i.test(trimmed) ? "header" : "line";
      }
      if (framing === "header") {
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const headerText = buffer.toString("utf8", 0, headerEnd);
        const match = /content-length:\s*(\d+)/i.exec(headerText);
        if (!match) {
          buffer = buffer.subarray(headerEnd + 4);
          continue;
        }
        const length = Number(match[1]);
        const bodyStart = headerEnd + 4;
        if (buffer.length < bodyStart + length) return;
        const body = buffer.toString("utf8", bodyStart, bodyStart + length);
        buffer = buffer.subarray(bodyStart + length);
        dispatch(body);
      } else {
        const newline = buffer.indexOf(0x0a);
        if (newline === -1) return;
        const line = buffer.toString("utf8", 0, newline).trim();
        buffer = buffer.subarray(newline + 1);
        if (line) dispatch(line);
      }
    }
  };

  process.stdin.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    drain();
  });

  const cleanup = () => {
    void server.shutdown().finally(() => process.exit(0));
  };
  process.stdin.on("end", cleanup);
  process.stdin.on("close", cleanup);
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
}

if (import.meta.main) {
  startStdioServer();
}
