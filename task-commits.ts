import { assertDatabaseVersion } from "./database.ts";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { git, gitSync, gitCommonDir } from "./repository.ts";
import type { HandoffStore } from "./store.ts";
import type { Workspace, Delivery } from "./workspaces.ts";

export function initializeTaskCommits(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS handoff_task_commits (
      id TEXT PRIMARY KEY, task_id INTEGER REFERENCES handoff_tasks(id),
      side_id TEXT NOT NULL REFERENCES handoff_sides(id), workspace_id TEXT REFERENCES handoff_workspaces(id),
      repo TEXT NOT NULL, commit_oid TEXT NOT NULL CHECK(length(commit_oid) IN (40,64) AND commit_oid NOT GLOB '*[^0-9a-f]*'),
      parent_oids_json TEXT NOT NULL, subject TEXT NOT NULL, author TEXT NOT NULL, authored_at TEXT NOT NULL,
      files_stat_json TEXT NOT NULL, source_kind TEXT NOT NULL CHECK(source_kind IN ('work','delivery','integration')),
      delivery_id TEXT REFERENCES handoff_deliveries(id), is_superseded INTEGER NOT NULL DEFAULT 0 CHECK(is_superseded IN (0,1)),
      observed_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS handoff_commit_work_unique
      ON handoff_task_commits(side_id,ifnull(workspace_id,''),repo,commit_oid) WHERE source_kind IN ('work','delivery');
    CREATE UNIQUE INDEX IF NOT EXISTS handoff_commit_integration_unique
      ON handoff_task_commits(task_id,repo,commit_oid) WHERE source_kind='integration';
    CREATE INDEX IF NOT EXISTS handoff_commit_task ON handoff_task_commits(task_id,observed_at);
    CREATE INDEX IF NOT EXISTS handoff_commit_side_page ON handoff_task_commits(side_id,observed_at DESC,id DESC);
    CREATE TABLE IF NOT EXISTS handoff_commit_watermarks (
      workspace_id TEXT PRIMARY KEY REFERENCES handoff_workspaces(id), head_oid TEXT NOT NULL
    );
  `);
  initializeCommitChanges(db);
}

/** Immutable observations, deliberately independent of the resume/wakeup queue. */
function initializeCommitChanges(db: DatabaseSync): void {
  const existed = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='handoff_commit_change_events'").get();
  const columns = ['id', 'task_id', 'side_id', 'workspace_id', 'repo', 'commit_oid', 'parent_oids_json', 'subject',
    'author', 'authored_at', 'files_stat_json', 'source_kind', 'delivery_id', 'is_superseded', 'observed_at'];
  const snapshot = (alias: string) => `json_object(${columns.map(column => `'${column}',${alias}.${column}`).join(',')})`;
  db.exec(`CREATE TABLE IF NOT EXISTS handoff_commit_change_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    ledger_id TEXT NOT NULL,
    side_id TEXT NOT NULL REFERENCES handoff_sides(id),
    change_kind TEXT NOT NULL CHECK(change_kind IN ('initial_snapshot','insert','update')),
    snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json) AND json_type(snapshot_json)='object'),
    at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS handoff_commit_changes_side ON handoff_commit_change_events(side_id,seq);
  CREATE TRIGGER IF NOT EXISTS handoff_commit_change_events_no_update BEFORE UPDATE ON handoff_commit_change_events
    BEGIN SELECT RAISE(ABORT,'CoWork records are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS handoff_commit_change_events_no_delete BEFORE DELETE ON handoff_commit_change_events
    BEGIN SELECT RAISE(ABORT,'CoWork records are append-only'); END;`);
  // Explicit upgrade observes existing rows; it never pretends they are new Git commits.
  if (!existed) db.exec(`INSERT INTO handoff_commit_change_events(ledger_id,side_id,change_kind,snapshot_json,at)
    SELECT c.id,c.side_id,'initial_snapshot',${snapshot('c')},strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM handoff_task_commits c ORDER BY c.rowid;`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS handoff_commit_changes_insert AFTER INSERT ON handoff_task_commits
    BEGIN INSERT INTO handoff_commit_change_events(ledger_id,side_id,change_kind,snapshot_json,at)
      VALUES(NEW.id,NEW.side_id,'insert',${snapshot('NEW')},strftime('%Y-%m-%dT%H:%M:%fZ','now')); END;
  CREATE TRIGGER IF NOT EXISTS handoff_commit_changes_update AFTER UPDATE ON handoff_task_commits
    WHEN ${columns.map(column => `OLD.${column} IS NOT NEW.${column}`).join(' OR ')}
    BEGIN INSERT INTO handoff_commit_change_events(ledger_id,side_id,change_kind,snapshot_json,at)
      VALUES(NEW.id,NEW.side_id,'update',${snapshot('NEW')},strftime('%Y-%m-%dT%H:%M:%fZ','now')); END;`);
}

export interface TaskCommit {
  id: string; taskId: number | null; sideId: string; workspaceId: string | null; repo: string;
  commitOid: string; parentOids: string[]; subject: string; author: string; authoredAt: string;
  filesStat: { path: string; added: number | null; deleted: number | null }[];
  sourceKind: 'work' | 'delivery' | 'integration'; deliveryId: string | null; isSuperseded: boolean; observedAt: string;
}
export function readTaskCommits(db: DatabaseSync, taskId: number): TaskCommit[] {
  return db.prepare('SELECT * FROM handoff_task_commits WHERE task_id=? ORDER BY observed_at,rowid').all(taskId).map(r => ({
    id: String(r.id), taskId: Number(r.task_id), sideId: String(r.side_id), workspaceId: r.workspace_id as string | null,
    repo: String(r.repo), commitOid: String(r.commit_oid), parentOids: JSON.parse(String(r.parent_oids_json)),
    subject: String(r.subject), author: String(r.author), authoredAt: String(r.authored_at), filesStat: JSON.parse(String(r.files_stat_json)),
    sourceKind: r.source_kind as TaskCommit['sourceKind'], deliveryId: r.delivery_id as string | null,
    isSuperseded: !!r.is_superseded, observedAt: String(r.observed_at),
  }));
}

function metadata(cwd: string, oid: string) {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) throw new Error('Expected a resolved commit OID');
  const [commitOid, parents, subject, author, authoredAt] = gitSync(cwd,
    ['show', '--no-patch', '--format=%H%x00%P%x00%s%x00%an <%ae>%x00%aI', oid]).split('\0');
  if (commitOid !== oid || !authoredAt) throw new Error('Invalid Git commit metadata');
  const filesStat = gitSync(cwd, ['show', '--format=', '--numstat', '-z', '--no-renames', '--diff-merges=first-parent', oid])
    .split('\0').filter(Boolean).map(line => {
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(line);
      if (!match) throw new Error('Invalid Git numstat metadata');
      return { path: match[3], added: match[1] === '-' ? null : Number(match[1]), deleted: match[2] === '-' ? null : Number(match[2]) };
    });
  return { commitOid, parentOids: parents ? parents.split(' ') : [], subject, author, authoredAt, filesStat };
}
function contains(cwd: string, base: string, tip: string): boolean {
  try { gitSync(cwd, ['merge-base', '--is-ancestor', base, tip]); return true; }
  catch { return false; }
}

/** Uses the hot database only. Neither a task state machine nor a Git hook. */
export class TaskCommitLedger {
  private db: DatabaseSync;
  private store: HandoffStore;
  constructor(db: DatabaseSync, store: HandoffStore) {
    assertDatabaseVersion(db, { family: 'cowork-handoff', version: 1 });
    this.db = db; this.store = store;
  }
  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private insert(meta: ReturnType<typeof metadata>, side: string, repo: string, workspace: string | null,
    task: number | null, source: TaskCommit['sourceKind'], delivery: string | null = null) {
    this.db.prepare(`INSERT OR IGNORE INTO handoff_task_commits
      (id,task_id,side_id,workspace_id,repo,commit_oid,parent_oids_json,subject,author,authored_at,files_stat_json,source_kind,delivery_id,observed_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(), task, side, workspace, repo, meta.commitOid,
      JSON.stringify(meta.parentOids), meta.subject, meta.author, meta.authoredAt, JSON.stringify(meta.filesStat), source, delivery, new Date().toISOString());
  }
  async scan(w: Workspace): Promise<void> {
    if (w.state !== 'active') return;
    if (gitCommonDir(w.path) !== w.repo
      || gitSync(w.path, ['symbolic-ref', '-q', 'HEAD']) !== w.branch) throw new Error('Registered workspace repository/branch changed');
    const head = await git(w.path, ['rev-parse', 'HEAD']);
    const previous = this.db.prepare('SELECT head_oid FROM handoff_commit_watermarks WHERE workspace_id=?').get(w.id)?.head_oid as string | undefined;
    if (previous === head) return;
    const forward = !previous || contains(w.path, previous, head);
    const start = previous && forward ? previous : w.base;
    const oids = (await git(w.path, ['log', '--reverse', '--format=%H', `${start}..${head}`])).split('\n').filter(Boolean);
    const nodes = oids.map(oid => metadata(w.path, oid));
    const active = w.tasks.filter(id => { const t = this.store.read(id, w.owner); return t.state === 'open' && t.assignee.id === w.owner; });
    const historical = !forward ? this.db.prepare("SELECT id,commit_oid FROM handoff_task_commits WHERE workspace_id=? AND source_kind!='integration'").all(w.id)
      .map(r => ({ id: String(r.id), superseded: !contains(w.path, String(r.commit_oid), head) })) : [];
    // Durable refs preserve observed amend/rebase nodes even after reflog expiration.
    // No promise is made about intermediate nodes never observed by an action/audit.
    for (const node of nodes) await git(w.path, ['update-ref', `refs/pi-cowork/observed/${w.id}/${node.commitOid}`, node.commitOid]);
    this.transaction(() => {
      const live = this.db.prepare('SELECT owner,state,branch,tasks_json FROM handoff_workspaces WHERE id=?').get(w.id);
      if (!live || live.owner !== w.owner || live.state !== 'active' || live.branch !== w.branch || live.tasks_json !== JSON.stringify(w.tasks)) throw new Error('Workspace binding changed during commit scan; retry');
      if (gitSync(w.path, ['rev-parse', 'HEAD']) !== head) throw new Error('HEAD changed during commit scan; retry');
      const current = this.db.prepare('SELECT head_oid FROM handoff_commit_watermarks WHERE workspace_id=?').get(w.id)?.head_oid;
      if (current !== previous) throw new Error('Commit watermark changed during scan; retry');
      for (const node of nodes) {
        const tagged = [...new Set([...node.subject.matchAll(/(?:^|[^\w#])#([1-9]\d*)\b/g)].map(m => Number(m[1])))].filter(id => active.includes(id));
        const task = active.length === 1 ? active[0] : tagged.length === 1 ? tagged[0] : null;
        this.insert(node, w.owner, w.repo, w.id, task, 'work');
        this.db.prepare("UPDATE handoff_task_commits SET is_superseded=0 WHERE workspace_id=? AND commit_oid=? AND source_kind!='integration'").run(w.id, node.commitOid);
      }
      for (const row of historical) this.db.prepare('UPDATE handoff_task_commits SET is_superseded=? WHERE id=?').run(Number(row.superseded), row.id);
      this.db.prepare('INSERT INTO handoff_commit_watermarks VALUES(?,?) ON CONFLICT(workspace_id) DO UPDATE SET head_oid=excluded.head_oid').run(w.id, head);
    });
  }
  delivery(cwd: string, w: Workspace, d: Delivery, taskId: number): void {
    const nodes = d.commits.map(oid => metadata(cwd, oid));
    this.transaction(() => {
      for (const node of nodes) {
        this.insert(node, w.owner, w.repo, w.id, taskId, 'delivery', d.id);
        // A frozen range confirms only unclaimed/own nodes; never steals another task's explicit attribution.
        this.db.prepare(`UPDATE handoff_task_commits SET task_id=?,source_kind='delivery',delivery_id=coalesce(delivery_id,?)
          WHERE workspace_id=? AND commit_oid=? AND source_kind!='integration' AND (task_id IS NULL OR task_id=?)`)
          .run(taskId, d.id, w.id, node.commitOid, taskId);
      }
    });
  }
  material(cwd: string, repo: string, side: string, taskId: number, tip: string, w?: Workspace): void {
    const oids = w ? gitSync(cwd, ['log', '--reverse', '--format=%H', `${w.base}..${tip}`]).split('\n').filter(Boolean) : [tip];
    const nodes = oids.map(oid => metadata(cwd, oid));
    this.transaction(() => {
      for (const node of nodes) {
        this.insert(node, side, repo, w?.id ?? null, taskId, 'delivery');
        this.db.prepare(`UPDATE handoff_task_commits SET task_id=?,source_kind='delivery'
          WHERE side_id=? AND workspace_id IS ? AND repo=? AND commit_oid=? AND source_kind!='integration' AND (task_id IS NULL OR task_id=?)`)
          .run(taskId, side, w?.id ?? null, repo, node.commitOid, taskId);
      }
    });
  }
  integration(cwd: string, actor: string, taskId: number, oid: string, deliveryId?: string): void {
    const task = this.store.read(taskId, actor);
    const d = deliveryId ? this.db.prepare('SELECT w.id,w.repo FROM handoff_deliveries d JOIN handoff_workspaces w ON w.id=d.workspace_id WHERE d.id=?').get(deliveryId) : undefined;
    const repo = gitCommonDir(cwd);
    this.insert(metadata(cwd, oid), task.assignee.id, repo, d ? String(d.id) : null, taskId, 'integration', deliveryId ?? null);
  }
}
