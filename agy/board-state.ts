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
    map[entry.sideId] = { ...entry, updatedAt: new Date().toISOString() };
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
      channelRootDir: typeof parsed.channelRootDir === "string" ? parsed.channelRootDir : undefined,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
    };
  } catch {
    return null;
  }
}

const INJECTION_SCHEMA_VERSION = "v2";

export function hasInjectedSession(conversationId: string, channelId: string): boolean {
  try {
    const path = injectedSessionsPath();
    if (!existsSync(path)) return false;
    const data = JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
    return data[`${conversationId}:${channelId}:${INJECTION_SCHEMA_VERSION}`] !== undefined;
  } catch {
    return false;
  }
}

export function markInjectedSession(conversationId: string, channelId: string): void {
  try {
    const dir = stateBaseDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = injectedSessionsPath();
    let data: Record<string, string> = {};
    try {
      if (existsSync(path)) data = JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
    } catch {}
    data[`${conversationId}:${channelId}:${INJECTION_SCHEMA_VERSION}`] = new Date().toISOString();
    const entries = Object.entries(data);
    if (entries.length > 500) {
      data = Object.fromEntries(entries.slice(-400));
    }
    writeFileSync(path, `${JSON.stringify(data)}\n`, { mode: 0o600 });
  } catch {}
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
