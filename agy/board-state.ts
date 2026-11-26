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

export function saveAgyLastContext(ctx: Omit<AgyLastContext, "updatedAt">): void {
  try {
    const dir = stateBaseDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload: AgyLastContext = { ...ctx, updatedAt: new Date().toISOString() };
    writeFileSync(lastContextPath(), `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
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

export interface KnownChannelEntry {
  id: string;
  name: string;
  rootDir: string;
  projectKey: string;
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
      seen.set(id, { id, name: basename(rawPath) || id, rootDir, projectKey });
    }
    return [...seen.values()];
  } catch {
    return [];
  } finally {
    db.close();
  }
}
