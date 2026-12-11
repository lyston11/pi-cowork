import { openVersionedDatabase } from "./database.ts";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { HandoffStore } from "./store.ts";
import type { DirectRelease, IntegrationCheck, IntegrationJob, TaskIntegration } from "./types.ts";

export function initializeIntegration(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(handoff_tasks)").all();
  if (!columns.some(column => column.name === "requires_integration")) {
    db.exec("ALTER TABLE handoff_tasks ADD COLUMN requires_integration INTEGER NOT NULL DEFAULT 0");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS handoff_integrations (
      id TEXT PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES handoff_tasks(id),
      creator TEXT NOT NULL REFERENCES handoff_sides(id), commit_hash TEXT NOT NULL,
      repo TEXT NOT NULL, remote_fingerprint TEXT NOT NULL, reviewed_base TEXT NOT NULL,
      checks_json TEXT NOT NULL, state TEXT NOT NULL, note TEXT NOT NULL,
      main_commit TEXT, attempts INTEGER NOT NULL DEFAULT 0, owner TEXT,
      UNIQUE(task_id,commit_hash)
    );
    CREATE INDEX IF NOT EXISTS handoff_integration_pending ON handoff_integrations(repo,state);
    CREATE TABLE IF NOT EXISTS handoff_integration_locks (
      repo TEXT PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER NOT NULL, start_key TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS handoff_integration_close_guard BEFORE INSERT ON handoff_task_events
      WHEN NEW.kind='close' AND EXISTS(SELECT 1 FROM handoff_tasks t WHERE t.id=NEW.task_id
        AND (t.requires_integration=1 OR EXISTS(SELECT 1 FROM handoff_integrations j WHERE j.task_id=t.id)))
        AND NOT EXISTS(SELECT 1 FROM handoff_integrations j WHERE j.task_id=NEW.task_id
          AND j.commit_hash=json_extract(NEW.data_json,'$.commit') AND j.state='pushed' AND j.main_commit=json_extract(NEW.data_json,'$.mainCommit'))
      BEGIN SELECT RAISE(ABORT, 'Integrate and push the reviewed commit before closing this code task'); END;
    CREATE TRIGGER IF NOT EXISTS handoff_integration_reopen_guard BEFORE INSERT ON handoff_task_events
      WHEN NEW.kind='reopen' AND EXISTS(SELECT 1 FROM handoff_integrations j WHERE j.task_id=NEW.task_id
        AND j.state IN ('queued','running','pushed') AND j.commit_hash=(SELECT json_extract(data_json,'$.commit')
          FROM handoff_task_events WHERE task_id=NEW.task_id AND kind='complete' ORDER BY seq DESC LIMIT 1))
      BEGIN SELECT RAISE(ABORT, 'Cannot return queued/running or pushed code; wait for integration, or create a corrective task for merged code'); END;
    DROP TRIGGER IF EXISTS handoff_resume_integration;
    CREATE TRIGGER handoff_resume_integration AFTER INSERT ON handoff_task_events
      WHEN NEW.kind='integration' AND json_extract(NEW.data_json,'$.state') IN ('pushed','blocked')
      BEGIN INSERT INTO handoff_resume_events(recipient,task_id,kind,source)
        SELECT NEW.actor,NEW.task_id,'integration','integration:'||NEW.seq FROM handoff_tasks WHERE id=NEW.task_id; END;
  `);
  const jobColumns = db.prepare('PRAGMA table_info(handoff_integrations)').all();
  for (const name of ['target_key','delivery_id','policy_revision','approved_json','source_job_id','direct_release_json','extra_checks_json']) if (!jobColumns.some(c => c.name === name)) db.exec(`ALTER TABLE handoff_integrations ADD COLUMN ${name} TEXT`);
}

function validateCheckList(checks: IntegrationCheck[], max: number, label: string): void {
  if (!Array.isArray(checks) || !checks.length || checks.length > max) throw new Error(`Provide 1-${max} ${label} commands`);
  for (const check of checks) {
    if (!check || typeof check !== "object" || typeof check.command !== "string" || !check.command || /[\x00\r\n]/.test(check.command) || check.command.length > 512
      || !Array.isArray(check.args) || check.args.length > 100 || check.args.some(arg => typeof arg !== "string" || arg.includes("\0") || arg.length > 4096)) {
      throw new Error(`Invalid ${label} command/arguments`);
    }
  }
}

export function executionChecks(policy: IntegrationCheck[], release?: DirectRelease): IntegrationCheck[] {
  if (release === undefined) return policy;
  if (typeof release?.userRequest !== 'string' || !release.userRequest.trim() || release.userRequest.length > 1000) throw new Error('Quote the user instruction for this direct release');
  const indexes = release.skipTests;
  if (!Array.isArray(indexes) || !indexes.length || new Set(indexes).size !== indexes.length || indexes.some(i => !Number.isInteger(i) || i < 1 || i > policy.length)) throw new Error('Identify test positions in the current project policy');
  if (indexes.some(i => policy[i - 1].testOnly !== true)) throw new Error('Only approved testOnly commands may be skipped for a direct release');
  return policy.filter((_, i) => !indexes.includes(i + 1));
}

function startKey(pid: number): string {
  try { return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[19]; }
  catch { return ""; }
}
function alive(pid: number, key: string): boolean {
  try { process.kill(pid, 0); return !key || !startKey(pid) || startKey(pid) === key; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export class IntegrationQueue {
  private db: DatabaseSync;
  private owner = randomUUID();
  private store: HandoffStore;
  constructor(store: HandoffStore) {
    this.store = store;
    this.db = openVersionedDatabase(store.dbPath, { family: 'cowork-handoff', version: 1, create: false, busyTimeoutMs: 30000 });
  }
  close(): void { this.db.close(); }
  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = fn(); this.db.exec("COMMIT"); return result; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  private job(row: Record<string, unknown>): IntegrationJob {
    return { reviewMode: this.db.prepare("SELECT assignee=? AS self FROM handoff_tasks WHERE id=?").get(row.creator, Number(row.task_id))?.self ? "self" : "peer",
      ...(row.source_job_id ? { sourceJobId: String(row.source_job_id) } : {}),
      jobId: String(row.id), taskId: Number(row.task_id), creator: String(row.creator),
      state: row.state as TaskIntegration["state"], commit: String(row.commit_hash), repo: String(row.repo),
      remoteFingerprint: String(row.remote_fingerprint), reviewedBase: String(row.reviewed_base),
      checks: JSON.parse(String(row.checks_json)), attempts: Number(row.attempts),
      ...(row.target_key ? { targetKey: String(row.target_key) } : {}),
      ...(row.delivery_id ? { deliveryId: String(row.delivery_id) } : {}),
      ...(row.policy_revision ? { policyRevision: String(row.policy_revision) } : {}),
      ...(row.direct_release_json ? { directRelease: JSON.parse(String(row.direct_release_json)) } : {}),
      ...(row.approved_json ? { approvedCommits: JSON.parse(String(row.approved_json)) } : {}),
      ...(row.extra_checks_json ? { extraChecks: JSON.parse(String(row.extra_checks_json)) } : {}),
      note: String(row.note), ...(row.main_commit ? { mainCommit: String(row.main_commit) } : {}) };
  }
  private event(job: IntegrationJob): void {
    const { jobId, state, commit, mainCommit, note, deliveryId, reviewMode, sourceJobId, extraChecks } = job;
    this.db.prepare("INSERT INTO handoff_task_events(task_id,actor,kind,data_json,at) VALUES(?,?,'integration',?,?)")
      .run(job.taskId, job.creator, JSON.stringify({
        jobId, state, commit, mainCommit, note, deliveryId, reviewMode,
        ...(job.directRelease ? { directRelease: job.directRelease, policyRevision: job.policyRevision } : {}),
        ...(sourceJobId ? { sourceJobId } : {}),
        ...(extraChecks?.length ? { extraChecks } : {}),
        ...(state === "pushed" ? { checks: job.checks } : {}),
      }), new Date().toISOString());
  }
  read(id: string): IntegrationJob {
    const row = this.db.prepare("SELECT * FROM handoff_integrations WHERE id=?").get(id);
    if (!row) throw new Error("Integration job not found");
    return this.job(row);
  }
  enqueue(input: { taskId: number; actor: string; commit: string; repo: string; remoteFingerprint: string;
    reviewedBase: string; checks: IntegrationCheck[]; extraChecks?: IntegrationCheck[]; directRelease?: DirectRelease; note: string; retry?: boolean; targetKey?: string; deliveryId?: string; approvedCommits?: string[]; policyRevision?: string }): IntegrationJob {
    if (!/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(input.commit) || !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(input.reviewedBase)) throw new Error("Full commit hashes required");
    if (!input.note.trim() || input.note.length > 4000) throw new Error("Record the actual review result (1-4000 characters)");
    validateCheckList(input.checks, 10, "integration check");
    let extraChecks: IntegrationCheck[] | undefined;
    if (input.extraChecks !== undefined) {
      validateCheckList(input.extraChecks, 5, "extra integration check");
      extraChecks = input.extraChecks.map(({ command, args }) => ({ command, args }));
    }
    return this.transaction(() => {
      if (this.store.isSideArchived(input.actor)) throw new Error('Archived sides cannot queue new integrations');
      const task = this.store.read(input.taskId, input.actor);
      if (task.state !== "completed" || task.commit !== input.commit) throw new Error("Queue only the exact reviewed, completed commit");
      if (input.deliveryId || task.deliveryId) {
        if (input.deliveryId !== task.deliveryId) throw new Error('Approval must reference the exact completed delivery snapshot');
        const d = this.db.prepare('SELECT d.*,w.repo,w.target_key FROM handoff_deliveries d JOIN handoff_workspaces w ON w.id=d.workspace_id WHERE d.id=?').get(input.deliveryId!);
        if (!d || d.target_key !== input.targetKey || d.tip !== input.commit || d.base !== input.reviewedBase || JSON.stringify(input.approvedCommits) !== d.commits_json) throw new Error('Review the entire immutable delivery range before integration');
      }
      const policy = input.targetKey ? this.db.prepare('SELECT * FROM handoff_integration_targets WHERE target_key=?').get(input.targetKey) : null;
      if (policy && (input.policyRevision !== policy.revision || JSON.stringify(input.checks) !== policy.checks_json)) throw new Error('Integration must use current project checks without weakening them');
      if (input.deliveryId && !policy) throw new Error('Configure and review project integration policy first');
      if (input.directRelease && (!policy || !input.deliveryId)) throw new Error('Direct release requires a frozen delivery and current approved project policy');
      const checks = executionChecks(input.checks, input.directRelease);
      const previous = this.db.prepare("SELECT * FROM handoff_integrations WHERE task_id=? AND commit_hash=?").get(task.id, input.commit);
      if (previous && (previous.state === "queued" || previous.state === "running" || previous.state === "pushed" && !input.retry)) return this.job(previous);
      if (previous && !input.retry) throw new Error("Integration is blocked; read the reason, resolve it, and explicitly retry");
      const id = previous ? String(previous.id) : randomUUID();
      this.db.prepare(`INSERT INTO handoff_integrations(id,task_id,creator,commit_hash,repo,remote_fingerprint,reviewed_base,checks_json,state,note)
        VALUES(?,?,?,?,?,?,?,?,'queued',?) ON CONFLICT(task_id,commit_hash) DO UPDATE SET
        creator=excluded.creator,repo=excluded.repo,remote_fingerprint=excluded.remote_fingerprint,reviewed_base=excluded.reviewed_base,
        checks_json=excluded.checks_json,state='queued',note=excluded.note,main_commit=NULL,attempts=0,owner=NULL`)
        .run(id, task.id, input.actor, input.commit, input.repo, input.remoteFingerprint, input.reviewedBase, JSON.stringify(checks), input.note);
      this.db.prepare('UPDATE handoff_integrations SET target_key=?,delivery_id=?,policy_revision=?,approved_json=?,direct_release_json=?,extra_checks_json=? WHERE id=?')
        .run(input.targetKey ?? null, input.deliveryId ?? null, input.policyRevision ?? null, input.approvedCommits ? JSON.stringify(input.approvedCommits) : null, input.directRelease ? JSON.stringify(input.directRelease) : null, extraChecks ? JSON.stringify(extraChecks) : null, id);
      const job = this.read(id); this.event(job); return job;
    });
  }
  pushedForTarget(targetKey: string, repo: string, fingerprint: string): IntegrationJob[] {
    return this.db.prepare(`SELECT * FROM handoff_integrations WHERE state='pushed' AND main_commit IS NOT NULL AND direct_release_json IS NULL
      AND (target_key=? OR (target_key IS NULL AND repo=? AND remote_fingerprint=?)) ORDER BY rowid DESC`)
      .all(targetKey, repo, fingerprint).map(row => this.job(row));
  }
  reusePushed(taskId: number, actor: string, commit: string, source: IntegrationJob, note: string): IntegrationJob {
    return this.transaction(() => {
      if (this.store.isSideArchived(actor)) throw new Error('Archived sides cannot record integrations');
      const task = this.store.read(taskId, actor);
      if (task.state !== 'completed' || task.commit !== commit) throw new Error('Receipt must match the exact completed commit');
      if (task.integration) throw new Error('Resolve the existing integration before linking another receipt');
      const current = this.read(source.jobId);
      if (current.directRelease) throw new Error('A direct-release test waiver applies only to its original delivery');
      if (current.state !== 'pushed' || current.commit !== source.commit || current.mainCommit !== source.mainCommit) throw new Error('Source integration changed; verify it again');
      const delivery = task.deliveryId ? this.db.prepare('SELECT * FROM handoff_deliveries WHERE id=?').get(task.deliveryId) : null;
      if (task.deliveryId && (!delivery || delivery.tip !== commit)) throw new Error('Delivery snapshot must match the completed commit');
      const id = randomUUID();
      this.db.prepare(`INSERT INTO handoff_integrations(id,task_id,creator,commit_hash,repo,remote_fingerprint,
        reviewed_base,checks_json,state,note,main_commit,target_key,delivery_id,policy_revision,approved_json,source_job_id,extra_checks_json)
        VALUES(?,?,?,?,?,?,?,?,'pushed',?,?,?,?,?,?,?,?)`)
        .run(id, taskId, actor, commit, current.repo, current.remoteFingerprint, String(delivery?.base ?? current.reviewedBase),
          JSON.stringify(current.checks), note, current.mainCommit!, current.targetKey ?? null, task.deliveryId ?? null,
          current.policyRevision ?? null, delivery?.commits_json ?? null, current.jobId, current.extraChecks ? JSON.stringify(current.extraChecks) : null);
      const job = this.read(id); this.event(job); return job;
    });
  }
  claim(repo: string, targetKey = repo): IntegrationJob | null {
    if (!this.db.prepare("SELECT 1 FROM handoff_integrations WHERE (repo=? OR target_key=?) AND state IN ('queued','running') LIMIT 1").get(repo, targetKey)) return null;
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM handoff_integrations WHERE (repo=? OR target_key=?) AND state IN ('queued','running') ORDER BY rowid LIMIT 1").get(repo, targetKey);
      if (!row) return null;
      const keys = new Set([String(row.repo), String(row.target_key || targetKey)]);
      for (const key of keys) {
        const lock = this.db.prepare('SELECT * FROM handoff_integration_locks WHERE repo=?').get(key);
        if (lock && lock.owner !== this.owner && alive(Number(lock.pid), String(lock.start_key))) return null;
      }
      for (const key of keys) this.db.prepare('INSERT INTO handoff_integration_locks VALUES(?,?,?,?) ON CONFLICT(repo) DO UPDATE SET owner=excluded.owner,pid=excluded.pid,start_key=excluded.start_key').run(key, this.owner, process.pid, startKey(process.pid));
      this.db.prepare("UPDATE handoff_integrations SET state='running',owner=?,attempts=attempts+1 WHERE id=?").run(this.owner, row.id);
      const job = this.read(String(row.id)); this.event(job); return job;
    });
  }
  finish(id: string, state: "blocked" | "pushed" | "queued", note: string, mainCommit?: string): void {
    this.transaction(() => {
      const result = this.db.prepare("UPDATE handoff_integrations SET state=?,note=?,main_commit=? WHERE id=? AND owner=?")
        .run(state, note.slice(0, 12000), mainCommit ?? null, id, this.owner);
      if (result.changes !== 1) throw new Error("Integration ownership changed");
      this.event(this.read(id));
    });
  }
  release(repo: string): void {
    this.db.prepare("DELETE FROM handoff_integration_locks WHERE owner=?").run(this.owner);
  }
}
