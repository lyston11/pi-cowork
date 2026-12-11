import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface AgyLastContext {
  conversationId: string;
  sideId?: string;
  cwd: string;
  channelId?: string;
  channelRootDir?: string;
  transcriptPath?: string;
  updatedAt: string;
}

export function stateBaseDir(): string {
  return process.env.PI_COWORK_STATE_DIR || join(homedir(), ".pi", "agent", "state", "pi-handoff");
}

function lastContextPath(): string {
  return join(stateBaseDir(), "agy-last-context.json");
}

function injectedSessionsPath(): string {
  return join(stateBaseDir(), "agy-injected-sessions.json");
}

function activeSidesPath(): string {
  return join(stateBaseDir(), "agy-active-sides.json");
}

function sidecarHeartbeatPath(): string {
  return join(stateBaseDir(), "agy-sidecar-heartbeat.json");
}

function conversationMetaPath(): string {
  return join(stateBaseDir(), "agy-conversation-meta.json");
}

function conversationWorkspacesPath(): string {
  return join(stateBaseDir(), "agy-conversation-workspaces.json");
}

export interface AgyConversationWorkspace {
  cwd: string;
  channelId?: string;
  updatedAt: string;
}

export function saveAgyConversationWorkspace(conversationId: string, cwd: string, channelId?: string): void {
  try {
    const id = (conversationId ?? "").trim();
    const dirPath = (cwd ?? "").trim();
    if (!id || !dirPath) return;
    const dir = stateBaseDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = conversationWorkspacesPath();
    let map: Record<string, AgyConversationWorkspace> = {};
    try {
      if (existsSync(path)) map = JSON.parse(readFileSync(path, "utf8")) as Record<string, AgyConversationWorkspace>;
    } catch {}
    map[id] = { cwd: dirPath, ...(channelId ? { channelId } : {}), updatedAt: new Date().toISOString() };
    const entries = Object.entries(map).sort((a, b) => (b[1].updatedAt || "").localeCompare(a[1].updatedAt || ""));
    const trimmed = entries.length > 500 ? Object.fromEntries(entries.slice(0, 400)) : map;
    writeFileSync(path, `${JSON.stringify(trimmed, null, 2)}\n`, { mode: 0o600 });
  } catch {
    /* Advisory UI workspace hint; never fail hook or tool execution. */
  }
}

export function loadAgyConversationWorkspace(conversationId: string): AgyConversationWorkspace | null {
  try {
    const id = (conversationId ?? "").trim();
    if (!id) return null;
    const path = conversationWorkspacesPath();
    if (!existsSync(path)) return null;
    const map = JSON.parse(readFileSync(path, "utf8")) as Record<string, AgyConversationWorkspace>;
    const entry = map?.[id];
    if (!entry || typeof entry.cwd !== "string" || !entry.cwd.trim()) return null;
    return entry;
  } catch {
    return null;
  }
}

export interface AgyConversationMeta {
  title?: string;
  summary?: string;
  runState?: string;
  archived?: boolean;
  lastPrompt?: string;
  updatedAt: string;
}

export function loadAgyConversationMeta(): Record<string, AgyConversationMeta> {
  try {
    const path = conversationMetaPath();
    if (!existsSync(path)) return {};
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, AgyConversationMeta>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function saveAgyConversationMeta(entries: Record<string, Partial<AgyConversationMeta>>): void {
  try {
    const ids = Object.keys(entries);
    if (!ids.length) return;
    const dir = stateBaseDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = conversationMetaPath();
    const map = loadAgyConversationMeta();
    const now = new Date().toISOString();
    for (const [id, patch] of Object.entries(entries)) {
      if (!id || !patch || typeof patch !== "object") continue;
      const prev = map[id] ?? { updatedAt: now };
      const title = typeof patch.title === "string" && patch.title.trim() ? patch.title.trim() : prev.title;
      const summary = typeof patch.summary === "string" && patch.summary.trim() ? patch.summary.trim() : prev.summary;
      const lastPrompt = typeof patch.lastPrompt === "string" && patch.lastPrompt.trim() ? patch.lastPrompt.trim() : prev.lastPrompt;
      const runState = typeof patch.runState === "string" && patch.runState.trim() ? patch.runState.trim() : prev.runState;
      const archived = typeof patch.archived === "boolean" ? patch.archived : prev.archived;
      const updatedAt = typeof patch.updatedAt === "string" && patch.updatedAt.trim() ? patch.updatedAt.trim() : now;
      map[id] = {
        ...(title ? { title } : {}),
        ...(summary ? { summary } : {}),
        ...(lastPrompt ? { lastPrompt } : {}),
        ...(runState ? { runState } : {}),
        ...(typeof archived === "boolean" ? { archived } : {}),
        updatedAt,
      };
    }
    const sorted = Object.entries(map).sort((a, b) => (b[1].updatedAt || "").localeCompare(a[1].updatedAt || ""));
    const trimmed = sorted.length > 500 ? Object.fromEntries(sorted.slice(0, 400)) : map;
    writeFileSync(path, `${JSON.stringify(trimmed, null, 2)}\n`, { mode: 0o600 });
  } catch {
    /* Advisory UI metadata cache; never fail core hook or sidecar work. */
  }
}

export function recordAgyConversationHint(conversationId: string, rawPrompt?: string): void {
  const id = (conversationId ?? "").trim();
  const prompt = typeof rawPrompt === "string" ? rawPrompt.replace(/\s+/g, " ").trim().slice(0, 80) : "";
  if (!id || !prompt) return;
  saveAgyConversationMeta({
    [id]: {
      lastPrompt: prompt,
      updatedAt: new Date().toISOString(),
    },
  });
}

export function touchSidecarHeartbeat(pid = process.pid): void {
  try {
    const dir = stateBaseDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(sidecarHeartbeatPath(), `${JSON.stringify({ pid, at: Date.now() })}\n`, { mode: 0o600 });
  } catch {}
}

export function isSidecarHeartbeatAlive(maxAgeMs = 15_000): boolean {
  try {
    const path = sidecarHeartbeatPath();
    if (!existsSync(path)) return false;
    const data = JSON.parse(readFileSync(path, "utf8")) as { pid?: number; at?: number };
    if (!data || typeof data.at !== "number" || Date.now() - data.at > maxAgeMs) return false;
    if (typeof data.pid === "number" && data.pid > 0) {
      try { process.kill(data.pid, 0); return true; }
      catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
    }
    return true;
  } catch {
    return false;
  }
}

export interface TrackedAgySide {
  sideId: string;
  conversationId: string;
  cwd: string;
  channelId: string;
  channelRootDir: string;
  transcriptPath?: string;
  updatedAt: string;
}

export function trackActiveAgySide(entry: Omit<TrackedAgySide, "updatedAt">): void {
  try {
    const dir = stateBaseDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = activeSidesPath();
    let map: Record<string, TrackedAgySide> = {};
    try {
      if (existsSync(path)) map = JSON.parse(readFileSync(path, "utf8")) as Record<string, TrackedAgySide>;
    } catch {}
    map[entry.sideId] = { ...map[entry.sideId], ...entry, updatedAt: new Date().toISOString() };
    const entries = Object.entries(map).sort((a, b) => b[1].updatedAt.localeCompare(a[1].updatedAt));
    if (entries.length > 200) map = Object.fromEntries(entries.slice(0, 150));
    writeFileSync(path, `${JSON.stringify(map, null, 2)}\n`, { mode: 0o600 });
  } catch {}
}

export function untrackActiveAgySide(sideId: string): void {
  try {
    const path = activeSidesPath();
    if (!existsSync(path)) return;
    const map = JSON.parse(readFileSync(path, "utf8")) as Record<string, TrackedAgySide>;
    if (!(sideId in map)) return;
    delete map[sideId];
    writeFileSync(path, `${JSON.stringify(map, null, 2)}\n`, { mode: 0o600 });
  } catch {}
}

export function listActiveAgySides(): TrackedAgySide[] {
  try {
    const path = activeSidesPath();
    if (!existsSync(path)) return [];
    const map = JSON.parse(readFileSync(path, "utf8")) as Record<string, TrackedAgySide>;
    return Object.values(map).filter((item) => item && typeof item.sideId === "string" && typeof item.conversationId === "string" && typeof item.channelRootDir === "string");
  } catch {
    return [];
  }
}

export function saveAgyLastContext(ctx: Omit<AgyLastContext, "updatedAt">): void {
  try {
    const dir = stateBaseDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload: AgyLastContext = { ...ctx, updatedAt: new Date().toISOString() };
    writeFileSync(lastContextPath(), `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    if (ctx.sideId && ctx.conversationId && ctx.channelId && ctx.channelRootDir) {
      trackActiveAgySide({
        sideId: ctx.sideId,
        conversationId: ctx.conversationId,
        cwd: ctx.cwd,
        channelId: ctx.channelId,
        channelRootDir: ctx.channelRootDir,
        ...(ctx.transcriptPath ? { transcriptPath: ctx.transcriptPath } : {}),
      });
    }
  } catch {
    /* Never break tool or hook execution over an advisory UI hint file. */
  }
}

export function loadAgyLastContext(): AgyLastContext | null {
  try {
    const path = lastContextPath();
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<AgyLastContext>;
    if (!parsed || typeof parsed.cwd !== "string" || !parsed.cwd.trim()) return null;
    return {
      conversationId: typeof parsed.conversationId === "string" ? parsed.conversationId : "",
      sideId: typeof parsed.sideId === "string" ? parsed.sideId : undefined,
      cwd: parsed.cwd,
      channelId: typeof parsed.channelId === "string" ? parsed.channelId : undefined,
      transcriptPath: typeof parsed.transcriptPath === "string" ? parsed.transcriptPath : undefined,
      channelRootDir: typeof parsed.channelRootDir === "string" ? parsed.channelRootDir : undefined,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
    };
  } catch {
    return null;
  }
}

const INJECTION_SCHEMA_VERSION = "v3";
const ANCHOR_TURN_INTERVAL = 12;
const ANCHOR_PENDING_TURN_INTERVAL = 6;
const ANCHOR_TIME_INTERVAL_MS = 45 * 60_000;

interface InjectedSessionEntry {
  at: string;
  lastAnchorAt?: string;
  turnsSinceAnchor?: number;
}

function readInjectedSessions(): Record<string, string | InjectedSessionEntry> {
  try {
    const path = injectedSessionsPath();
    if (!existsSync(path)) return {};
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, string | InjectedSessionEntry>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeInjectedSessions(data: Record<string, string | InjectedSessionEntry>): void {
  try {
    const dir = stateBaseDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const entries = Object.entries(data);
    const trimmed = entries.length > 500 ? Object.fromEntries(entries.slice(-400)) : data;
    writeFileSync(injectedSessionsPath(), `${JSON.stringify(trimmed)}\n`, { mode: 0o600 });
  } catch {}
}

function injectionKey(conversationId: string, channelId: string, scope = "bound"): string {
  return scope === "bound"
    ? `${conversationId}:${channelId}:${INJECTION_SCHEMA_VERSION}`
    : `${conversationId}:${channelId}:${scope}:${INJECTION_SCHEMA_VERSION}`;
}

export function hasInjectedSession(conversationId: string, channelId: string, scope = "bound"): boolean {
  const data = readInjectedSessions();
  return data[injectionKey(conversationId, channelId, scope)] !== undefined;
}

export function markInjectedSession(conversationId: string, channelId: string, scope = "bound"): void {
  const data = readInjectedSessions();
  const now = new Date().toISOString();
  data[injectionKey(conversationId, channelId, scope)] = {
    at: now,
    lastAnchorAt: now,
    turnsSinceAnchor: 0,
  };
  writeInjectedSessions(data);
}

export function checkPreInvocationInjection(
  conversationId: string,
  channelId: string,
  options?: { hasPendingWork?: boolean; now?: number; scope?: string },
): "full" | "anchor" | "skip" {
  const key = injectionKey(conversationId, channelId, options?.scope ?? "bound");
  const data = readInjectedSessions();
  const raw = data[key];
  const nowMs = options?.now ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  if (!raw) {
    data[key] = { at: nowIso, lastAnchorAt: nowIso, turnsSinceAnchor: 0 };
    writeInjectedSessions(data);
    return "full";
  }
  const entry: InjectedSessionEntry = typeof raw === "string"
    ? { at: raw, lastAnchorAt: raw, turnsSinceAnchor: 0 }
    : raw;
  const turns = Number(entry.turnsSinceAnchor ?? 0) + 1;
  const lastMs = Date.parse(entry.lastAnchorAt || entry.at) || 0;
  const threshold = options?.hasPendingWork ? ANCHOR_PENDING_TURN_INTERVAL : ANCHOR_TURN_INTERVAL;
  if (turns >= threshold || (lastMs > 0 && nowMs - lastMs >= ANCHOR_TIME_INTERVAL_MS)) {
    data[key] = { at: entry.at, lastAnchorAt: nowIso, turnsSinceAnchor: 0 };
    writeInjectedSessions(data);
    return "anchor";
  }
  data[key] = { at: entry.at, lastAnchorAt: entry.lastAnchorAt || entry.at, turnsSinceAnchor: turns };
  writeInjectedSessions(data);
  return "skip";
}

export interface KnownChannelEntry {
  id: string;
  name: string;
  rootDir: string;
  projectKey: string;
  repoPath?: string;
}

export function listKnownChannels(): KnownChannelEntry[] {
  const base = stateBaseDir();
  const registryPath = join(base, "channels.sqlite");
  if (!existsSync(registryPath)) return [];
  const db = new DatabaseSync(registryPath, { readOnly: true });
  try {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_bindings'").get();
    if (!table) return [];
    const rows = db.prepare("SELECT project, channel FROM project_bindings ORDER BY channel, project").all();
    const seen = new Map<string, KnownChannelEntry>();
    for (const row of rows) {
      const id = String(row.channel);
      const projectKey = String(row.project);
      const rootDir = join(base, id);
      if (!existsSync(join(rootDir, "pi-handoff", "handoff.sqlite"))) continue;
      if (seen.has(id)) continue;
      const rawPath = projectKey.replace(/^(?:git|cwd):/, "").replace(/\/\.git$/, "");
      const repoPath = rawPath && existsSync(rawPath) ? rawPath : undefined;
      seen.set(id, { id, name: basename(rawPath) || id, rootDir, projectKey, ...(repoPath ? { repoPath } : {}) });
    }
    return [...seen.values()];
  } catch {
    return [];
  } finally {
    db.close();
  }
}
