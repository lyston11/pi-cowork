import { openVersionedDatabase } from "./database.ts";
import { initializeIntegration } from "./integration-store.ts";
import { initializeWorkspaces } from "./workspaces.ts";
import { initializeTaskCommits, readTaskCommits } from "./task-commits.ts";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HANDOFF_EXTENSION_VERSION, type CreateInput, type HandoffTask, type PauseKind, type Side, type SideAvailability, type TaskEvent, type TaskPriority, type TaskSummary, type BackgroundResult, type UserAction, type BlockerAction, type BlockerActionInput } from "./types.ts";

function text(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`${name} must be a non-empty string of at most ${max} characters`);
  }
  return value;
}

export function isUserWaiting(value: string): boolean {
  const party = value.trim();
  return /^(?:user\b|用户|本人|manual test\b|人工测试|手工测试)/i.test(party)
    && !/^(?:(?:用户|本人)(?:已|不|无|没有)|user\s+(?:already|does not|doesn't|not)\b)/i.test(party);
}

// Read queries use the same validator as writes. Never persist this connection-
// local function in triggers: older Pi processes must still be able to write.
const userActionEvidenceSql = 'cowork_valid_user_request(e.data_json)=1';
// Shared by the validator and the persisted guard for already loaded old Pi processes.
const noRequest = ['不需要', '无需', '无须', '不适用', '不涉及', '没有', '无', '不用', '不要用', '否', '这不是用户待办', '内部依赖',
  'none', 'no', 'not needed', 'not required', 'not applicable', 'n/a', 'nil', 'null', '-'];
const dependencyPlaceholders = ['内部依赖', '工程依赖', '跨侧依赖', '本内部依赖', '本工程依赖', '本跨侧依赖',
  'internal dependency', 'engineering dependency', 'cross-side dependency'];
const placeholderBoundary = '，。；,.!;:：！？? \t\r\n';
const userRequestPlaceholderSql = ['$.userRequest', '$.userAction.limitation'].map(path => {
  const value = `lower(trim(json_extract(e.data_json,'${path}'), ' 。.!！?？;；“”「」『』"'))`;
  return `(${value} IN (${noRequest.map(word => `'${word}'`).join(',')}) OR ${dependencyPlaceholders.map(prefix =>
    `(${value}='${prefix}' OR ${value} GLOB '${prefix}[${placeholderBoundary}]*')`).join(' OR ')})`;
}).join(' OR ');
// Native SQLite only: old, already loaded processes must not need our local
// validator to enforce who the request actually waits for.
const notificationPartySql = "lower(trim(coalesce(json_extract(e.data_json,'$.waitingFor'),'')))";
const userNotificationBoundarySql = `NOT coalesce((
  (${['用户', '本人', '人工测试', '手工测试'].map(prefix => `${notificationPartySql} GLOB '${prefix}*'`).join(' OR ')}
    OR ${['user', 'manual test'].map(word => `(${notificationPartySql}='${word}' OR ${notificationPartySql} GLOB '${word}[^a-z0-9_]*')`).join(' OR ')})
  AND NOT (${['用户已', '用户不', '用户无', '用户没有', '本人已', '本人不', '本人无', '本人没有',
    'user already', 'user does not', "user doesn't", 'user not'].map(prefix => `${notificationPartySql} GLOB '${prefix.replaceAll("'", "''")}*'`).join(' OR ')})
  AND json_extract(e.data_json,'$.userAction.kind') IN ('manual','input')
  AND length(trim(json_extract(e.data_json,'$.userRequest')))>0
  AND length(trim(json_extract(e.data_json,'$.userAction.limitation')))>0
),0) OR (${userRequestPlaceholderSql})`;

function validateUserAction(action: UserAction | undefined): asserts action is UserAction {
  if (!action || !['manual', 'input'].includes(action.kind)) {
    throw new Error('userAction is required and only accepts manual or input. Approvals belong to Agents, not the user; do not turn them into user requests or relabel them as manual/input.');
  }
  text(action.limitation, 'userAction.limitation: why no authorized Agent can do this', 1000);
}

function validateUserRequest(value: unknown, action: UserAction | undefined, waitingFor: string): void {
  const request = text(value, 'User action request', 1000);
  validateUserAction(action);
  const approval = /^\s*(?:(?:请|麻烦)(?:你|您)?\s*)?(?:(?:回复|答复)\s*)?[“"'「]?(?:批准|授权|同意)(?:仅|本次|继续|执行|实施|更新|发布|部署|重启|合并|推进)/;
  const approvalEnglish = /^\s*(?:please\s+)?(?:(?:reply|respond)\s+(?:with\s+)?["']?)?(?:approve|authori[sz]e|decide whether to|give (?:your )?(?:approval|permission))\b/i;
  if (approval.test(request) || approvalEnglish.test(request)) {
    throw new Error('Approvals belong to Agents, not the user. Continue the delegated work; userRequest is only for an actual user-only operation or unavailable input.');
  }
  const notUserWork = /(?:这(?:个|项)?不是(?:用户|本人)(?:待办|操作|输入|配合)|^(?:本)?(?:内部|工程|跨侧)依赖(?:[，。；,.!;:]|$)|^(?:internal|engineering|cross-side) dependency(?:\b|$))/iu;
  const content = `${request.trim()}\n${action.limitation.trim()}`;
  // Reject explicit denials, not incidental words such as “无需重装” or
  // “没有用户操作权限”. This is a contradiction guard, not an authorization judge.
  const denied = /(?:(?:无需|无须|不需(?:要)?|不用)(?:用户|你|您)(?:进行)?(?:操作|输入|配合|协作|批准|授权)|(?:用户|你|您)(?:无需|无须|不需(?:要)?|不用)(?:操作|输入|配合|协作)|无(?:新增)?用户(?:操作(?:条件)?|输入|配合(?:项)?|协作(?:项)?))(?=$|[，。；、,.!?！？;:\n])/m;
  const deniedEnglish = /\b(?:no (?:user|human) (?:action|input|assistance|approval)(?: (?:is )?(?:needed|required|necessary))?|(?:user|human) (?:action|input|assistance|approval) (?:is )?not (?:needed|required|necessary))\s*(?=$|[.;,!?\n])/im;
  if ([request, action.limitation].some(value => {
    const clean = value.normalize('NFKC').trim().replace(/^[\s“”「」『』"']+|[\s。.!！?？;；“”「」『』"']+$/gu, '').toLowerCase();
    return !clean || noRequest.includes(clean) || notUserWork.test(clean) || dependencyPlaceholders.some(prefix =>
      clean === prefix || (clean.startsWith(prefix) && placeholderBoundary.includes(clean.charAt(prefix.length))));
  })
      || denied.test(content) || deniedEnglish.test(content) || !isUserWaiting(waitingFor)) {
    throw new Error('No user action is requested, or the task does not explicitly wait for the user. For internal dependencies omit userRequest and userAction; re-register the actual waitingFor and dependencies to withdraw a previous request without unblocking the task.');
  }
}

function integer(value: number, name: string, minimum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`Invalid ${name}`);
  return value;
}

const priorityRank: Record<TaskPriority, number> = { urgent: 4, high: 3, normal: 2, low: 1 };
function priority(value: unknown): TaskPriority {
  if (value === "urgent" || value === "high" || value === "normal" || value === "low") return value;
  throw new Error("Priority must be urgent, high, normal, or low");
}

const immutable = (table: string) => `
  CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
    BEGIN SELECT RAISE(ABORT, 'CoWork records are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
    BEGIN SELECT RAISE(ABORT, 'CoWork records are append-only'); END;
`;

const isArchivedSql = (sideExpr: string) => `COALESCE((SELECT l.action='archive' FROM handoff_side_lifecycle l WHERE l.side_id=${sideExpr} ORDER BY l.seq DESC LIMIT 1), EXISTS(SELECT 1 FROM handoff_side_removals r WHERE r.side_id=${sideExpr}))=1`;
const archivedAtSql = (sideExpr: string) => `CASE WHEN ${isArchivedSql(sideExpr)} THEN COALESCE((SELECT l.at FROM handoff_side_lifecycle l WHERE l.side_id=${sideExpr} AND l.action='archive' ORDER BY l.seq DESC LIMIT 1), (SELECT r.at FROM handoff_side_removals r WHERE r.side_id=${sideExpr})) ELSE NULL END`;

export interface HumanTaskSnapshot {
  ids: number[];
  eventSeq: number;
  actor?: string;
  userRequestCount?: number;
}

export interface ResumeEvent {
  seq: number;
  taskId: number;
  kind: "created" | "complete" | "reopen" | "close" | "cancel" | "dependency" | "checkpoint" | "integration" | "blocked" | "reply" | "priority" | "background" | "action-request" | "action-result" | "peer-unavailable";
  actionId?: number;
}

export interface ResumeBatch {
  throughSeq: number;
  events: ResumeEvent[];
}

export type SideDirectoryScope = "current" | "history" | "all";

export interface SidePageOptions {
  query?: string;
  after?: string;
  limit?: number;
  scope?: SideDirectoryScope;
}

export interface SidePage {
  sides: Side[];
  nextAfter: string | null;
  total: number;
  matched: number;
}

/** Trusted hot-store DDL. Only call inside a fresh initialization or validated
 * explicit maintenance transaction; never from an ordinary query. */
export function initializeHandoffSchema(db: DatabaseSync): void {
  if (!db.isTransaction) throw new Error('Handoff schema initialization requires a transaction');
        db.exec(`
        CREATE TABLE IF NOT EXISTS handoff_sides (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          session_id TEXT NOT NULL,
          pid INTEGER NOT NULL,
          worktree TEXT NOT NULL,
          branch TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS handoff_side_bindings (
          side_id TEXT PRIMARY KEY REFERENCES handoff_sides(id),
          session_id TEXT UNIQUE
        );
        CREATE TABLE IF NOT EXISTS handoff_side_sessions (
          session_id TEXT PRIMARY KEY,
          side_id TEXT NOT NULL REFERENCES handoff_sides(id),
          released_at TEXT
        );
        CREATE TABLE IF NOT EXISTS handoff_side_transfers (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          side_id TEXT NOT NULL REFERENCES handoff_sides(id),
          from_session TEXT NOT NULL,
          to_session TEXT NOT NULL,
          actor_side TEXT NOT NULL REFERENCES handoff_sides(id),
          reason TEXT NOT NULL,
          at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS handoff_side_removals (
          side_id TEXT PRIMARY KEY REFERENCES handoff_sides(id),
          session_id TEXT NOT NULL,
          actor TEXT NOT NULL REFERENCES handoff_sides(id),
          reason TEXT NOT NULL,
          at TEXT NOT NULL
        );
        ${immutable("handoff_side_removals")}
        CREATE TABLE IF NOT EXISTS handoff_side_lifecycle (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          side_id TEXT NOT NULL REFERENCES handoff_sides(id),
          session_id TEXT NOT NULL,
          action TEXT NOT NULL CHECK(action IN ('archive','restore')),
          actor TEXT NOT NULL REFERENCES handoff_sides(id),
          reason TEXT NOT NULL,
          at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS handoff_side_lifecycle_side ON handoff_side_lifecycle(side_id,seq);
        ${immutable("handoff_side_lifecycle")}
        CREATE TRIGGER IF NOT EXISTS handoff_side_removals_mirror AFTER INSERT ON handoff_side_removals
          BEGIN INSERT INTO handoff_side_lifecycle(side_id,session_id,action,actor,reason,at)
            VALUES(NEW.side_id,NEW.session_id,'archive',NEW.actor,NEW.reason,NEW.at); END;
        INSERT INTO handoff_side_lifecycle(side_id,session_id,action,actor,reason,at)
          SELECT r.side_id,r.session_id,'archive',r.actor,r.reason,r.at FROM handoff_side_removals r
          WHERE NOT EXISTS(SELECT 1 FROM handoff_side_lifecycle l WHERE l.side_id=r.side_id);
        DROP TRIGGER IF EXISTS handoff_removed_side_update;
        CREATE TRIGGER handoff_removed_side_update BEFORE UPDATE ON handoff_sides
          WHEN ${isArchivedSql("OLD.id")}
          BEGIN SELECT RAISE(ABORT,'Side was removed; it cannot register again'); END;
        DROP TRIGGER IF EXISTS handoff_removed_side_insert;
        CREATE TRIGGER handoff_removed_side_insert BEFORE INSERT ON handoff_sides
          WHEN ${isArchivedSql("NEW.id")}
          BEGIN SELECT RAISE(ABORT,'Side was removed; it cannot register again'); END;
        DROP TRIGGER IF EXISTS handoff_side_owner_guard_v2;
        CREATE TRIGGER IF NOT EXISTS handoff_side_owner_guard_v3 BEFORE UPDATE ON handoff_sides
          WHEN NEW.session_id<>OLD.session_id AND (
            EXISTS(SELECT 1 FROM handoff_side_transfers t WHERE t.side_id=OLD.id AND t.from_session=NEW.session_id)
            OR (NOT EXISTS(SELECT 1 FROM handoff_side_bindings b WHERE b.side_id=OLD.id AND b.session_id=NEW.session_id)
              AND NOT EXISTS(SELECT 1 FROM handoff_side_sessions s WHERE s.side_id=OLD.id AND s.session_id=NEW.session_id AND s.released_at IS NOT NULL))
          )
          BEGIN SELECT RAISE(ABORT, 'Side ownership transferred; this session cannot reclaim it'); END;
        DROP TRIGGER IF EXISTS handoff_side_owner_guard;
        ${immutable("handoff_side_transfers")}
        CREATE TABLE IF NOT EXISTS handoff_tasks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          creator TEXT NOT NULL REFERENCES handoff_sides(id),
          assignee TEXT NOT NULL REFERENCES handoff_sides(id),
          subject TEXT NOT NULL,
          body TEXT NOT NULL,
          items_json TEXT NOT NULL,
          refs_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          idempotency_key TEXT,
          payload_hash TEXT NOT NULL,
          UNIQUE(creator, idempotency_key)
        );
        CREATE TABLE IF NOT EXISTS handoff_task_events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id INTEGER NOT NULL REFERENCES handoff_tasks(id),
          actor TEXT NOT NULL REFERENCES handoff_sides(id),
          kind TEXT NOT NULL,
          data_json TEXT NOT NULL,
          at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS handoff_tasks_creator ON handoff_tasks(creator,id);
        CREATE INDEX IF NOT EXISTS handoff_tasks_assignee ON handoff_tasks(assignee,id);
        CREATE INDEX IF NOT EXISTS handoff_task_history ON handoff_task_events(task_id,seq);
        DROP TRIGGER IF EXISTS handoff_removed_side_task;
        CREATE TRIGGER handoff_removed_side_task BEFORE INSERT ON handoff_tasks
          WHEN ${isArchivedSql("NEW.creator")} OR ${isArchivedSql("NEW.assignee")}
          BEGIN SELECT RAISE(ABORT,'Removed sides cannot send or receive tasks'); END;
        DROP TRIGGER IF EXISTS handoff_removed_side_event;
        CREATE TRIGGER handoff_removed_side_event BEFORE INSERT ON handoff_task_events
          WHEN ${isArchivedSql("NEW.actor")}
            AND NOT (NEW.kind='integration' AND COALESCE((
              SELECT json_extract(e.data_json,'$.state') IN ('queued','running') FROM handoff_task_events e
              WHERE e.task_id=NEW.task_id AND e.actor=NEW.actor AND e.kind='integration'
                AND json_extract(e.data_json,'$.jobId')=json_extract(NEW.data_json,'$.jobId')
              ORDER BY e.seq DESC LIMIT 1),0))
          BEGIN SELECT RAISE(ABORT,'Archived sides cannot change tasks'); END;
        DROP TRIGGER IF EXISTS handoff_archived_side_reopen;
        CREATE TRIGGER handoff_archived_side_reopen BEFORE INSERT ON handoff_task_events
          WHEN NEW.kind='reopen' AND EXISTS(SELECT 1 FROM handoff_tasks t
            WHERE t.id=NEW.task_id AND ${isArchivedSql("t.assignee")})
          BEGIN SELECT RAISE(ABORT,'Cannot return work to an archived side'); END;
        ${immutable("handoff_tasks")}
        ${immutable("handoff_task_events")}
        CREATE TRIGGER IF NOT EXISTS handoff_cancel_terminal_guard BEFORE INSERT ON handoff_task_events
          WHEN EXISTS(SELECT 1 FROM handoff_task_events WHERE task_id=NEW.task_id AND kind='cancel')
          BEGIN SELECT RAISE(ABORT, 'Cancelled tasks are terminal; create a new authorized task'); END;
        DROP TRIGGER IF EXISTS handoff_cancel_guard;
        CREATE TRIGGER handoff_cancel_guard BEFORE INSERT ON handoff_task_events
          WHEN NEW.kind='cancel'
          BEGIN
            SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM handoff_tasks
              WHERE id=NEW.task_id AND NEW.actor IN (creator,assignee))
              THEN RAISE(ABORT, 'Only task participants can cancel a task') END;
            SELECT CASE WHEN EXISTS(SELECT 1 FROM handoff_task_events WHERE task_id=NEW.task_id AND kind='close')
              THEN RAISE(ABORT, 'Cannot cancel a closed task') END;
            SELECT CASE WHEN EXISTS(SELECT 1 FROM handoff_integrations WHERE task_id=NEW.task_id AND state IN ('queued','running','pushed'))
              THEN RAISE(ABORT, 'Cannot cancel queued/running or pushed code') END;
          END;
      `);
      if (!(db.prepare("PRAGMA table_info(handoff_tasks)").all() as Array<{ name: string }>).some(column => column.name === "priority")) {
        db.exec("ALTER TABLE handoff_tasks ADD COLUMN priority TEXT NOT NULL DEFAULT 'normal'");
      }
        const columns = db.prepare("PRAGMA table_info(handoff_sides)").all() as Array<{ name: string }>;
        if (!columns.some(column => column.name === "client_kind")) {
          db.exec("ALTER TABLE handoff_sides ADD COLUMN client_kind TEXT CHECK(client_kind IN ('pi','desktop','antigravity'))");
        }
        if (!columns.some(column => column.name === "binding_generation")) {
          db.exec("ALTER TABLE handoff_sides ADD COLUMN binding_generation INTEGER NOT NULL DEFAULT 1");
          // Backfill archived sides too, under the same migration writer lock.
          db.exec(`DROP TRIGGER handoff_removed_side_update;
            UPDATE handoff_sides SET binding_generation=1+(
              SELECT COUNT(*) FROM handoff_side_transfers t WHERE t.side_id=handoff_sides.id);
            CREATE TRIGGER handoff_removed_side_update BEFORE UPDATE ON handoff_sides
              WHEN ${isArchivedSql("OLD.id")}
              BEGIN SELECT RAISE(ABORT,'Side was removed; it cannot register again'); END;`);
        }
        db.exec(`
          INSERT OR IGNORE INTO handoff_side_sessions(session_id,side_id,released_at)
            SELECT s.session_id,s.id,CASE WHEN EXISTS(SELECT 1 FROM handoff_side_bindings b WHERE b.side_id=s.id AND b.session_id=s.session_id) THEN NULL ELSE CURRENT_TIMESTAMP END FROM handoff_sides s;
          INSERT OR IGNORE INTO handoff_side_sessions(session_id,side_id,released_at) SELECT from_session,side_id,at FROM handoff_side_transfers;
          INSERT OR IGNORE INTO handoff_side_sessions(session_id,side_id,released_at) SELECT to_session,side_id,NULL FROM handoff_side_transfers;
        `);
      initializeHandoffResume(db);
      initializeWorkspaces(db); initializeIntegration(db); initializeTaskCommits(db);
  db.exec(`CREATE TABLE IF NOT EXISTS desktop_ssh_receipts(session TEXT NOT NULL, nonce TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(session,nonce));
    CREATE INDEX IF NOT EXISTS desktop_ssh_receipts_expiry ON desktop_ssh_receipts(expires)`);
}

function initializeHandoffResume(db: DatabaseSync): void {
      const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='handoff_resume_events'").get();
      const blockerEscalationExists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='handoff_resume_blocked'").get();
      const userRequestNotificationsExist = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='handoff_user_request_notifications'").get();
      db.exec(`
        CREATE TABLE IF NOT EXISTS handoff_resume_events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          recipient TEXT NOT NULL REFERENCES handoff_sides(id),
          task_id INTEGER NOT NULL REFERENCES handoff_tasks(id),
          kind TEXT NOT NULL,
          source TEXT NOT NULL UNIQUE
        );
        CREATE INDEX IF NOT EXISTS handoff_resume_recipient ON handoff_resume_events(recipient,seq);
        DROP TRIGGER IF EXISTS handoff_archived_side_resume_event;
        CREATE TRIGGER handoff_archived_side_resume_event BEFORE INSERT ON handoff_resume_events
          WHEN ${isArchivedSql("NEW.recipient")}
          BEGIN SELECT RAISE(IGNORE); END;
        CREATE TABLE IF NOT EXISTS handoff_resume_state (
          side_id TEXT PRIMARY KEY REFERENCES handoff_sides(id),
          ack_seq INTEGER NOT NULL DEFAULT 0,
          enabled INTEGER NOT NULL DEFAULT 1,
          routing_paused INTEGER NOT NULL DEFAULT 0,
          reason TEXT,
          consumer TEXT,
          lease_until INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS handoff_background_results (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id INTEGER NOT NULL REFERENCES handoff_tasks(id),
          actor TEXT NOT NULL REFERENCES handoff_sides(id),
          generation INTEGER NOT NULL,
          path TEXT NOT NULL,
          deadline INTEGER NOT NULL,
          state TEXT NOT NULL DEFAULT 'waiting',
          UNIQUE(task_id,path)
        );
        CREATE INDEX IF NOT EXISTS handoff_background_waiting ON handoff_background_results(actor,state);
        CREATE TABLE IF NOT EXISTS handoff_blocker_actions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id INTEGER NOT NULL REFERENCES handoff_tasks(id),
          owner TEXT NOT NULL REFERENCES handoff_sides(id),
          action TEXT NOT NULL,
          expected_result TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS handoff_blocker_actions_owner ON handoff_blocker_actions(owner,id);
        CREATE INDEX IF NOT EXISTS handoff_blocker_actions_task ON handoff_blocker_actions(task_id,id);
        CREATE INDEX IF NOT EXISTS handoff_blocker_action_result ON handoff_task_events(task_id,json_extract(data_json,'$.actionId'),seq)
          WHERE kind='action_result';
        ${immutable('handoff_blocker_actions')}
        CREATE TRIGGER IF NOT EXISTS handoff_active_action_guard BEFORE INSERT ON handoff_task_events
          WHEN NEW.kind IN ('block','unblock')
          BEGIN
            SELECT CASE WHEN NEW.kind='block' AND json_type(NEW.data_json,'$.actionId') IS NULL THEN
              RAISE(ABORT,'This task has a tracked action; reload CoWork before replacing it')
              WHEN NEW.kind='unblock' AND NOT EXISTS(
                SELECT 1 FROM handoff_task_events r WHERE r.seq=(SELECT MAX(seq) FROM handoff_task_events
                  WHERE task_id=NEW.task_id AND kind='action_result' AND json_extract(data_json,'$.actionId')=json_extract(b.data_json,'$.actionId'))
                  AND r.seq=json_extract(NEW.data_json,'$.actionRevision') AND json_extract(r.data_json,'$.status')='ready') THEN
              RAISE(ABORT,'Verify the current ready action result and supply its revision before unblocking') END
            FROM handoff_task_events b WHERE b.seq=(SELECT MAX(seq) FROM handoff_task_events
              WHERE task_id=NEW.task_id AND kind IN ('block','unblock','complete','close','reopen','cancel'))
              AND b.kind='block' AND json_type(b.data_json,'$.actionId')='integer';
          END;
        CREATE TABLE IF NOT EXISTS handoff_user_request_notifications (
          task_id INTEGER NOT NULL REFERENCES handoff_tasks(id),
          block_seq INTEGER NOT NULL REFERENCES handoff_task_events(seq),
          side_id TEXT NOT NULL REFERENCES handoff_sides(id),
          delivered_at INTEGER,
          PRIMARY KEY(task_id,block_seq,side_id)
        );
        CREATE INDEX IF NOT EXISTS handoff_user_request_pending ON handoff_user_request_notifications(side_id,delivered_at,block_seq);
        DROP TRIGGER IF EXISTS handoff_archived_side_notification;
        CREATE TRIGGER handoff_archived_side_notification BEFORE UPDATE OF delivered_at ON handoff_user_request_notifications
          WHEN ${isArchivedSql("OLD.side_id")}
          BEGIN SELECT RAISE(IGNORE); END;
        DROP TRIGGER IF EXISTS handoff_suppress_user_request_placeholders;
        CREATE TRIGGER handoff_suppress_user_request_placeholders BEFORE INSERT ON handoff_user_request_notifications
          WHEN EXISTS (SELECT 1 FROM handoff_task_events e WHERE e.seq=NEW.block_seq AND (${userNotificationBoundarySql}))
          BEGIN SELECT RAISE(IGNORE); END;
        UPDATE handoff_user_request_notifications SET delivered_at=CAST(strftime('%s','now') AS INTEGER)*1000
          WHERE delivered_at IS NULL AND EXISTS (SELECT 1 FROM handoff_task_events e
            WHERE e.seq=block_seq AND (${userNotificationBoundarySql}));
        DROP TRIGGER IF EXISTS handoff_resume_created;
        CREATE TRIGGER handoff_resume_created AFTER INSERT ON handoff_tasks
          WHEN NEW.creator<>NEW.assignee
          BEGIN INSERT INTO handoff_resume_events(recipient,task_id,kind,source)
            VALUES(NEW.assignee,NEW.id,'created','task:'||NEW.id); END;
        DROP TRIGGER IF EXISTS handoff_resume_changed;
        CREATE TRIGGER handoff_resume_changed AFTER INSERT ON handoff_task_events
          WHEN NEW.kind IN ('complete','reopen','close','cancel')
          BEGIN INSERT INTO handoff_resume_events(recipient,task_id,kind,source)
            SELECT CASE WHEN NEW.kind='complete' OR (NEW.kind IN ('close','cancel') AND NEW.actor=assignee) THEN creator ELSE assignee END,
              NEW.task_id,NEW.kind,'event:'||NEW.seq FROM handoff_tasks WHERE id=NEW.task_id AND creator<>assignee; END;
        DROP TRIGGER IF EXISTS handoff_resume_priority;
        CREATE TRIGGER handoff_resume_priority AFTER INSERT ON handoff_task_events
          WHEN NEW.kind='priority'
          BEGIN INSERT INTO handoff_resume_events(recipient,task_id,kind,source)
            SELECT CASE WHEN NEW.actor=t.creator THEN t.assignee ELSE t.creator END,t.id,'priority','priority:'||NEW.seq
            FROM handoff_tasks t WHERE t.id=NEW.task_id AND t.creator<>t.assignee; END;
        DROP TRIGGER IF EXISTS handoff_resume_blocked;
        CREATE TRIGGER handoff_resume_blocked AFTER INSERT ON handoff_task_events
          WHEN NEW.kind='block' AND NOT EXISTS(
            SELECT 1 FROM handoff_task_events e WHERE e.task_id=NEW.task_id AND e.kind='block' AND e.seq<NEW.seq
              AND e.seq>COALESCE((SELECT MAX(seq) FROM handoff_task_events
                WHERE task_id=NEW.task_id AND kind IN ('unblock','complete','close','reopen','cancel') AND seq<NEW.seq),0))
          BEGIN INSERT INTO handoff_resume_events(recipient,task_id,kind,source)
            SELECT creator,NEW.task_id,'blocked','blocked:'||NEW.seq FROM handoff_tasks WHERE id=NEW.task_id AND creator<>assignee; END;
        ${immutable("handoff_resume_events")}
        CREATE TABLE IF NOT EXISTS handoff_task_dependencies (
          block_seq INTEGER NOT NULL REFERENCES handoff_task_events(seq),
          task_id INTEGER NOT NULL REFERENCES handoff_tasks(id),
          dependency_id INTEGER NOT NULL REFERENCES handoff_tasks(id),
          observed_seq INTEGER NOT NULL,
          PRIMARY KEY(block_seq, dependency_id)
        );
        CREATE INDEX IF NOT EXISTS handoff_dependency_target ON handoff_task_dependencies(dependency_id);
        ${immutable("handoff_task_dependencies")}
        CREATE TRIGGER IF NOT EXISTS handoff_dependency_index AFTER INSERT ON handoff_task_events
          WHEN NEW.kind='block'
          BEGIN INSERT INTO handoff_task_dependencies(block_seq,task_id,dependency_id,observed_seq)
            SELECT NEW.seq,NEW.task_id,json_extract(value,'$.id'),json_extract(value,'$.seq')
            FROM json_each(NEW.data_json,'$.dependencies'); END;
        CREATE UNIQUE INDEX IF NOT EXISTS handoff_reply_key ON handoff_task_events(task_id,actor,json_extract(data_json,'$.idempotencyKey')) WHERE kind='reply';
        DROP TRIGGER IF EXISTS handoff_resume_reply;
        CREATE TRIGGER handoff_resume_reply AFTER INSERT ON handoff_task_events
          WHEN NEW.kind='reply'
          BEGIN INSERT INTO handoff_resume_events(recipient,task_id,kind,source)
            SELECT CASE NEW.actor WHEN creator THEN assignee ELSE creator END,NEW.task_id,'reply','reply:'||NEW.seq
            FROM handoff_tasks WHERE id=NEW.task_id AND creator<>assignee; END;
        DROP TRIGGER IF EXISTS handoff_resume_dependency;
        CREATE TRIGGER handoff_resume_dependency AFTER INSERT ON handoff_task_events
          WHEN NEW.kind IN ('complete','reopen','close','cancel','reply')
          BEGIN INSERT INTO handoff_resume_events(recipient,task_id,kind,source)
            SELECT t.assignee,d.task_id,'dependency','dependency:'||NEW.seq||':'||d.block_seq
            FROM handoff_task_dependencies d JOIN handoff_tasks t ON t.id=d.task_id
            WHERE d.dependency_id=NEW.task_id AND NEW.seq>d.observed_seq
              AND d.block_seq=(SELECT seq FROM handoff_task_events WHERE task_id=d.task_id
                AND kind IN ('block','unblock','complete','close','reopen','cancel') ORDER BY seq DESC LIMIT 1); END;
      `);
      // Bootstrap old clients' records once. Triggers also cover writes by Pi
      // processes still running an earlier extension version.
      const resumeCols = new Set((db.prepare("PRAGMA table_info(handoff_resume_state)").all() as Array<{ name: string }>).map(column => column.name));
      if (!resumeCols.has("routing_paused")) {
        db.exec("ALTER TABLE handoff_resume_state ADD COLUMN routing_paused INTEGER NOT NULL DEFAULT 0");
      }
      if (!resumeCols.has("pause_kind")) {
        db.exec("ALTER TABLE handoff_resume_state ADD COLUMN pause_kind TEXT DEFAULT NULL");
      }
      if (!resumeCols.has("retry_after")) {
        db.exec("ALTER TABLE handoff_resume_state ADD COLUMN retry_after INTEGER NOT NULL DEFAULT 0");
      }
      if (!resumeCols.has("error_streak")) {
        db.exec("ALTER TABLE handoff_resume_state ADD COLUMN error_streak INTEGER NOT NULL DEFAULT 0");
      }
      if (!exists) db.exec(`
        INSERT OR IGNORE INTO handoff_resume_events(recipient,task_id,kind,source)
          SELECT assignee,id,'created','task:'||id FROM handoff_tasks WHERE creator<>assignee;
        INSERT OR IGNORE INTO handoff_resume_events(recipient,task_id,kind,source)
          SELECT CASE WHEN e.kind='complete' OR (e.kind IN ('close','cancel') AND e.actor=t.assignee) THEN t.creator ELSE t.assignee END,
            t.id,e.kind,'event:'||e.seq FROM handoff_task_events e JOIN handoff_tasks t ON t.id=e.task_id
            WHERE t.creator<>t.assignee AND e.kind IN ('complete','reopen','close','cancel') ORDER BY e.seq;
      `);
      // Notify creators of existing active blocker episodes once on upgrade.
      // Reopening the store or revising the reason must not repeat escalation.
      if (!blockerEscalationExists) db.exec(`
        INSERT OR IGNORE INTO handoff_resume_events(recipient,task_id,kind,source)
          SELECT t.creator,t.id,'blocked','blocked:'||e.seq FROM handoff_tasks t JOIN handoff_task_events e
            ON e.task_id=t.id AND e.kind='block'
          WHERE t.creator<>t.assignee AND e.seq=(SELECT MIN(seq) FROM handoff_task_events WHERE task_id=t.id AND kind='block'
            AND seq>COALESCE((SELECT MAX(seq) FROM handoff_task_events WHERE task_id=t.id
              AND kind IN ('unblock','complete','close','reopen','cancel')),0))
            AND (SELECT kind FROM handoff_task_events WHERE task_id=t.id
              AND kind IN ('block','unblock','complete','close','reopen','cancel') ORDER BY seq DESC LIMIT 1)='block';
      `);
      if (!userRequestNotificationsExist) {
        const userRequest = `(length(trim(COALESCE(json_extract(e.data_json,'$.userRequest'),''))) > 0
          OR lower(COALESCE(json_extract(e.data_json,'$.waitingFor'),'')) LIKE '%user%'
          OR COALESCE(json_extract(e.data_json,'$.waitingFor'),'') LIKE '%用户%'
          OR lower(COALESCE(json_extract(e.data_json,'$.waitingFor'),'')) LIKE '%manual test%'
          OR COALESCE(json_extract(e.data_json,'$.waitingFor'),'') LIKE '%人工测试%'
          OR COALESCE(json_extract(e.data_json,'$.waitingFor'),'') LIKE '%手工测试%')`;
        db.exec(`
          INSERT OR IGNORE INTO handoff_user_request_notifications(task_id,block_seq,side_id)
            SELECT t.id,e.seq,t.creator FROM handoff_tasks t JOIN handoff_task_events e ON e.task_id=t.id
            WHERE t.creator<>t.assignee AND e.kind='block' AND ${userRequest}
              AND e.seq=(SELECT seq FROM handoff_task_events WHERE task_id=t.id
                AND kind IN ('block','unblock','complete','close','reopen','cancel') ORDER BY seq DESC LIMIT 1)
            UNION ALL
            SELECT t.id,e.seq,t.assignee FROM handoff_tasks t JOIN handoff_task_events e ON e.task_id=t.id
            WHERE e.kind='block' AND ${userRequest}
              AND e.seq=(SELECT seq FROM handoff_task_events WHERE task_id=t.id
                AND kind IN ('block','unblock','complete','close','reopen','cancel') ORDER BY seq DESC LIMIT 1);
        `);
      }

}

export class HandoffStore {
  readonly rootDir: string;
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(channelDir: string, { readOnly = false } = {}) {
    this.rootDir = join(channelDir, "pi-handoff");
    this.dbPath = join(this.rootDir, "handoff.sqlite");
    this.db = openVersionedDatabase(this.dbPath, { family: 'cowork-handoff', version: 1,
      readOnly, channelId: basename(resolve(channelDir)), busyTimeoutMs: 30000, initialize: initializeHandoffSchema });
    try {
      this.db.function('cowork_valid_user_request', (value) => {
        try {
          const data = JSON.parse(String(value));
          validateUserRequest(data.userRequest, data.userAction, String(data.waitingFor ?? ''));
          return 1;
        } catch { return 0; }
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  claimUserRequestNotification(sideId: string, taskId: number, blockSeq: number): HandoffTask | undefined {
    return this.transaction(() => {
      const task = this.read(taskId, sideId);
      if (task.state !== 'open' || !task.block?.userRequest || task.block.userRequestNeedsReview || task.events.findLast((event) => event.kind === 'block')?.seq !== blockSeq) return undefined;
      const delivered = this.db.prepare(`UPDATE handoff_user_request_notifications SET delivered_at=?
        WHERE task_id=? AND block_seq=? AND side_id=? AND delivered_at IS NULL`).run(Date.now(), taskId, blockSeq, sideId);
      return delivered.changes === 1 ? task : undefined;
    });
  }

  pendingUserRequestNotifications(sideId: string, limit = 50): Array<{ taskId: number; blockSeq: number }> {
    integer(limit, 'notification limit', 1);
    return this.db.prepare(`SELECT n.task_id,n.block_seq FROM handoff_user_request_notifications n
      JOIN handoff_tasks t ON t.id=n.task_id
      JOIN handoff_task_events e ON e.seq=n.block_seq
      WHERE n.side_id=? AND n.delivered_at IS NULL AND ${userActionEvidenceSql}
        AND NOT (${isArchivedSql("n.side_id")})
        AND n.block_seq=(SELECT seq FROM handoff_task_events WHERE task_id=t.id
          AND kind IN ('block','unblock','complete','close','reopen','cancel') ORDER BY seq DESC LIMIT 1)
      ORDER BY n.block_seq,n.task_id LIMIT ?`).all(sideId, limit).map((row) => ({ taskId: Number(row.task_id), blockSeq: Number(row.block_seq) }));
  }

  peekUserRequestNotifications(sideId: string, limit = 50): Array<{ taskId: number; blockSeq: number; subject: string; userRequest: string }> {
    const pending = this.pendingUserRequestNotifications(sideId, limit);
    const out: Array<{ taskId: number; blockSeq: number; subject: string; userRequest: string }> = [];
    for (const item of pending) {
      try {
        const task = this.read(item.taskId, sideId);
        if (task.state !== 'open' || !task.block?.userRequest || task.block.userRequestNeedsReview || task.events.findLast((event) => event.kind === 'block')?.seq !== item.blockSeq) continue;
        out.push({ taskId: task.id, blockSeq: item.blockSeq, subject: task.subject, userRequest: task.block.userRequest });
      } catch {}
    }
    return out;
  }

  isSideArchived(id: string): boolean {
    return !!this.db.prepare(`SELECT 1 WHERE ${isArchivedSql("?")}`).get(id, id);
  }

  maybeRecoverTransientPause(actor: string, now = Date.now()): boolean {
    return this.transaction(() => {
      if (this.isSideArchived(actor)) return false;
      const row = this.db.prepare("SELECT enabled,routing_paused,pause_kind,retry_after,ack_seq FROM handoff_resume_state WHERE side_id=?").get(actor) as
        { enabled?: number; routing_paused?: number; pause_kind?: string | null; retry_after?: number; ack_seq?: number } | undefined;
      if (!row || row.enabled !== 0 || row.routing_paused !== 0 || row.pause_kind !== "error") return false;
      const retryAfter = Number(row.retry_after ?? 0);
      if (retryAfter <= 0 || retryAfter > now) return false;
      this.db.prepare("UPDATE handoff_resume_state SET enabled=1,pause_kind=NULL,retry_after=0,reason=NULL WHERE side_id=?").run(actor);
      const source = `retry:${randomUUID()}:`;
      this.db.prepare(`INSERT INTO handoff_resume_events(recipient,task_id,kind,source)
        SELECT ?,t.id,CASE WHEN t.assignee=? AND lifecycle IS NOT 'complete' THEN 'created' ELSE 'complete' END,?||t.id
        FROM (SELECT t.*, (SELECT kind FROM handoff_task_events WHERE task_id=t.id AND kind IN ('complete','close','reopen','cancel') ORDER BY seq DESC LIMIT 1) AS lifecycle
          FROM handoff_tasks t WHERE t.assignee=? OR t.creator=?) t
        WHERE ((t.assignee=? AND COALESCE(lifecycle,'reopen')='reopen') OR (t.creator=? AND lifecycle='complete'))
          AND NOT EXISTS(SELECT 1 FROM handoff_resume_events r JOIN handoff_resume_state s ON s.side_id=r.recipient
            WHERE r.recipient=? AND r.task_id=t.id AND r.seq>s.ack_seq AND r.source LIKE 'retry:%')`)
        .run(actor, actor, source, actor, actor, actor, actor, actor);
      this.enqueueActionResume(actor, Number(row.ack_seq ?? 0), true);
      return true;
    });
  }

  recordTurnSuccess(actor: string): void {
    try {
      this.db.prepare("UPDATE handoff_resume_state SET error_streak=0 WHERE side_id=? AND error_streak>0").run(actor);
    } catch {}
  }

  acquireResume(actor: string, sessionId: string, consumer: string, now = Date.now()): boolean {
    return this.transaction(() => {
      if (this.isSideArchived(actor)) return false;
      if (!this.db.prepare("SELECT 1 FROM handoff_sides WHERE id=? AND session_id=?").get(actor, sessionId)) return false;
      this.db.prepare("INSERT OR IGNORE INTO handoff_resume_state(side_id) VALUES(?)").run(actor);
      this.maybeRecoverTransientPause(actor, now);
      return this.db.prepare(`UPDATE handoff_resume_state SET consumer=?,lease_until=? WHERE side_id=? AND enabled=1
        AND (consumer IS NULL OR consumer=? OR lease_until<=?)`).run(consumer, now + 15000, actor, consumer, now).changes === 1;
    });
  }

  private replyNeedsAction(id: number, actor: string, fromSeq = 0): boolean {
    return !!this.db.prepare(`SELECT 1 FROM handoff_task_events incoming
      WHERE incoming.task_id=? AND incoming.kind='reply' AND incoming.actor<>? AND incoming.seq>=?
        AND NOT EXISTS(SELECT 1 FROM handoff_task_events response WHERE response.task_id=incoming.task_id
          AND response.actor=? AND response.seq>incoming.seq
          AND response.kind<>'action_result'
          AND (response.kind<>'reply' OR json_extract(response.data_json,'$.inReplyTo')>=incoming.seq)) LIMIT 1`).get(id, actor, fromSeq, actor);
  }

  private backgroundGeneration(id: number): number {
    return Number(this.db.prepare(`SELECT COALESCE(MAX(seq),0) AS seq FROM handoff_task_events
      WHERE task_id=? AND kind IN ('complete','reopen','close','cancel')`).get(id)!.seq);
  }

  watchBackgroundResult(id: number, actor: string, path: string, timeoutSeconds: number) {
    text(path, 'Background result path', 512);
    if (!isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path)) throw new Error('Provide an absolute, local result file path without control characters');
    const output = resolve(path);
    integer(timeoutSeconds, 'background result timeout', 1);
    if (timeoutSeconds > 86400) throw new Error('Background result timeout must be at most 86400 seconds');
    return this.transaction(() => {
      const task = this.read(id, actor);
      if (task.assignee.id !== actor || task.state !== 'open') throw new Error('Only the assignee of an open task can watch its own background result');
      const generation = this.backgroundGeneration(id);
      const previous = this.db.prepare('SELECT generation FROM handoff_background_results WHERE task_id=? AND path=?').get(id, output);
      if (previous && previous.generation !== generation) throw new Error('Use a fresh result path for the reopened task');
      if (previous) return this.backgroundResult(id, actor, output)!;
      if (this.db.prepare(`SELECT 1 FROM handoff_background_results WHERE task_id=? AND generation=? AND state='waiting'`).get(id, generation)) {
        throw new Error('This task is already watching a background result; inspect it with cowork_read before starting another');
      }
      this.db.prepare('INSERT INTO handoff_background_results(task_id,actor,generation,path,deadline) VALUES(?,?,?,?,?)')
        .run(id, actor, generation, output, Date.now() + timeoutSeconds * 1000);
      return this.backgroundResult(id, actor, output)!;
    });
  }

  private backgroundResult(id: number, actor: string, path?: string): BackgroundResult | undefined {
    const row = this.db.prepare(`SELECT path,deadline,state FROM handoff_background_results
      WHERE task_id=? AND actor=? AND generation=? AND state<>'cancelled' ${path === undefined ? '' : 'AND path=?'} ORDER BY id DESC LIMIT 1`)
      .get(id, actor, this.backgroundGeneration(id), ...(path === undefined ? [] : [path]));
    return row ? { path: String(row.path), deadline: new Date(Number(row.deadline)).toISOString(), state: row.state as BackgroundResult["state"] } : undefined;
  }

  discoverBackgroundResults(actor: string, consumer: string, now = Date.now()): void {
    const watches = this.db.prepare(`SELECT w.id,w.task_id,w.generation,w.path,w.deadline FROM handoff_background_results w
      JOIN handoff_resume_state s ON s.side_id=w.actor AND s.consumer=? AND s.enabled=1
      WHERE w.actor=? AND w.state='waiting' ORDER BY w.id`).all(consumer, actor);
    for (const watch of watches) {
      const taskId = Number(watch.task_id), generation = Number(watch.generation);
      let state: BackgroundResult['state'] | 'cancelled' = 'waiting';
      if (generation !== this.backgroundGeneration(taskId)) state = 'cancelled';
      else try {
        const file = lstatSync(String(watch.path), { throwIfNoEntry: false });
        if (file) state = file.isFile() ? 'ready' : 'unavailable';
        else if (Number(watch.deadline) <= now) state = 'timedOut';
      } catch { state = 'unavailable'; }
      if (state === 'waiting') continue;
      this.transaction(() => {
        if (generation !== this.backgroundGeneration(taskId)) state = 'cancelled';
        const changed = this.db.prepare(`UPDATE handoff_background_results SET state=? WHERE id=? AND state='waiting'
          AND EXISTS(SELECT 1 FROM handoff_resume_state WHERE side_id=? AND consumer=? AND enabled=1)`).run(state, watch.id, actor, consumer).changes;
        if (changed && state !== 'cancelled') {
          this.db.prepare(`INSERT INTO handoff_resume_events(recipient,task_id,kind,source) VALUES(?,?,'background',?)`)
            .run(actor, taskId, `background:${watch.id}:${this.resumeRevision(this.read(taskId, actor))}`);
        }
      });
    }
  }

  private resumeRevision(task: Pick<TaskSummary, "id" | "block">): number {
    const ids = [task.id, ...(task.block?.dependencies ?? [])];
    return Number(this.db.prepare(
      "SELECT COALESCE(MAX(seq),0) AS seq FROM handoff_task_events WHERE task_id IN (" + ids.map(() => "?").join(",") + ")",
    ).get(...ids)!.seq);
  }

  reconcileResume(actor: string, consumer: string): { queued: number[]; stalled: number[] } {
    return this.transaction(() => {
      const queued: number[] = [], stalled: number[] = [];
      if (!this.db.prepare("SELECT 1 FROM handoff_resume_state WHERE side_id=? AND consumer=? AND enabled=1").get(actor, consumer)) return { queued, stalled };
      let before: number | undefined;
      do {
        const page = this.list(actor, { activeOnly: true, limit: 100, before });
        for (const task of page.tasks) {
          const needsWork = task.assignee.id === actor && task.state === "open" && ((!task.block && task.backgroundResult?.state !== 'waiting')
            || task.block?.needsReview && task.block.action?.status !== 'ready')
            || task.creator.id === actor && task.state === "completed" && task.integration?.state !== "queued" && task.integration?.state !== "running"
            || task.creator.id === actor && task.state === 'open' && !!task.block?.userRequestNeedsReview
            || !!task.lastReply && this.replyNeedsAction(task.id, actor);
          if (!needsWork) continue;
          const version = this.resumeRevision(task);
          if (task.backgroundResult && !task.block?.userRequestNeedsReview && this.db.prepare(`
            SELECT 1 FROM handoff_background_results w JOIN handoff_resume_events r
              ON r.source='background:'||w.id||':'||CAST(? AS INTEGER) WHERE w.task_id=? AND w.actor=?
              AND w.id=(SELECT MAX(id) FROM handoff_background_results WHERE task_id=w.task_id AND actor=w.actor)`
          ).get(version, task.id, actor)) {
            stalled.push(task.id);
            continue;
          }
          // Queue only from the upgraded side's own consumer. An older peer
          // must not consume/discard this review before it has loaded the rule.
          const source = task.block?.userRequestNeedsReview
            ? `user-action-review:${this.db.prepare("SELECT MAX(seq) AS seq FROM handoff_task_events WHERE task_id=? AND kind='block'").get(task.id)!.seq}:${actor}`
            : "checkpoint:" + actor + ":" + task.id + ":" + version;
          const added = this.db.prepare("INSERT OR IGNORE INTO handoff_resume_events(recipient,task_id,kind,source) VALUES(?,?,'checkpoint',?)")
            .run(actor, task.id, source).changes;
          (added ? queued : stalled).push(task.id);
        }
        before = page.nextBefore ?? undefined;
      } while (before !== undefined);
      return { queued, stalled };
    });
  }

  private pendingActionEvents(actor: string): { taskId: number; kind: string; source: string }[] {
    const pending: { taskId: number; kind: string; source: string }[] = [];
    for (const row of this.actionRows('active', 'a.owner=? OR t.assignee=?', actor, actor)) {
      const event = this.actionEvent(row, actor);
      if (!event) continue;
      if (!this.db.prepare('SELECT 1 FROM handoff_resume_events WHERE source=?').get(event.source)) {
        pending.push({ taskId: Number(row.task_id), kind: event.kind, source: event.source });
      }
    }
    return pending;
  }

  prepareObservedResume(actor: string): number {
    return this.transaction(() => {
      if (this.isSideArchived(actor)) return 0;
      const state = this.db.prepare("SELECT ack_seq FROM handoff_resume_state WHERE side_id=?").get(actor) as { ack_seq?: number } | undefined;
      this.enqueueActionResume(actor, Number(state?.ack_seq ?? 0));
      return Number(this.db.prepare("SELECT COALESCE(MAX(seq),0) AS seq FROM handoff_resume_events WHERE recipient=?").get(actor)!.seq);
    });
  }

  acknowledgeObservedResume(actor: string, throughSeq: number): void {
    if (!Number.isSafeInteger(throughSeq) || throughSeq <= 0) return;
    this.transaction(() => {
      if (this.isSideArchived(actor)) return;
      this.db.prepare("INSERT OR IGNORE INTO handoff_resume_state(side_id) VALUES(?)").run(actor);
      const max = Number(this.db.prepare("SELECT COALESCE(MAX(seq),0) AS seq FROM handoff_resume_events WHERE recipient=?").get(actor)!.seq);
      const bounded = Math.min(throughSeq, max);
      if (bounded > 0) {
        this.db.prepare("UPDATE handoff_resume_state SET ack_seq=MAX(ack_seq,?) WHERE side_id=?").run(bounded, actor);
      }
    });
  }

  // Materialize action messages only for the consuming upgraded Pi. A peer on
  // an older version must not acknowledge an event it does not know how to use.
  private enqueueActionResume(actor: string, ackSeq: number, retry = false): void {
    const insert = this.db.prepare('INSERT OR IGNORE INTO handoff_resume_events(recipient,task_id,kind,source) VALUES(?,?,?,?)');
    for (const row of this.actionRows('active', 'a.owner=? OR t.assignee=?', actor, actor)) {
      const event = this.actionEvent(row, actor);
      if (!event) continue;
      const { kind, source } = event;
      if (!this.db.prepare('SELECT 1 FROM handoff_resume_events WHERE source=?').get(source)) {
        insert.run(actor, row.task_id, kind, source);
        continue;
      }
      if (retry && !this.db.prepare(`SELECT 1 FROM handoff_resume_events WHERE recipient=? AND seq>?
        AND (source=? OR source LIKE ? || ':%') LIMIT 1`).get(actor, ackSeq, source, source)) {
        insert.run(actor, row.task_id, kind, `${source}:retry:${randomUUID()}`);
      }
    }
  }

  private actionEvent(row: ReturnType<HandoffStore['actionRows']>[number], actor: string) {
    if (row.owner === actor) {
      if (row.result_seq === null) return { kind: 'action-request', source: `action-request:${row.id}:0` };
      const result = JSON.parse(String(row.result)) as { dependencyId?: number; observedSeq?: number };
      if (result.dependencyId !== undefined) {
        const seq = this.dependencyRevision(result.dependencyId);
        if (seq > (result.observedSeq ?? 0)) return { kind: 'action-request', source: `action-request:${row.id}:${row.result_seq}:${seq}` };
      }
    } else if (row.assignee === actor && row.result_seq !== null) {
      return { kind: 'action-result', source: `action-result:${row.id}:${row.result_seq}` };
    }
  }

  pendingResume(actor: string, consumer: string): ResumeBatch | null {
    const state = this.db.prepare("SELECT ack_seq FROM handoff_resume_state WHERE side_id=? AND consumer=? AND enabled=1").get(actor, consumer);
    if (!state) return null;
    this.enqueueActionResume(actor, Number(state.ack_seq));
    const rows = this.db.prepare(`SELECT r.seq,r.task_id,r.kind,r.source,
      (SELECT kind FROM handoff_task_events WHERE task_id=r.task_id AND kind IN ('complete','reopen','close','cancel') ORDER BY seq DESC LIMIT 1) AS current_kind,
      (SELECT seq FROM handoff_task_events WHERE task_id=r.task_id AND kind IN ('complete','reopen','close','cancel') ORDER BY seq DESC LIMIT 1) AS current_seq,
      (SELECT seq FROM handoff_task_events WHERE task_id=r.task_id AND kind='priority' ORDER BY seq DESC LIMIT 1) AS current_priority_seq
      FROM handoff_resume_events r WHERE recipient=? AND seq>? ORDER BY seq LIMIT 100`).all(actor, Number(state.ack_seq));
    if (!rows.length) return null;
    let hasWork: boolean | undefined;
    const events = new Map<number | string, ResumeEvent>();
    for (const row of rows) {
      const kind = row.kind as ResumeEvent["kind"];
      let relevant = kind === "complete" || kind === "integration" ? row.current_kind === "complete"
        : kind === "close" || kind === "cancel" ? row.current_kind === kind : row.current_kind === null || row.current_kind === "reopen";
      if (kind === "priority") relevant = row.source === `priority:${row.current_priority_seq}`;
      if (kind === 'background') {
        const watch = this.db.prepare(`SELECT id,generation,state FROM handoff_background_results WHERE task_id=? AND actor=? ORDER BY id DESC LIMIT 1`).get(row.task_id, actor);
        relevant = relevant && !!watch && String(row.source).startsWith(`background:${watch.id}:`) && watch.generation === (row.current_seq ?? 0)
          && ['ready', 'timedOut', 'unavailable'].includes(String(watch.state));
      }
      if (String(row.source).startsWith("task:") && row.current_seq !== null) relevant = false;
      if (String(row.source).startsWith("event:") && row.source !== `event:${row.current_seq}`) relevant = false;
      if (relevant && kind === "close") {
        // Acceptance can unblock other work, but never wake solely to admire a
        // closed task when this side has nothing left to execute or review.
        hasWork ??= !!this.db.prepare(`SELECT 1 FROM handoff_tasks t WHERE
          (assignee=? AND COALESCE((SELECT kind FROM handoff_task_events WHERE task_id=t.id AND kind IN ('complete','close','reopen','cancel') ORDER BY seq DESC LIMIT 1),'reopen')='reopen')
          OR (creator=? AND (SELECT kind FROM handoff_task_events WHERE task_id=t.id AND kind IN ('complete','close','reopen','cancel') ORDER BY seq DESC LIMIT 1)='complete') LIMIT 1`).get(actor, actor);
        relevant = hasWork;
      }
      if (relevant && kind === "dependency") {
        // Only a dependency of the current blocking record can request recheck.
        relevant = !!this.db.prepare(`SELECT 1 FROM handoff_task_dependencies d
          WHERE d.task_id=? AND ? LIKE 'dependency:%:'||d.block_seq
            AND d.block_seq=(SELECT seq FROM handoff_task_events WHERE task_id=d.task_id
              AND kind IN ('block','unblock','complete','close','reopen','cancel') ORDER BY seq DESC LIMIT 1)`).get(row.task_id, row.source);
      }
      if (kind === "reply") {
        const task = this.read(Number(row.task_id), actor);
        relevant = (task.state !== "closed" && task.state !== "cancelled") && this.replyNeedsAction(task.id, actor, Number(String(row.source).slice("reply:".length)));
      }
      if (kind === "checkpoint") {
        const task = this.read(Number(row.task_id), actor);
        relevant = String(row.source).startsWith('user-action-review:')
          ? task.state === 'open' && !!task.block?.userRequestNeedsReview
            && row.source === `user-action-review:${task.events.findLast(e => e.kind === 'block')?.seq}:${actor}`
          : task.assignee.id === actor && task.state === "open" && ((!task.block && task.backgroundResult?.state !== "waiting") || task.block?.needsReview)
          || task.creator.id === actor && task.state === "completed" && task.integration?.state !== "queued" && task.integration?.state !== "running"
          || (task.state !== "closed" && task.state !== "cancelled") && !!task.lastReply && this.replyNeedsAction(task.id, actor);
      }
      if (kind === "blocked") {
        const task = this.read(Number(row.task_id), actor);
        const after = task.events.findLast((event) => ["unblock", "complete", "close", "reopen"].includes(event.kind))?.seq ?? 0;
        const episode = task.events.find((event) => event.kind === "block" && event.seq > after);
        relevant = task.creator.id === actor && task.state === "open" && task.block !== null && task.block.action?.owner.id !== actor
          && row.source === `blocked:${episode?.seq}`;
      }
      if (relevant && (kind === "complete" || kind === "integration")) {
        const task = this.read(Number(row.task_id), actor);
        if (task.integration?.state === "queued" || task.integration?.state === "running") relevant = false;
        if (kind === "integration" && row.source !== `integration:${task.events.findLast(event => event.kind === "integration")?.seq}`) relevant = false;
      }
      if (relevant && (kind === "created" || kind === "reopen")) {
        const task = this.read(Number(row.task_id), actor);
        if (task.block && !task.block.needsReview || String(row.source).startsWith("retry:") && task.backgroundResult?.state === "waiting" && !task.block?.needsReview) relevant = false;
      }
      if (kind === 'action-request' || kind === 'action-result') {
        const [, id] = String(row.source).split(':');
        const active = this.actionRows('active', 'a.id=?', Number(id))[0];
        const event = active && this.actionEvent(active, actor);
        if (!event || event.kind !== kind || (row.source !== event.source && !String(row.source).startsWith(`${event.source}:retry:`))) continue;
        events.set(`${kind}:${id}`, { seq: Number(row.seq), taskId: Number(row.task_id), kind, actionId: Number(id) });
        continue;
      }
      if (kind === 'peer-unavailable') {
        if (row.current_kind === 'close' || row.current_kind === 'cancel') continue;
        const actionMatch = /:action:(\d+)$/.exec(String(row.source));
        const actionId = actionMatch ? Number(actionMatch[1]) : undefined;
        events.set(`peer-unavailable:${row.task_id}:${actionId ?? 0}`, {
          seq: Number(row.seq),
          taskId: Number(row.task_id),
          kind,
          ...(actionId === undefined ? {} : { actionId }),
        });
        continue;
      }
      if (row.current_kind === "cancel" && kind !== "cancel") relevant = false;
      if (relevant) events.set(kind === 'background' ? String(row.source) : Number(row.task_id), { seq: Number(row.seq), taskId: Number(row.task_id), kind });
    }
    return { throughSeq: Number(rows.at(-1)!.seq), events: [...events.values()] };
  }

  acknowledgeResume(actor: string, consumer: string, throughSeq: number): void {
    integer(throughSeq, "resume cursor", 0);
    const max = Number(this.db.prepare("SELECT COALESCE(MAX(seq),0) AS seq FROM handoff_resume_events WHERE recipient=?").get(actor)!.seq);
    if (throughSeq > max) throw new Error("Invalid resume cursor");
    this.db.prepare("UPDATE handoff_resume_state SET ack_seq=MAX(ack_seq,?) WHERE side_id=? AND consumer=?")
      .run(throughSeq, actor, consumer);
  }

  releaseResume(actor: string, consumer: string): void {
    this.db.prepare("UPDATE handoff_resume_state SET consumer=NULL,lease_until=0 WHERE side_id=? AND consumer=?").run(actor, consumer);
  }

  private isRoutingPaused(sideId: string): { paused: boolean; reason: string | null } {
    const row = this.db.prepare("SELECT enabled,routing_paused,reason FROM handoff_resume_state WHERE side_id=?").get(sideId) as { enabled?: number; routing_paused?: number; reason?: string | null } | undefined;
    return {
      paused: row?.enabled === 0 && row?.routing_paused === 1,
      reason: row?.reason ? String(row.reason) : null,
    };
  }

  private computeSideAvailability(row: { pid: unknown; removed_at?: unknown; bound_session?: unknown; resume_enabled?: unknown; routing_paused?: unknown; pause_kind?: unknown; retry_after?: unknown }): SideAvailability {
    if (row.removed_at) return "archived";
    if (!row.bound_session) return "offline";
    if (row.resume_enabled === 0 && row.routing_paused === 1) return "paused";
    let alive = false;
    const pid = Number(row.pid);
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); alive = true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") alive = true; }
    }
    if (!alive) return "offline";
    // Transient model errors enter a short auto-recovering cooldown without
    // poisoning peer routing availability. Exhausted retries or explicit pauses
    // still surface as "paused".
    if (row.resume_enabled === 0 && row.pause_kind === "error" && Number(row.retry_after ?? 0) > 0) {
      return "available";
    }
    return row.resume_enabled === 0 ? "paused" : "available";
  }

  private sideFromRow(row: Record<string, unknown>): Side {
    const availability = this.computeSideAvailability({
      pid: row.pid,
      removed_at: row.removed_at,
      bound_session: row.bound_session,
      resume_enabled: row.resume_enabled,
      routing_paused: row.routing_paused,
      pause_kind: row.pause_kind,
      retry_after: row.retry_after,
    });
    const transientCooldown = availability === "available"
      && row.resume_enabled === 0
      && row.pause_kind === "error"
      && Number(row.retry_after ?? 0) > 0;
    const pauseReason = (availability === "paused" || transientCooldown) && row.resume_reason
      ? String(row.resume_reason)
      : undefined;
    return {
      id: String(row.id),
      name: String(row.name),
      sessionId: String(row.session_id),
      ...(row.client_kind ? { clientKind: String(row.client_kind) as Side["clientKind"] } : {}),
      bindingGeneration: Number(row.binding_generation ?? 1),
      pid: Number(row.pid),
      worktree: String(row.worktree),
      branch: String(row.branch),
      availability,
      ...(pauseReason ? { pauseReason } : {}),
      ...(transientCooldown ? { transientCooldown: true, retryAfter: new Date(Number(row.retry_after)).toISOString() } : {}),
      ...(row.removed_at ? { removedAt: String(row.removed_at) } : {}),
    };
  }

  private notifyPeersSideUnavailable(sideId: string, state: "paused" | "archived"): void {
    const token = randomUUID();
    const insert = this.db.prepare("INSERT OR IGNORE INTO handoff_resume_events(recipient,task_id,kind,source) VALUES(?,?,'peer-unavailable',?)");

    // 1. Notify creators of open cross-side tasks currently assigned to this side.
    const openAssigned = this.db.prepare(`SELECT t.id,t.creator FROM handoff_tasks t
      WHERE t.assignee=? AND t.creator<>?
        AND COALESCE((SELECT kind FROM handoff_task_events WHERE task_id=t.id
          AND kind IN ('complete','close','reopen','cancel') ORDER BY seq DESC LIMIT 1),'reopen')='reopen'`).all(sideId, sideId);
    for (const row of openAssigned) {
      insert.run(String(row.creator), Number(row.id), `peer-unavailable:${state}:${sideId}:${token}:assigned:${row.id}`);
    }

    // 2. Notify assignees of completed cross-side tasks awaiting review by this side.
    const awaitingReview = this.db.prepare(`SELECT t.id,t.assignee FROM handoff_tasks t
      WHERE t.creator=? AND t.assignee<>?
        AND (SELECT kind FROM handoff_task_events WHERE task_id=t.id
          AND kind IN ('complete','close','reopen','cancel') ORDER BY seq DESC LIMIT 1)='complete'`).all(sideId, sideId);
    for (const row of awaitingReview) {
      insert.run(String(row.assignee), Number(row.id), `peer-unavailable:${state}:${sideId}:${token}:review:${row.id}`);
    }

    // 3. Notify requesters waiting on active prerequisite actions owned by this side.
    for (const row of this.actionRows('active', 'a.owner=?', sideId)) {
      if (String(row.assignee) === sideId) continue;
      insert.run(String(row.assignee), Number(row.task_id), `peer-unavailable:${state}:${sideId}:${token}:action:${row.id}`);
    }

    // 4. Notify assignees of open blocked tasks whose active dependency is an open task on this side.
    const dependentBlocked = this.db.prepare(`SELECT DISTINCT waiting.id AS waiting_id, waiting.assignee AS recipient, dep.id AS dep_id
      FROM handoff_task_dependencies d
      JOIN handoff_tasks waiting ON waiting.id=d.task_id
      JOIN handoff_tasks dep ON dep.id=d.dependency_id
      WHERE dep.assignee=? AND waiting.assignee<>?
        AND d.block_seq=(SELECT seq FROM handoff_task_events WHERE task_id=waiting.id
          AND kind IN ('block','unblock','complete','close','reopen','cancel') ORDER BY seq DESC LIMIT 1)
        AND COALESCE((SELECT kind FROM handoff_task_events WHERE task_id=dep.id
          AND kind IN ('complete','close','reopen','cancel') ORDER BY seq DESC LIMIT 1),'reopen')='reopen'`).all(sideId, sideId);
    for (const row of dependentBlocked) {
      insert.run(String(row.recipient), Number(row.waiting_id), `peer-unavailable:${state}:${sideId}:${token}:dep:${row.waiting_id}:${row.dep_id}`);
    }
  }

  setResumeEnabled(
    actor: string,
    enabled: boolean,
    reason: string | null = null,
    requestedByUser = false,
    options?: { pauseKind?: PauseKind; retryAfterMs?: number; now?: number },
  ): void {
    this.transaction(() => {
      if (!this.sideById(actor, true)) throw new Error('Side not found');
      if (this.isSideArchived(actor)) {
        if (enabled) throw new Error('Side was removed (archived); start a new Pi session to join again');
        return;
      }
      const previous = this.db.prepare("SELECT enabled,routing_paused,ack_seq,error_streak FROM handoff_resume_state WHERE side_id=?").get(actor) as
        { enabled?: number; routing_paused?: number; ack_seq?: number; error_streak?: number } | undefined;
      if (!enabled && requestedByUser) {
        this.db.prepare(`INSERT INTO handoff_resume_state(side_id,enabled,routing_paused,pause_kind,retry_after,error_streak,reason,consumer,lease_until) VALUES(?,0,1,'manual',0,0,?,NULL,0)
          ON CONFLICT(side_id) DO UPDATE SET enabled=0,routing_paused=1,pause_kind='manual',retry_after=0,error_streak=0,reason=excluded.reason,consumer=NULL,lease_until=0`).run(actor, reason);
        if (previous?.enabled !== 0 || previous?.routing_paused !== 1) {
          this.notifyPeersSideUnavailable(actor, "paused");
        }
      } else if (!enabled) {
        const pauseKind: PauseKind = options?.pauseKind ?? "abort";
        if (pauseKind === "error") {
          const streak = Number(previous?.error_streak ?? 0) + 1;
          const baseMs = options?.retryAfterMs !== undefined
            ? Math.max(0, Math.trunc(options.retryAfterMs))
            : Math.max(0, Number(process.env.PI_COWORK_ERROR_COOLDOWN_MS || "60000"));
          const multipliers = [1, 3, 10];
          const now = options?.now ?? Date.now();
          const retryAfter = streak <= multipliers.length && baseMs > 0
            ? now + baseMs * multipliers[streak - 1]
            : 0;
          this.db.prepare(`INSERT INTO handoff_resume_state(side_id,enabled,routing_paused,pause_kind,retry_after,error_streak,reason,consumer,lease_until) VALUES(?,0,0,'error',?,?,?,NULL,0)
            ON CONFLICT(side_id) DO UPDATE SET enabled=0,pause_kind='error',retry_after=excluded.retry_after,error_streak=excluded.error_streak,reason=excluded.reason,consumer=NULL,lease_until=0`)
            .run(actor, retryAfter, streak, reason);
        } else {
          this.db.prepare(`INSERT INTO handoff_resume_state(side_id,enabled,pause_kind,retry_after,error_streak,reason) VALUES(?,0,?,0,0,?)
            ON CONFLICT(side_id) DO UPDATE SET enabled=0,pause_kind=excluded.pause_kind,retry_after=0,error_streak=0,reason=excluded.reason`)
            .run(actor, pauseKind, reason);
        }
      } else {
        this.db.prepare(`INSERT INTO handoff_resume_state(side_id,enabled,routing_paused,pause_kind,retry_after,error_streak,reason) VALUES(?,1,0,NULL,0,0,?)
          ON CONFLICT(side_id) DO UPDATE SET enabled=1,routing_paused=0,pause_kind=NULL,retry_after=0,error_streak=0,reason=excluded.reason`).run(actor, reason);
      }
      if (enabled && (previous?.enabled === 0 || requestedByUser)) {
        // A human recovery command checks current work, never replays the old cursor.
        // Keep at most one outstanding retry for a task until it is consumed.
        const source = `retry:${randomUUID()}:`;
        this.db.prepare(`INSERT INTO handoff_resume_events(recipient,task_id,kind,source)
          SELECT ?,t.id,CASE WHEN t.assignee=? AND lifecycle IS NOT 'complete' THEN 'created' ELSE 'complete' END,?||t.id
          FROM (SELECT t.*, (SELECT kind FROM handoff_task_events WHERE task_id=t.id AND kind IN ('complete','close','reopen','cancel') ORDER BY seq DESC LIMIT 1) AS lifecycle
            FROM handoff_tasks t WHERE t.assignee=? OR t.creator=?) t
          WHERE ((t.assignee=? AND COALESCE(lifecycle,'reopen')='reopen') OR (t.creator=? AND lifecycle='complete'))
            AND NOT EXISTS(SELECT 1 FROM handoff_resume_events r JOIN handoff_resume_state s ON s.side_id=r.recipient
              WHERE r.recipient=? AND r.task_id=t.id AND r.seq>s.ack_seq AND r.source LIKE 'retry:%')`)
          .run(actor, actor, source, actor, actor, actor, actor, actor);
        this.enqueueActionResume(actor, Number(previous?.ack_seq ?? 0), true);
      }
    });
  }

  resumeStatus(actor: string): Record<string, unknown> {
    const state = this.db.prepare("SELECT enabled,routing_paused,pause_kind,retry_after,error_streak,ack_seq,reason FROM handoff_resume_state WHERE side_id=?").get(actor) as
      { enabled?: number; routing_paused?: number; pause_kind?: string | null; retry_after?: number; error_streak?: number; ack_seq?: number; reason?: string | null } | undefined;
    const ackSeq = Number(state?.ack_seq ?? 0);
    const enabled = state ? !!state.enabled : true;
    const routingPaused = state ? !!(state.enabled === 0 && state.routing_paused) : false;
    const pauseKind = !enabled ? ((state?.pause_kind as PauseKind | null) ?? (routingPaused ? "manual" : "abort")) : null;
    const retryAfterNum = !enabled && pauseKind === "error" ? Number(state?.retry_after ?? 0) : 0;
    const transientCooldown = !enabled && !routingPaused && pauseKind === "error" && retryAfterNum > 0;
    const eventStats = this.db.prepare("SELECT COUNT(*) AS total, COALESCE(MAX(seq),0) AS max_seq FROM handoff_resume_events WHERE recipient=? AND seq>?").get(actor, ackSeq) as { total: number; max_seq: number };
    const actionPending = this.pendingActionEvents(actor);
    const pendingEvents = Number(eventStats.total) + actionPending.length;
    const pendingToken = pendingEvents > 0
      ? createHash("sha256").update(JSON.stringify([Number(eventStats.max_seq), actionPending.map(item => item.source).sort()])).digest("hex").slice(0, 16)
      : null;
    return {
      enabled,
      routingPaused,
      pauseKind,
      transientCooldown,
      ...(retryAfterNum > 0 ? { retryAfter: new Date(retryAfterNum).toISOString() } : {}),
      errorStreak: Number(state?.error_streak ?? 0),
      ackSeq,
      reason: state?.reason ?? null,
      pendingEvents,
      ...(pendingToken ? { pendingToken } : {}),
    };
  }

  // Cheap wake-up hint only. The workspace ledger still verifies Git evidence,
  // ownership, open obligations and occupancy before retiring anything.
  hasWorkspaceCloseoutCandidate(repo: string, owner: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM handoff_workspaces w
      WHERE w.repo=? AND w.owner=? AND w.state='active' AND json_array_length(w.tasks_json)>0
      AND NOT EXISTS (SELECT 1 FROM json_each(w.tasks_json) task WHERE COALESCE((
        SELECT e.kind FROM handoff_task_events e WHERE e.task_id=task.value
        AND e.kind IN ('complete','close','reopen','cancel') ORDER BY e.seq DESC LIMIT 1
      ),'open') NOT IN ('close','cancel')) LIMIT 1`).get(repo, owner);
  }

  close(): void {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }

  private transaction<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  register(side: Side): void {
    if (side.clientKind !== undefined && !["pi", "desktop", "antigravity"].includes(side.clientKind)) {
      throw new Error("Invalid side client kind");
    }
    this.transaction(() => {
      const bound = this.sessionSide(side.sessionId);
      const historical = this.historicalSessionSide(side.sessionId);
      if (historical && historical.id !== side.id) throw new Error("Session belongs to another historical side; use its inherited identity");
      if (bound && bound.id !== side.id) throw new Error("Session is bound to another side; use its inherited identity");
      if (this.isSideArchived(side.id)) throw new Error("Side was removed; it cannot register again");
      this.db.prepare(`INSERT INTO handoff_sides(id,name,session_id,pid,worktree,branch,client_kind) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name,session_id=excluded.session_id,
        pid=excluded.pid,worktree=excluded.worktree,branch=excluded.branch,
        client_kind=CASE WHEN excluded.session_id=handoff_sides.session_id THEN COALESCE(excluded.client_kind,handoff_sides.client_kind) ELSE excluded.client_kind END,
        binding_generation=handoff_sides.binding_generation+(excluded.session_id<>handoff_sides.session_id)`).run(
          side.id, side.name, side.sessionId, side.pid, side.worktree, side.branch, side.clientKind ?? null,
        );
      this.db.prepare(`INSERT INTO handoff_side_bindings(side_id,session_id) VALUES(?,?)
        ON CONFLICT(side_id) DO UPDATE SET session_id=excluded.session_id`).run(side.id, side.sessionId);
      this.db.prepare(`INSERT INTO handoff_side_sessions(session_id,side_id,released_at) VALUES(?,?,NULL)
        ON CONFLICT(session_id) DO UPDATE SET released_at=NULL WHERE side_id=excluded.side_id`).run(side.sessionId, side.id);
    });
  }

  withBoardSideWrite<T>(fn: () => T): T {
    return this.transaction(fn);
  }

  renameSideForHumanUi(sideId: string, name: string): void {
    if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) throw new Error("侧名无效");
    const updated = this.db.prepare(`UPDATE handoff_sides SET name=? WHERE id=? AND NOT (${isArchivedSql("handoff_sides.id")})`).run(name, sideId);
    if (!updated.changes) throw new Error("项目侧不存在或已归档，请刷新看板");
  }

  release(side: Side): void {
    this.transaction(() => {
      this.db.prepare("UPDATE handoff_side_bindings SET session_id=NULL WHERE side_id=? AND session_id=?").run(side.id, side.sessionId);
      this.db.prepare("UPDATE handoff_side_sessions SET released_at=? WHERE side_id=? AND session_id=?").run(new Date().toISOString(), side.id, side.sessionId);
    });
  }

  sessionSide(sessionId: string): Side | undefined {
    const binding = this.db.prepare("SELECT side_id FROM handoff_side_bindings WHERE session_id=? AND session_id IS NOT NULL").get(sessionId);
    if (binding) return this.sideById(String(binding.side_id));
    if (this.db.prepare("SELECT 1 FROM handoff_side_transfers WHERE from_session=? LIMIT 1").get(sessionId)) {
      throw new Error("This session was replaced by a CoWork takeover. It cannot reclaim the old side.");
    }
    const mapping = this.db.prepare("SELECT side_id,released_at FROM handoff_side_sessions WHERE session_id=?").get(sessionId) as { side_id: string; released_at: string | null } | undefined;
    if (mapping?.released_at) {
      const released = this.sideById(mapping.side_id, true);
      return released?.removedAt ? released : undefined;
    }
    if (mapping) return this.sideById(mapping.side_id, true);
    const legacy = this.db.prepare("SELECT id FROM handoff_sides WHERE session_id=?").get(sessionId);
    return legacy ? this.sideById(String(legacy.id), true) : undefined;
  }

  historicalSessionSide(sessionId: string): Side | undefined {
    const mapping = this.db.prepare("SELECT side_id FROM handoff_side_sessions WHERE session_id=?").get(sessionId) as { side_id: string } | undefined;
    return mapping ? this.sideById(mapping.side_id, true) : undefined;
  }

  takeover(actor: Side, targetId: string, expectedSessionId: string, reason: string, options: { autoRegisterTempActor?: boolean; force?: boolean } = {}): Side {
    text(targetId, "Target side id", 256);
    text(expectedSessionId, "Expected session id", 256);
    text(reason, "Takeover reason", 2000);
    if (options.force !== undefined && typeof options.force !== "boolean") throw new Error("force must be a boolean");
    return this.transaction(() => {
      const sessionExisting = this.sessionSide(actor.sessionId); // Preserve the explicit revoked-session error.
      let current = this.currentSides().find((side) => side.id === actor.id);
      if (!current && options.autoRegisterTempActor) {
        const existing = sessionExisting ?? this.historicalSessionSide(actor.sessionId);
        if (existing?.removedAt) throw new Error("CoWork 侧已归档，仅可查看原记录");
        if (existing && existing.id !== actor.id) {
          actor = { ...actor, id: existing.id, name: existing.name };
        }
        // Validate target preconditions before registering the temporary actor inside this transaction.
        const preTarget = this.sideById(targetId);
        if (!preTarget) throw new Error("Target side not found; use an id from cowork_sides");
        if (preTarget.sessionId !== expectedSessionId) throw new Error("Target ownership changed; read cowork_sides again before taking over");
        const preNow = Date.now();
        const preReleased = !!this.db.prepare(`SELECT 1 FROM handoff_side_sessions
          WHERE side_id=? AND session_id=? AND released_at IS NOT NULL`).get(preTarget.id, preTarget.sessionId);
        const preLeased = !!this.db.prepare(`SELECT 1 FROM handoff_resume_state
          WHERE side_id=? AND consumer IS NOT NULL AND lease_until>?`).get(preTarget.id, preNow);
        if (!options.force && !(preReleased && !preLeased)) {
          try {
            process.kill(preTarget.pid, 0);
            throw new Error(`Old side process ${preTarget.pid} is still running; release the session or explicitly use force to take over`);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
        }
        this.register(actor);
        current = this.currentSides().find((side) => side.id === actor.id);
      }
      const target = this.sideById(targetId);
      if (!current || current.sessionId !== actor.sessionId) throw new Error("Current side ownership has changed");
      if (!target) throw new Error("Target side not found; use an id from cowork_sides");
      if (target.id === actor.id) return current;
      if (target.sessionId !== expectedSessionId) throw new Error("Target ownership changed; read cowork_sides again before taking over");
      if (this.db.prepare("SELECT 1 FROM handoff_tasks WHERE creator=? OR assignee=? LIMIT 1").get(actor.id, actor.id)
        || this.actionRows('active', 'a.owner=?', actor.id).length) {
        throw new Error("Current side already owns tasks. Start a fresh Pi session to take over without losing its access.");
      }
      const now = Date.now();
      const released = !!this.db.prepare(`SELECT 1 FROM handoff_side_sessions
        WHERE side_id=? AND session_id=? AND released_at IS NOT NULL`).get(target.id, target.sessionId);
      const leased = !!this.db.prepare(`SELECT 1 FROM handoff_resume_state
        WHERE side_id=? AND consumer IS NOT NULL AND lease_until>?`).get(target.id, now);
      // An absent lease alone does not mean the host's conversation has ended.
      // Long-lived Desktop/AGY processes require a confirmed release or force.
      if (!options.force && !(released && !leased)) {
        try {
          process.kill(target.pid, 0);
          throw new Error(`Old side process ${target.pid} is still running; release the session or explicitly use force to take over`);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      const at = new Date(now).toISOString();
      this.db.prepare("UPDATE handoff_side_sessions SET released_at=? WHERE side_id=? AND session_id=?").run(at, actor.id, actor.sessionId);
      this.db.prepare("INSERT INTO handoff_side_sessions(session_id,side_id,released_at) VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET released_at=excluded.released_at").run(target.sessionId,target.id,at);
      this.db.prepare("INSERT INTO handoff_side_sessions(session_id,side_id,released_at) VALUES(?,?,NULL) ON CONFLICT(session_id) DO UPDATE SET side_id=excluded.side_id,released_at=NULL").run(actor.sessionId,target.id);
      this.db.prepare("INSERT INTO handoff_side_bindings(side_id,session_id) VALUES(?,NULL) ON CONFLICT(side_id) DO UPDATE SET session_id=NULL").run(actor.id);
      this.db.prepare("INSERT INTO handoff_side_bindings(side_id,session_id) VALUES(?,?) ON CONFLICT(side_id) DO UPDATE SET session_id=excluded.session_id").run(target.id, actor.sessionId);
      this.db.prepare(`UPDATE handoff_sides SET session_id=?,pid=?,worktree=?,branch=?,client_kind=?,
        binding_generation=binding_generation+1 WHERE id=?`).run(actor.sessionId, actor.pid, actor.worktree, actor.branch, current.clientKind ?? null, target.id);
      // Revoke the replaced consumer as well as its session. The inherited side
      // retains its resume preference/cursor; a new host must acquire its own lease.
      this.db.prepare("UPDATE handoff_resume_state SET consumer=NULL,lease_until=0 WHERE side_id=?").run(target.id);
      this.db.prepare("UPDATE handoff_side_sessions SET released_at=? WHERE side_id=? AND session_id=?").run(at,target.id,target.sessionId);
      this.db.prepare("INSERT INTO handoff_side_transfers(side_id,from_session,to_session,actor_side,reason,at) VALUES(?,?,?,?,?,?)").run(target.id, target.sessionId, actor.sessionId, actor.id, reason, at);
      // Auto-archive the 0-task temporary side that performed the takeover so it never lingers as unarchived history.
      this.recordSideArchive(actor.id, actor.sessionId, target.id, `Auto-archived temporary side after taking over ${target.id}`, at);
      this.db.prepare("INSERT INTO handoff_resume_state(side_id,enabled,routing_paused,reason) VALUES(?,0,1,?) ON CONFLICT(side_id) DO UPDATE SET enabled=0,routing_paused=1,consumer=NULL,lease_until=0,reason=excluded.reason")
        .run(actor.id, "接管后自动归档临时侧");
      return this.sideById(target.id)!;
    });
  }

  private recordSideArchive(sideId: string, sessionId: string, actorId: string, reason: string, at: string): void {
    if (!this.db.prepare("SELECT 1 FROM handoff_side_removals WHERE side_id=?").get(sideId)) {
      this.db.prepare("INSERT INTO handoff_side_removals(side_id,session_id,actor,reason,at) VALUES(?,?,?,?,?)")
        .run(sideId, sessionId, actorId, reason, at);
    } else {
      this.db.prepare("INSERT INTO handoff_side_lifecycle(side_id,session_id,action,actor,reason,at) VALUES(?,?,'archive',?,?,?)")
        .run(sideId, sessionId, actorId, reason, at);
    }
  }

  removeSide(actor: Side, targetId: string, expectedSessionId: string, reason: string): Side {
    text(targetId, 'Side id', 256); text(expectedSessionId, 'Expected session id', 256); text(reason, 'Removal reason', 2000);
    return this.transaction(() => {
      const target = this.sideById(targetId, true);
      const current = target?.id === actor.id && target.removedAt ? target : this.currentSides().find(side => side.id === actor.id);
      if (!current || current.sessionId !== actor.sessionId) throw new Error('Current side ownership has changed');
      if (!target) throw new Error('Side not found; read cowork_sides again');
      if (target.sessionId !== expectedSessionId) throw new Error('Side ownership changed; read cowork_sides again');
      if (target.removedAt) return target;
      const at = new Date().toISOString();
      this.recordSideArchive(target.id, target.sessionId, actor.id, reason, at);
      this.db.prepare("UPDATE handoff_side_bindings SET session_id=NULL WHERE side_id=?").run(target.id);
      this.db.prepare("UPDATE handoff_side_sessions SET released_at=? WHERE side_id=? AND session_id=?").run(at,target.id,target.sessionId);
      this.db.prepare("INSERT INTO handoff_resume_state(side_id,enabled,routing_paused,reason) VALUES(?,0,1,?) ON CONFLICT(side_id) DO UPDATE SET enabled=0,routing_paused=1,consumer=NULL,lease_until=0,reason=excluded.reason").run(target.id, '侧已归档');
      this.notifyPeersSideUnavailable(target.id, "archived");
      return { ...target, removedAt: at, availability: "archived" };
    });
  }

  restoreSide(actor: Side, targetId: string, reason = "User restored archived side", rebind = true): Side {
    text(targetId, "Side id", 256);
    text(reason, "Restore reason", 2000);
    return this.transaction(() => {
      const current = this.currentSides().find((side) => side.id === actor.id);
      if (!current || current.sessionId !== actor.sessionId) throw new Error("Current side ownership has changed");
      const target = this.sideById(targetId, true);
      if (!target) throw new Error("Side not found; refresh the side directory");
      const at = new Date().toISOString();
      if (target.removedAt) {
        this.db.prepare("INSERT INTO handoff_side_lifecycle(side_id,session_id,action,actor,reason,at) VALUES(?,?,'restore',?,?,?)")
          .run(target.id, target.sessionId, actor.id, reason, at);
        this.db.prepare("INSERT INTO handoff_resume_state(side_id,enabled,routing_paused,reason) VALUES(?,1,0,NULL) ON CONFLICT(side_id) DO UPDATE SET enabled=1,routing_paused=0,reason=NULL")
          .run(target.id);
      }
      if (rebind) {
        const sessionInUse = this.db.prepare("SELECT 1 FROM handoff_side_bindings WHERE session_id=? AND side_id<>? LIMIT 1").get(target.sessionId, target.id);
        const sessionTransferred = this.db.prepare("SELECT 1 FROM handoff_side_transfers WHERE from_session=? LIMIT 1").get(target.sessionId);
        if (!sessionInUse && !sessionTransferred) {
          this.db.prepare("INSERT INTO handoff_side_bindings(side_id,session_id) VALUES(?,?) ON CONFLICT(side_id) DO UPDATE SET session_id=excluded.session_id")
            .run(target.id, target.sessionId);
          this.db.prepare("INSERT INTO handoff_side_sessions(session_id,side_id,released_at) VALUES(?,?,NULL) ON CONFLICT(session_id) DO UPDATE SET released_at=NULL WHERE side_id=excluded.side_id")
            .run(target.sessionId, target.id);
        }
      }
      return this.sideById(target.id, true)!;
    });
  }

  archiveHistoryBatch(
    actor: Side,
    options: { query?: string; excludeIds?: string[]; reason?: string } = {},
  ): { archivedCount: number; skippedAliveCount: number; remainingUnarchived: number } {
    const query = options.query?.trim() ?? "";
    const reason = text(options.reason ?? "Batch archived inactive historical sides", "Removal reason", 2000);
    const excluded = new Set(options.excludeIds ?? []);
    return this.transaction(() => {
      const current = this.currentSides().find((side) => side.id === actor.id);
      if (!current || current.sessionId !== actor.sessionId) throw new Error("Current side ownership has changed");
      const candidates = this.db.prepare(`SELECT s.id,s.name,s.session_id,s.pid
        FROM handoff_sides s
        WHERE NOT (${isArchivedSql("s.id")})
          AND NOT EXISTS(SELECT 1 FROM handoff_side_bindings b WHERE b.side_id=s.id AND b.session_id IS NOT NULL)
          AND (?='' OR instr(lower(s.name),lower(?))>0 OR instr(lower(s.id),lower(?))>0 OR instr(lower(s.session_id),lower(?))>0)
        ORDER BY s.id`).all(query, query, query, query) as Array<{ id: string; name: string; session_id: string; pid: number }>;

      const at = new Date().toISOString();
      const updateBinding = this.db.prepare("UPDATE handoff_side_bindings SET session_id=NULL WHERE side_id=?");
      const updateSession = this.db.prepare("UPDATE handoff_side_sessions SET released_at=COALESCE(released_at,?) WHERE side_id=? AND session_id=?");
      const upsertResume = this.db.prepare("INSERT INTO handoff_resume_state(side_id,enabled,routing_paused,reason) VALUES(?,0,1,?) ON CONFLICT(side_id) DO UPDATE SET enabled=0,routing_paused=1,consumer=NULL,lease_until=0,reason=excluded.reason");

      let archivedCount = 0;
      let skippedAliveCount = 0;
      for (const row of candidates) {
        if (excluded.has(row.id) || row.id === actor.id) {
          skippedAliveCount++;
          continue;
        }
        this.recordSideArchive(row.id, row.session_id, actor.id, reason, at);
        updateBinding.run(row.id);
        updateSession.run(at, row.id, row.session_id);
        upsertResume.run(row.id, "侧已归档");
        this.notifyPeersSideUnavailable(row.id, "archived");
        archivedCount++;
      }

      const remaining = Number(this.db.prepare(`SELECT COUNT(*) AS total FROM handoff_sides s
        WHERE NOT (${isArchivedSql("s.id")})
          AND NOT EXISTS(SELECT 1 FROM handoff_side_bindings b WHERE b.side_id=s.id AND b.session_id IS NOT NULL)`).get()!.total);
      return { archivedCount, skippedAliveCount, remainingUnarchived: remaining };
    });
  }

  archiveSidesByIds(
    actor: Side,
    sideIds: string[],
    reason = "Batch archived selected sides",
  ): { archivedCount: number; skippedCount: number } {
    text(reason, "Removal reason", 2000);
    const uniqueIds = [...new Set(sideIds.map((id) => String(id).trim()).filter(Boolean))];
    if (!uniqueIds.length) throw new Error("Select at least one side to archive");
    return this.transaction(() => {
      const current = this.currentSides().find((side) => side.id === actor.id);
      if (!current || current.sessionId !== actor.sessionId) throw new Error("Current side ownership has changed");

      const at = new Date().toISOString();
      const updateBinding = this.db.prepare("UPDATE handoff_side_bindings SET session_id=NULL WHERE side_id=?");
      const updateSession = this.db.prepare("UPDATE handoff_side_sessions SET released_at=COALESCE(released_at,?) WHERE side_id=? AND session_id=?");
      const upsertResume = this.db.prepare("INSERT INTO handoff_resume_state(side_id,enabled,routing_paused,reason) VALUES(?,0,1,?) ON CONFLICT(side_id) DO UPDATE SET enabled=0,routing_paused=1,consumer=NULL,lease_until=0,reason=excluded.reason");

      let archivedCount = 0;
      let skippedCount = 0;
      for (const targetId of uniqueIds) {
        const target = this.sideById(targetId, true);
        if (!target || target.removedAt) {
          skippedCount++;
          continue;
        }
        this.recordSideArchive(target.id, target.sessionId, actor.id, reason, at);
        updateBinding.run(target.id);
        updateSession.run(at, target.id, target.sessionId);
        upsertResume.run(target.id, "侧已归档");
        this.notifyPeersSideUnavailable(target.id, "archived");
        archivedCount++;
      }
      return { archivedCount, skippedCount };
    });
  }

  private sideById(id: string, includeRemoved = false): Side | undefined {
    const row = this.db.prepare(`SELECT s.*,b.session_id AS bound_session,${archivedAtSql("s.id")} AS removed_at,rs.enabled AS resume_enabled,rs.routing_paused AS routing_paused,rs.pause_kind AS pause_kind,rs.retry_after AS retry_after,rs.reason AS resume_reason
      FROM handoff_sides s
      LEFT JOIN handoff_side_bindings b ON b.side_id=s.id
      LEFT JOIN handoff_resume_state rs ON rs.side_id=s.id
      WHERE s.id=? AND (? OR NOT (${isArchivedSql("s.id")}))`).get(id, Number(includeRemoved)) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return this.sideFromRow(row);
  }

  private currentSides(): Side[] {
    return this.db.prepare(`SELECT s.*,b.session_id AS bound_session,NULL AS removed_at,rs.enabled AS resume_enabled,rs.routing_paused AS routing_paused,rs.pause_kind AS pause_kind,rs.retry_after AS retry_after,rs.reason AS resume_reason
      FROM handoff_sides s
      JOIN handoff_side_bindings b ON b.side_id=s.id AND b.session_id IS NOT NULL
      LEFT JOIN handoff_resume_state rs ON rs.side_id=s.id
      WHERE NOT (${isArchivedSql("s.id")}) ORDER BY s.name,s.id`).all().map((row) => this.sideFromRow(row as Record<string, unknown>));
  }

  private allSides(includeRemoved = false): Side[] {
    return this.db.prepare(`SELECT s.*,b.session_id AS bound_session,${archivedAtSql("s.id")} AS removed_at,rs.enabled AS resume_enabled,rs.routing_paused AS routing_paused,rs.pause_kind AS pause_kind,rs.retry_after AS retry_after,rs.reason AS resume_reason
      FROM handoff_sides s
      LEFT JOIN handoff_side_bindings b ON b.side_id=s.id
      LEFT JOIN handoff_resume_state rs ON rs.side_id=s.id
      WHERE (? OR NOT (${isArchivedSql("s.id")})) ORDER BY s.name,s.id`).all(Number(includeRemoved)).map((row) => this.sideFromRow(row as Record<string, unknown>));
  }

  sides(includeRemoved = false): Side[] {
    return this.db.prepare(`SELECT s.*,b.session_id AS bound_session,${archivedAtSql("s.id")} AS removed_at,rs.enabled AS resume_enabled,rs.routing_paused AS routing_paused,rs.pause_kind AS pause_kind,rs.retry_after AS retry_after,rs.reason AS resume_reason
      FROM handoff_sides s
      JOIN handoff_side_bindings b ON b.side_id=s.id AND b.session_id IS NOT NULL
      LEFT JOIN handoff_resume_state rs ON rs.side_id=s.id
      WHERE (? OR NOT (${isArchivedSql("s.id")})) ORDER BY s.name,s.id`).all(Number(includeRemoved)).map((row) => this.sideFromRow(row as Record<string, unknown>));
  }

  sideForHumanUi(id: string) {
    const side = this.sideById(id, true);
    if (!side) throw new Error('Side not found; refresh the side directory');
    const openTasks = Number(this.db.prepare(`SELECT COUNT(*) AS total FROM handoff_tasks t
      WHERE (creator=? OR assignee=?) AND COALESCE((SELECT kind FROM handoff_task_events
        WHERE task_id=t.id AND kind IN ('complete','close','reopen','cancel') ORDER BY seq DESC LIMIT 1),'reopen') NOT IN ('close','cancel')`).get(id, id)!.total);
    const totalTasks = Number(this.db.prepare("SELECT COUNT(*) AS total FROM handoff_tasks WHERE creator=? OR assignee=?").get(id, id)!.total);
    const workspaces = Number(this.db.prepare("SELECT COUNT(*) AS total FROM handoff_workspaces WHERE owner=? AND state='active'").get(id)!.total);
    const bound = !!this.db.prepare("SELECT 1 FROM handoff_side_bindings WHERE side_id=? AND session_id IS NOT NULL").get(id);
    return { side, bound, openTasks, totalTasks, workspaces, autoResume: this.resumeStatus(id) };
  }

  historyPageForHumanUi(options: { filter?: "all" | "unarchived" | "archived"; query?: string; limit?: number } = {}): {
    sides: Side[];
    matched: number;
    hasMore: boolean;
    unarchivedTotal: number;
    archivedTotal: number;
  } {
    const filter = options.filter === "unarchived" || options.filter === "archived" ? options.filter : "all";
    const query = (options.query ?? "").trim();
    const limit = options.limit === undefined ? 100 : Math.min(100, Math.max(1, options.limit));
    const filterSql = filter === "unarchived"
      ? `AND NOT (${isArchivedSql("s.id")})`
      : filter === "archived"
        ? `AND (${isArchivedSql("s.id")})`
        : "";
    const base = `FROM handoff_sides s
      LEFT JOIN handoff_side_bindings b ON b.side_id=s.id
      LEFT JOIN handoff_resume_state rs ON rs.side_id=s.id
      WHERE NOT EXISTS(SELECT 1 FROM handoff_side_bindings hb WHERE hb.side_id=s.id AND hb.session_id IS NOT NULL)`;
    const counts = this.db.prepare(`SELECT
      SUM(CASE WHEN NOT (${isArchivedSql("s.id")}) THEN 1 ELSE 0 END) AS unarchived,
      SUM(CASE WHEN (${isArchivedSql("s.id")}) THEN 1 ELSE 0 END) AS archived
      ${base}`).get() as { unarchived?: number | null; archived?: number | null };
    const whereSql = `${base} ${filterSql}
      AND (?='' OR instr(lower(s.name),lower(?))>0 OR instr(lower(s.id),lower(?))>0 OR instr(lower(s.session_id),lower(?))>0)`;
    const matched = Number(this.db.prepare(`SELECT COUNT(*) AS total ${whereSql}`).get(query, query, query, query)!.total);
    const rows = this.db.prepare(`SELECT s.*,b.session_id AS bound_session,${archivedAtSql("s.id")} AS removed_at,rs.enabled AS resume_enabled,rs.routing_paused AS routing_paused,rs.pause_kind AS pause_kind,rs.retry_after AS retry_after,rs.reason AS resume_reason,
      CASE WHEN s.name NOT GLOB 'Pi [0-9]*' THEN 0 ELSE 1 END AS is_default_name,
      CASE WHEN EXISTS(SELECT 1 FROM handoff_tasks t WHERE t.creator=s.id OR t.assignee=s.id) THEN 0 ELSE 1 END AS has_no_tasks
      ${whereSql}
      ORDER BY is_default_name ASC, has_no_tasks ASC, CASE WHEN NOT (${isArchivedSql("s.id")}) THEN 0 ELSE 1 END ASC, removed_at DESC, s.name ASC, s.id ASC
      LIMIT ?`).all(query, query, query, query, limit + 1);
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    return {
      sides: rows.map((row) => this.sideFromRow(row as Record<string, unknown>)),
      matched,
      hasMore,
      unarchivedTotal: Number(counts.unarchived ?? 0),
      archivedTotal: Number(counts.archived ?? 0),
    };
  }

  sidePage(options: SidePageOptions = {}): SidePage {
    const limit = options.limit === undefined ? 30 : integer(options.limit, 'limit', 1);
    if (limit > 100) throw new Error('Limit must not exceed 100');
    const after = options.after === undefined ? '' : text(options.after, 'after', 256);
    const query = options.query === undefined ? '' : text(options.query, 'query', 256);
    const scope = options.scope ?? 'current';
    const scopeSql = scope === 'current'
      ? `AND NOT (${isArchivedSql("s.id")}) AND EXISTS(SELECT 1 FROM handoff_side_bindings cb WHERE cb.side_id=s.id AND cb.session_id IS NOT NULL)`
      : scope === 'history'
        ? 'AND NOT EXISTS(SELECT 1 FROM handoff_side_bindings hb WHERE hb.side_id=s.id AND hb.session_id IS NOT NULL)'
        : '';
    const base = `FROM handoff_sides s LEFT JOIN handoff_side_bindings b ON b.side_id=s.id LEFT JOIN handoff_resume_state rs ON rs.side_id=s.id WHERE s.id>? ${scopeSql}
      AND (instr(lower(s.name),lower(?))>0 OR instr(lower(s.id),lower(?))>0)`;
    const rows = this.db.prepare(`SELECT s.*,b.session_id AS bound_session,${archivedAtSql("s.id")} AS removed_at,rs.enabled AS resume_enabled,rs.routing_paused AS routing_paused,rs.pause_kind AS pause_kind,rs.retry_after AS retry_after,rs.reason AS resume_reason ${base} ORDER BY s.id LIMIT ?`).all(after, query, query, limit + 1);
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    const sides = rows.map(row => this.sideFromRow(row as Record<string, unknown>));
    const counts = this.db.prepare(`SELECT COUNT(*) AS total ${base}`).get('', query, query)!;
    return { sides, nextAfter: hasMore ? sides.at(-1)!.id : null, total: Number(counts.total), matched: Number(counts.total) };
  }

  create(input: CreateInput, actor: string): HandoffTask {
    const to = input.to === undefined ? actor : text(input.to, "Assignee", 256);
    const subject = text(input.subject, "Subject", 160);
    const taskPriority = priority(input.priority ?? "normal");
    const body = text(input.body, "Body", 16000);
    if (!Array.isArray(input.items) || !input.items.length || input.items.length > 50) throw new Error("Provide 1-50 checklist items");
    const items = input.items.map((item) => text(item, "Checklist item", 1000));
    if (input.refs !== undefined && (!Array.isArray(input.refs) || input.refs.length > 20)) throw new Error("At most 20 references are allowed");
    const refs = (input.refs ?? []).map((ref) => text(ref, "Reference", 512));
    if (input.requiresIntegration !== undefined && typeof input.requiresIntegration !== "boolean") throw new Error("requiresIntegration must be boolean");
    const requiresIntegration = input.requiresIntegration ?? false;
    const key = input.idempotencyKey === undefined ? null : text(input.idempotencyKey, "Idempotency key", 160);
    return this.transaction(() => {
      const matches = this.currentSides().filter((side) => side.id === to || side.name === to);
      if (matches.length !== 1) throw new Error("Assignee not found or name is ambiguous; use an id from cowork_sides");
      const assignee = matches[0].id;
      if (assignee !== actor) {
        const paused = this.isRoutingPaused(assignee);
        if (paused.paused) {
          throw new Error(`Assignee side ${matches[0].name} (${assignee}) is paused${paused.reason ? ` (${paused.reason})` : ""}; execute locally or delegate to an available side from cowork_sides`);
        }
      }
      const hash = createHash("sha256").update(JSON.stringify({ assignee, subject, ...(taskPriority !== 'normal' ? { priority: taskPriority } : {}), body, items, refs, ...(requiresIntegration ? { requiresIntegration } : {}) })).digest("hex");
      if (key !== null) {
        const existing = this.db.prepare("SELECT id,payload_hash FROM handoff_tasks WHERE creator=? AND idempotency_key=?").get(actor, key);
        if (existing) {
          if (existing.payload_hash !== hash) throw new Error("Idempotency key is already bound to different content");
          return this.read(Number(existing.id), actor);
        }
      }
      const result = this.db.prepare(`INSERT INTO handoff_tasks(
        creator,assignee,subject,priority,body,items_json,refs_json,created_at,idempotency_key,payload_hash,requires_integration
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(actor, assignee, subject, taskPriority, body, JSON.stringify(items), JSON.stringify(refs), new Date().toISOString(), key, hash, Number(requiresIntegration));
      return this.read(Number(result.lastInsertRowid), actor);
    });
  }

  /** Bounded read-only feed for background memory. Ownership is always SQL-scoped. */
  memoryEvidencePage(actor: string, kind: "tasks" | "events" | "commits", after = 0) {
    integer(after, "memory source offset", 0);
    if (kind === "tasks") return this.db.prepare(`SELECT id AS position,id,subject,body,created_at FROM handoff_tasks
      WHERE id>? AND (creator=? OR assignee=?) ORDER BY id LIMIT 24`).all(after, actor, actor);
    if (kind === "events") return this.db.prepare(`SELECT e.seq AS position,e.task_id,e.kind,e.data_json,e.at,t.subject FROM handoff_task_events e
      JOIN handoff_tasks t ON t.id=e.task_id WHERE e.seq>? AND (t.creator=? OR t.assignee=?) ORDER BY e.seq LIMIT 24`).all(after, actor, actor);
    if (kind !== "commits") throw new Error("Invalid memory source feed");
    return this.db.prepare(`SELECT c.seq AS position,c.seq,c.ledger_id,c.side_id,c.change_kind,c.snapshot_json,c.at,
        json_extract(c.snapshot_json,'$.task_id') AS task_id,
        json_extract(c.snapshot_json,'$.workspace_id') AS workspace_id,
        json_extract(c.snapshot_json,'$.delivery_id') AS delivery_id,
        json_extract(c.snapshot_json,'$.source_kind') AS source_kind,
        json_extract(c.snapshot_json,'$.repo') AS repo,
        json_extract(c.snapshot_json,'$.commit_oid') AS commit_oid,
        json_extract(c.snapshot_json,'$.parent_oids_json') AS parent_oids_json,
        json_extract(c.snapshot_json,'$.subject') AS subject,
        json_extract(c.snapshot_json,'$.author') AS author,
        json_extract(c.snapshot_json,'$.authored_at') AS authored_at,
        json_extract(c.snapshot_json,'$.files_stat_json') AS files_stat_json,
        json_extract(c.snapshot_json,'$.is_superseded') AS is_superseded,
        json_extract(c.snapshot_json,'$.observed_at') AS observed_at
      FROM handoff_commit_change_events c LEFT JOIN handoff_tasks t ON t.id=json_extract(c.snapshot_json,'$.task_id')
      WHERE c.seq>? AND c.side_id=? AND (json_extract(c.snapshot_json,'$.task_id') IS NULL OR t.creator=? OR t.assignee=?)
      ORDER BY c.seq LIMIT 24`).all(after, actor, actor, actor);
  }

  /** Keyset candidates for on-demand memory queries; never reads another side's commits. */
  memoryCommitPage(actor: string, options: {taskId?: number; before?: {at: string; id: string}; limit?: number} = {}) {
    const limit=integer(options.limit??100,"memory commit limit",1,301),params:(string|number)[]=[actor,actor,actor];
    const filters=["c.side_id=?","(c.task_id IS NULL OR t.creator=? OR t.assignee=?)"];
    if(options.taskId!==undefined){this.read(options.taskId,actor);filters.push("c.task_id=?");params.push(options.taskId);}
    if(options.before){filters.push("(c.observed_at<? OR (c.observed_at=? AND c.id<?))");params.push(text(options.before.at,"commit cursor time",64),options.before.at,text(options.before.id,"commit cursor id",128));}
    return this.db.prepare(`SELECT c.* FROM handoff_task_commits c LEFT JOIN handoff_tasks t ON t.id=c.task_id WHERE ${filters.join(" AND ")}
      ORDER BY c.observed_at DESC,c.id DESC LIMIT ?`).all(...params,limit).map(r=>({
        id:String(r.id),taskId:r.task_id===null?null:Number(r.task_id),sideId:String(r.side_id),workspaceId:r.workspace_id as string|null,repo:String(r.repo),
        commitOid:String(r.commit_oid),parentOids:JSON.parse(String(r.parent_oids_json)),subject:String(r.subject),author:String(r.author),authoredAt:String(r.authored_at),
        filesStat:JSON.parse(String(r.files_stat_json)),sourceKind:r.source_kind,deliveryId:r.delivery_id,isSuperseded:!!r.is_superseded,observedAt:String(r.observed_at)}));
  }

  taskCommits(id: number, actor: string) {
    this.read(id, actor); // Task participant authorization also covers commit evidence.
    return readTaskCommits(this.db, id);
  }

  read(id: number, actor: string): HandoffTask {
    integer(id, "task id", 1);
    const row = this.db.prepare("SELECT * FROM handoff_tasks WHERE id=? AND (creator=? OR assignee=?)").get(id, actor, actor);
    if (!row) throw new Error("Task not found or not visible to this side");
    const task = this.taskFromRow(row);
    if (task.state === 'open' && task.assignee.id === actor) {
      const result = this.backgroundResult(id, actor);
      if (result) task.backgroundResult = result;
    }
    return task;
  }

  private actionRows(scope: 'active' | number, where: 'a.owner=? OR t.assignee=?' | 'a.id=?' | 'a.owner=?' | '1', ...params: (string | number)[]) {
    const eventSeq = scope === 'active' ? Number.MAX_SAFE_INTEGER : scope;
    return this.db.prepare(`SELECT a.*,t.assignee, owner.name AS owner_name, owner.pid, requester.name AS requester_name,
      binding.session_id AS bound_session, ${archivedAtSql("a.owner")} AS archived_at,s.enabled,s.routing_paused,s.pause_kind,s.retry_after,r.seq AS result_seq,r.data_json AS result
      FROM handoff_blocker_actions a JOIN handoff_tasks t ON t.id=a.task_id
      JOIN handoff_sides owner ON owner.id=a.owner JOIN handoff_sides requester ON requester.id=t.assignee
      LEFT JOIN handoff_side_bindings binding ON binding.side_id=a.owner
      LEFT JOIN handoff_resume_state s ON s.side_id=a.owner
      LEFT JOIN handoff_task_events r ON r.seq=(SELECT MAX(e.seq) FROM handoff_task_events e
        WHERE e.task_id=a.task_id AND e.kind='action_result' AND json_extract(e.data_json,'$.actionId')=a.id AND e.seq<=?)
      WHERE (${where}) ${scope !== 'active' ? '' : `AND a.id=(SELECT CASE WHEN e.kind='block' THEN json_extract(e.data_json,'$.actionId') END
        FROM handoff_task_events e WHERE e.task_id=a.task_id AND e.kind IN ('block','unblock','complete','close','reopen','cancel') ORDER BY e.seq DESC LIMIT 1)`}`)
      .all(eventSeq, ...params);
  }

  private actionFromRow(row: ReturnType<HandoffStore['actionRows']>[number], through = Number.MAX_SAFE_INTEGER): BlockerAction {
    const inherited = this.db.prepare(`WITH RECURSIVE downstream(id) AS (
      SELECT ? UNION SELECT d.task_id FROM handoff_task_dependencies d JOIN downstream ON downstream.id=d.dependency_id
      WHERE d.block_seq=(SELECT CASE WHEN e.kind='block' THEN e.seq END FROM handoff_task_events e WHERE e.task_id=d.task_id
        AND e.seq<=? AND e.kind IN ('block','unblock','complete','close','reopen','cancel') ORDER BY e.seq DESC LIMIT 1)
    ) SELECT COALESCE((SELECT json_extract(p.data_json,'$.priority') FROM handoff_task_events p WHERE p.task_id=t.id
      AND p.kind='priority' AND p.seq<=? ORDER BY p.seq DESC LIMIT 1),t.priority) AS priority
      FROM downstream JOIN handoff_tasks t ON t.id=downstream.id`).all(row.task_id, through, through);
    const effective = inherited.map(r => priority(r.priority)).reduce<TaskPriority>((max, value) => priorityRank[value] > priorityRank[max] ? value : max, 'low');
    const result = row.result === null ? undefined : JSON.parse(String(row.result)) as { status: 'ready' | 'waiting'; evidence: string; dependencyId?: number; observedSeq?: number };
    const dependencyChanged = result?.dependencyId !== undefined && this.dependencyRevision(result.dependencyId, through) > (result.observedSeq ?? 0);
    const ownerAvailability = this.computeSideAvailability({
      pid: row.pid,
      removed_at: row.archived_at,
      bound_session: row.bound_session,
      resume_enabled: row.enabled,
      routing_paused: row.routing_paused,
      pause_kind: row.pause_kind,
      retry_after: row.retry_after,
    });
    return { id: Number(row.id), taskId: Number(row.task_id), owner: { id: String(row.owner), name: String(row.owner_name) },
      requester: { id: String(row.assignee), name: String(row.requester_name) }, action: String(row.action), expectedResult: String(row.expected_result),
      status: dependencyChanged ? 'pending' : result?.status ?? 'pending', revision: Number(row.result_seq ?? 0), evidence: result?.evidence,
      ...(result?.dependencyId === undefined ? {} : { dependencyId: result.dependencyId }), priority: effective, ownerAvailability };
  }

  // With an actor only their assigned actions are listed. Project-wide is for the human TUI only.
  blockerActions(actor?: string): BlockerAction[] {
    const rows = actor === undefined ? this.actionRows('active', '1') : this.actionRows('active', 'a.owner=?', actor);
    return rows.map(row => this.actionFromRow(row)).sort((a, b) => Number(b.status === 'pending') - Number(a.status === 'pending')
      || priorityRank[b.priority] - priorityRank[a.priority] || a.id - b.id);
  }

  blockerAction(id: number, actor: string): BlockerAction {
    integer(id, 'action id', 1);
    const row = this.actionRows('active', 'a.id=?', id)[0];
    if (!row || (row.owner !== actor && row.assignee !== actor)) throw new Error('No active prerequisite action for this side');
    const action = this.actionFromRow(row);
    if (row.owner !== actor) delete action.dependencyId;
    return action;
  }

  reportBlockerAction(id: number, actor: string, revision: number, status: 'waiting' | 'ready', evidence: string, dependencyId?: number): BlockerAction {
    text(evidence, 'Concrete result evidence or actual obstacle and release condition', 2000);
    integer(revision, 'action revision', 0);
    if (status !== 'ready' && status !== 'waiting') throw new Error('Action result must be ready or waiting');
    if (dependencyId !== undefined) {
      integer(dependencyId, 'action dependency task id', 1);
      if (status !== 'waiting') throw new Error('Only waiting results may name a dependency task');
    }
    return this.transaction(() => {
      const action = this.blockerAction(id, actor);
      if (action.owner.id !== actor) throw new Error('Only the prerequisite action owner can report it');
      if (action.status === status && action.evidence === evidence.trim() && action.dependencyId === dependencyId) return action;
      if (action.revision !== revision) throw new Error('Action result has changed; read the current revision before reporting');
      if (dependencyId !== undefined) this.validateDependency(action.taskId, dependencyId, actor);
      this.db.prepare("INSERT INTO handoff_task_events(task_id,actor,kind,data_json,at) VALUES(?,?,'action_result',?,?)")
        .run(action.taskId, actor, JSON.stringify({ actionId: id, status, evidence: evidence.trim(),
          ...(dependencyId === undefined ? {} : { dependencyId, observedSeq: this.dependencyRevision(dependencyId) }) }), new Date().toISOString());
      return this.blockerAction(id, actor);
    });
  }

  private taskFromRow(row: Record<string, unknown>, sides = this.allSides(true), eventSeq = Number.MAX_SAFE_INTEGER): HandoffTask {
    const task: HandoffTask = {
      id: Number(row.id), kind: row.creator === row.assignee ? "local" : "handoff", creator: sides.find((side) => side.id === row.creator)!,
      assignee: sides.find((side) => side.id === row.assignee)!, subject: String(row.subject), priority: priority(row.priority ?? 'normal'), body: String(row.body),
      refs: JSON.parse(String(row.refs_json)), items: (JSON.parse(String(row.items_json)) as string[]).map((value) => ({ text: value, checked: false })),
      state: "open", block: null, commit: null, summary: null, reviewNote: null, requiresIntegration: !!row.requires_integration, integration: null, createdAt: String(row.created_at),
      events: this.db.prepare("SELECT * FROM handoff_task_events WHERE task_id=? AND seq<=? ORDER BY seq").all(Number(row.id), eventSeq).map((event) => ({
        seq: Number(event.seq), actor: String(event.actor), kind: String(event.kind) as TaskEvent["kind"], data: JSON.parse(String(event.data_json)), at: String(event.at),
      })),
    };
    let blockSeq = 0;
    for (const event of task.events) {
      if (event.kind === "check") task.items[Number(event.data.item) - 1].checked = event.data.checked === true;
      if (event.kind === "block") {
        blockSeq = event.seq;
        const waitingFor = String(event.data.waitingFor);
        const userRequest = typeof event.data.userRequest === "string" && event.data.userRequest.trim()
          ? event.data.userRequest : isUserWaiting(waitingFor) ? String(event.data.reason) : undefined;
        let userAction: UserAction | undefined;
        if (userRequest) {
          try { validateUserRequest(event.data.userRequest, event.data.userAction as UserAction | undefined, waitingFor); userAction = event.data.userAction as UserAction; }
          catch { /* Keep legacy evidence, send it back to Agents for review. */ }
        }
        task.block = {
          reason: String(event.data.reason), waitingFor, ...(userRequest ? { userRequest, ...(userAction ? { userAction } : { userRequestNeedsReview: true }) } : {}),
          dependencies: (event.data.dependencies as { id: number }[]).map((dependency) => dependency.id),
          needsReview: false,
        };
      }
      if (event.kind === "priority") task.priority = priority(event.data.priority);
      if (event.kind === "reply") task.lastReply = { seq: event.seq, actor: event.actor, at: event.at, ...(event.data.inReplyTo ? { inReplyTo: Number(event.data.inReplyTo) } : {}) };
      if (event.kind === "unblock") task.block = null;
      if (event.kind === "complete") {
        task.block = null;
        task.deliveryId = event.data.deliveryId ? String(event.data.deliveryId) : undefined;
        task.state = "completed";
        task.commit = event.data.commit ? String(event.data.commit) : null;
        task.artifactRef = event.data.artifactRef ? String(event.data.artifactRef) : undefined;
        task.summary = String(event.data.summary);
      }
      if (event.kind === "close") { task.state = "closed"; task.reviewNote = String(event.data.note); }
      if (event.kind === "cancel") { task.state = "cancelled"; task.block = null; task.cancellation = { actor: event.actor, reason: String(event.data.reason), at: event.at }; }
      if (event.kind === "integration") { task.integration = event.data as unknown as HandoffTask["integration"]; task.requiresIntegration = true; }
      if (event.kind === "reopen") {
        task.integration = null; task.deliveryId = undefined; task.artifactRef = undefined;
        task.state = "open"; task.block = null; task.commit = null; task.summary = null; task.reviewNote = null;
        task.items.forEach((item) => { item.checked = false; });
      }
    }
    if (task.deliveryId) {
      const d = this.db.prepare('SELECT * FROM handoff_deliveries WHERE id=?').get(task.deliveryId);
      if (!d) throw new Error('Delivery snapshot is missing; preserve the task for reconciliation');
      task.delivery = { id: String(d.id), workspaceId: String(d.workspace_id), base: String(d.base), tip: String(d.tip), tree: String(d.tree), commits: JSON.parse(String(d.commits_json)), files: JSON.parse(String(d.files_json)), digest: String(d.digest) };
    }
    if (task.block) {
      const current = task.events.findLast(event => event.kind === 'block')!;
      if (typeof current.data.actionId === 'number') {
        const action = this.actionRows(eventSeq, 'a.id=?', current.data.actionId)[0];
        if (action) {
          task.block.action = this.actionFromRow(action, eventSeq);
          delete task.block.action.dependencyId;
        }
      }
      if (current.data.external) task.block.external = true;
      else if (!task.block.action && !task.block.userRequest && !task.block.dependencies.length) task.block.untracked = true;
    }
    if (task.block) task.block.needsReview = task.block.action?.status === 'ready' || !!task.block.userRequestNeedsReview || !!this.db.prepare(`SELECT 1 FROM handoff_task_dependencies d
      JOIN handoff_task_events e ON e.task_id=d.dependency_id
      WHERE d.block_seq=? AND e.seq>d.observed_seq AND e.seq<=?
        AND e.kind IN ('complete','close','reopen','cancel','reply') LIMIT 1`).get(blockSeq, eventSeq)
      || !!this.db.prepare(`SELECT 1 FROM handoff_task_events WHERE task_id=? AND kind='reply' AND actor=? AND seq>? AND seq<=? LIMIT 1`)
        .get(task.id, task.creator.id, blockSeq, eventSeq);
    return task;
  }

  list(actor: string, options: { before?: number; limit?: number; activeOnly?: boolean } = {}): { tasks: TaskSummary[]; nextBefore: number | null } {
    const limit = options.limit === undefined ? 30 : integer(options.limit, "limit", 1);
    if (limit > 100) throw new Error("Limit must not exceed 100");
    const before = options.before === undefined ? Number.MAX_SAFE_INTEGER : integer(options.before, "before", 1);
    const rows = this.db.prepare(`SELECT id FROM handoff_tasks WHERE (creator=? OR assignee=?) AND id<?
      ORDER BY id DESC`).all(actor, actor, before);
    const tasks: TaskSummary[] = [];
    for (const row of rows) {
      const { body: _body, events: _events, ...task } = this.read(Number(row.id), actor);
      if (options.activeOnly && (task.state === "closed" || task.state === "cancelled")) continue;
      tasks.push(task);
      if (tasks.length > limit) break;
    }
    const hasMore = tasks.length > limit;
    if (hasMore) tasks.pop();
    return { tasks, nextBefore: hasMore ? tasks.at(-1)!.id : null };
  }

  // Human-only TUI data: never expose this project-wide query as an agent tool.
  listForHumanUi(options: { actor?: string; after?: number; limit?: number; sort?: "id" | "pending" | "reviewed"; snapshot?: HumanTaskSnapshot } = {}): { tasks: HandoffTask[]; nextAfter: number | null; snapshot: HumanTaskSnapshot } {
    const limit = options.limit === undefined ? 30 : integer(options.limit, "limit", 1);
    if (limit > 100) throw new Error("Limit must not exceed 100");
    const after = options.after === undefined ? 0 : integer(options.after, "after", 0);
    let snapshot = options.snapshot;
    if (!snapshot) {
      // Capture only order and event watermark. Immutable task/event records let later
      // pages render the same view while other processes complete or return tasks.
      this.db.exec("BEGIN");
      try {
        const eventSeq = Number(this.db.prepare("SELECT COALESCE(MAX(seq),0) AS seq FROM handoff_task_events").get()!.seq);
        const priorityAtSnapshot = "COALESCE((SELECT json_extract(p.data_json,'$.priority') FROM handoff_task_events p WHERE p.task_id=t.id AND p.kind='priority' AND p.seq<=? ORDER BY p.seq DESC LIMIT 1),t.priority)";
        const priorityRank = `CASE ${priorityAtSnapshot} WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 WHEN 'normal' THEN 2 ELSE 1 END`;
        const userRequestAtSnapshot = `CASE WHEN e.kind='block' AND ${userActionEvidenceSql} THEN 1 ELSE 0 END`;
        const order = options.sort === "pending"
          ? "user_request_rank DESC, state_rank ASC, priority_rank DESC, id ASC"
          : options.sort === "reviewed"
            ? "user_request_rank DESC, state_rank DESC, priority_rank DESC, id ASC"
            : "user_request_rank DESC, priority_rank DESC, id ASC";
        const rows = this.db.prepare(`SELECT t.id, ${priorityRank} AS priority_rank, ${userRequestAtSnapshot} AS user_request_rank, CASE e.kind
          WHEN 'close' THEN 3 WHEN 'cancel' THEN 3 WHEN 'complete' THEN 1 WHEN 'block' THEN
            CASE WHEN (NOT COALESCE(${userActionEvidenceSql},0) AND (
              length(trim(COALESCE(json_extract(e.data_json,'$.userRequest'),'')))>0
              OR lower(COALESCE(json_extract(e.data_json,'$.waitingFor'),'')) LIKE '%user%'
              OR COALESCE(json_extract(e.data_json,'$.waitingFor'),'') LIKE '%用户%'
              OR lower(COALESCE(json_extract(e.data_json,'$.waitingFor'),'')) LIKE '%manual test%'
              OR COALESCE(json_extract(e.data_json,'$.waitingFor'),'') LIKE '%人工测试%'
              OR COALESCE(json_extract(e.data_json,'$.waitingFor'),'') LIKE '%手工测试%')) OR EXISTS(SELECT 1 FROM handoff_task_dependencies d
              JOIN handoff_task_events changed ON changed.task_id=d.dependency_id
              WHERE d.block_seq=e.seq AND changed.seq>d.observed_seq AND changed.seq<=?
                AND changed.kind IN ('complete','close','reopen','cancel')) THEN 0 ELSE 2 END
          ELSE 0 END AS state_rank
        FROM handoff_tasks t LEFT JOIN handoff_task_events e ON e.seq=(
          SELECT seq FROM handoff_task_events WHERE task_id=t.id AND seq<=?
            AND kind IN ('block','unblock','complete','close','reopen','cancel') ORDER BY seq DESC LIMIT 1)
        ${options.actor === undefined ? "" : "WHERE creator=? OR assignee=?"} ORDER BY ${order}`)
          .all(eventSeq, eventSeq, eventSeq, ...(options.actor === undefined ? [] : [options.actor, options.actor]));
        const userRequestScope = options.actor === undefined ? "" : " AND (t.creator=? OR t.assignee=?)";
        const userCounts = this.db.prepare(`SELECT COUNT(*) AS count FROM handoff_tasks t
          JOIN handoff_task_events e ON e.seq=(SELECT seq FROM handoff_task_events WHERE task_id=t.id AND seq<=?
            AND kind IN ('block','unblock','complete','close','reopen','cancel') ORDER BY seq DESC LIMIT 1)
          WHERE e.kind='block' AND ${userRequestAtSnapshot}${userRequestScope}`).get(eventSeq, ...(options.actor === undefined ? [] : [options.actor, options.actor]))!;
        snapshot = { ids: rows.map((row) => Number(row.id)), eventSeq, actor: options.actor, userRequestCount: Number(userCounts.count) };
        this.db.exec("COMMIT");
      } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    }
    if (snapshot.actor !== options.actor) throw new Error("Task snapshot belongs to another view; refresh the panel");
    const cursor = after === 0 ? -1 : snapshot.ids.indexOf(after);
    if (after !== 0 && cursor === -1) throw new Error("Unknown task cursor; refresh the panel");
    const ids = snapshot.ids.slice(cursor + 1, cursor + 1 + limit);
    const sides = ids.length ? this.allSides(true) : [];
    const rows = ids.length ? this.db.prepare(`SELECT * FROM handoff_tasks WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids) : [];
    const byId = new Map(rows.map((row) => [Number(row.id), row]));
    const tasks = ids.map((id) => this.taskFromRow(byId.get(id)!, sides, snapshot.eventSeq));
    return { tasks, snapshot, nextAfter: cursor + 1 + limit < snapshot.ids.length ? tasks.at(-1)!.id : null };
  }

  private update(id: number, actor: string, kind: TaskEvent["kind"], data: Record<string, unknown>, validate: (task: HandoffTask) => boolean): HandoffTask {
    return this.transaction(() => {
      const task = this.read(id, actor);
      if (!validate(task)) return task;
      this.db.prepare("INSERT INTO handoff_task_events(task_id,actor,kind,data_json,at) VALUES(?,?,?,?,?)")
        .run(id, actor, kind, JSON.stringify(data), new Date().toISOString());
      return this.read(id, actor);
    });
  }

  setPriority(id: number, actor: string, value: TaskPriority): HandoffTask {
    const next = priority(value);
    return this.update(id, actor, "priority", { priority: next }, task => {
      if (task.state === "closed" || task.state === "cancelled") throw new Error(`Cannot change priority of a ${task.state} task`);
      return task.priority !== next;
    });
  }
  private dependencyRevision(id: number, through = Number.MAX_SAFE_INTEGER): number {
    return Number(this.db.prepare(`SELECT COALESCE(MAX(seq),0) AS seq FROM handoff_task_events
      WHERE task_id=? AND seq<=? AND kind IN ('complete','close','reopen','cancel','reply')`).get(id, through)!.seq);
  }

  private validateDependency(from: number, to: number, actor: string): void {
    if (from === to) throw new Error('A task cannot depend on itself or on the task requesting its action');
    this.read(to, actor); // A dependency never grants access to someone else's task.
    const cycle = this.db.prepare(`WITH RECURSIVE reachable(id) AS (
      SELECT ? UNION SELECT d.dependency_id FROM reachable x JOIN handoff_task_dependencies d ON d.task_id=x.id
      WHERE d.block_seq=(SELECT seq FROM handoff_task_events WHERE task_id=d.task_id
        AND kind IN ('block','unblock','complete','close','reopen','cancel') ORDER BY seq DESC LIMIT 1)
      UNION SELECT json_extract(r.data_json,'$.dependencyId') FROM reachable x
      JOIN handoff_blocker_actions a ON a.task_id=x.id AND a.id=(SELECT CASE WHEN e.kind='block' THEN json_extract(e.data_json,'$.actionId') END
        FROM handoff_task_events e WHERE e.task_id=x.id AND e.kind IN ('block','unblock','complete','close','reopen','cancel') ORDER BY e.seq DESC LIMIT 1)
      JOIN handoff_task_events r ON r.seq=(SELECT MAX(e.seq) FROM handoff_task_events e WHERE e.task_id=x.id
        AND e.kind='action_result' AND json_extract(e.data_json,'$.actionId')=a.id)
      WHERE json_type(r.data_json,'$.dependencyId')='integer'
    ) SELECT 1 FROM reachable WHERE id=? LIMIT 1`).get(to, from);
    if (cycle) throw new Error('Dependency would create a cycle; record the independently executable first step instead');
  }

  block(id: number, actor: string, reason: string, waitingFor: string, dependencyIds: number[] = [], userRequest?: string, userAction?: UserAction, action?: BlockerActionInput, external = false, withdrawAction = false): HandoffTask {
    text(reason, "Block reason and recovery condition", 2000);
    text(waitingFor, "Waiting for", 160);
    if (userRequest !== undefined) { text(userRequest, "User action request", 1000); userRequest = userRequest.trim(); }
    if (isUserWaiting(waitingFor) && !userRequest) throw new Error('userRequest is required when waiting for user action; do not turn routine work into approval requests');
    if (userRequest) validateUserRequest(userRequest, userAction, waitingFor);
    else if (userAction) throw new Error('userAction requires an explicit userRequest');
    const effectiveUserRequest = userRequest;
    if (action && (userRequest || external)) throw new Error('An internal action cannot be a user or external request');
    if (action) {
      text(action.owner, 'Exact action owner side ID', 256);
      text(action.action, 'Concrete prerequisite action', 1000);
      text(action.expectedResult, 'Expected prerequisite result', 1000);
      if (action.owner === actor) throw new Error('Do your own executable prerequisite instead of waiting for yourself');
    }
    if (!Array.isArray(dependencyIds) || dependencyIds.length > 20) throw new Error("At most 20 dependencies are allowed");
    if (external && (userRequest || dependencyIds.length)) throw new Error('Use external only for an untracked condition outside CoWork, not for user requests or task dependencies');
    dependencyIds.forEach((dependency) => integer(dependency, "dependency id", 1));
    if (new Set(dependencyIds).size !== dependencyIds.length) throw new Error("Dependency ids must be unique");
    return this.transaction(() => {
      const task = this.read(id, actor);
      if (task.assignee.id !== actor || task.state !== "open") throw new Error("Only the assignee can block an open task");
      const dependencies = dependencyIds.map((dependency) => {
        this.validateDependency(id, dependency, actor);
        return { id: dependency, seq: this.dependencyRevision(dependency) };
      }).sort((a, b) => a.id - b.id);
      if (external && this.sides().some(side => [side.id, side.name, side.name.split(' · ', 1)[0]].includes(waitingFor.trim()))) {
        throw new Error('A registered side is not an external dependency; use a task dependency or internalAction');
      }
      const existing = task.block?.action;
      if (existing && !action && !withdrawAction) throw new Error('Keep the existing internalAction or explicitly withdraw it with withdrawAction=true');
      if (withdrawAction && action) throw new Error('Cannot withdraw and set an internalAction together');
      let actionId: number | null | undefined = existing ? null : undefined;
      if (action) {
        const ownerSide = this.sideById(action.owner);
        if (!ownerSide) throw new Error('Unknown or removed action owner; use an exact ID from cowork_sides');
        const sameExisting = existing?.owner.id === action.owner && existing.action === action.action.trim() && existing.expectedResult === action.expectedResult.trim();
        if (!sameExisting) {
          const ownerPaused = this.isRoutingPaused(action.owner);
          if (ownerPaused.paused) {
            throw new Error(`Action owner side ${ownerSide.name} (${action.owner}) is paused${ownerPaused.reason ? ` (${ownerPaused.reason})` : ""}; do it locally, withdrawAction, or assign an available side from cowork_sides`);
          }
        }
        if (sameExisting) actionId = existing.id;
        else actionId = Number(this.db.prepare('INSERT INTO handoff_blocker_actions(task_id,owner,action,expected_result) VALUES(?,?,?,?)')
          .run(id, action.owner, action.action.trim(), action.expectedResult.trim()).lastInsertRowid);
      }
      const data = { reason, waitingFor, dependencies, ...(actionId === undefined ? {} : { actionId }), ...(external ? { external } : {}),
        ...(effectiveUserRequest ? { userRequest: effectiveUserRequest, userAction: { kind: userAction!.kind, limitation: userAction!.limitation } } : {}) };
      const previous = task.events.findLast((event) => event.kind === "block");
      if (task.block && JSON.stringify(previous?.data) === JSON.stringify(data)) return task;
      const event = this.db.prepare("INSERT INTO handoff_task_events(task_id,actor,kind,data_json,at) VALUES(?,?,'block',?,?)")
        .run(id, actor, JSON.stringify(data), new Date().toISOString());
      const blockSeq = Number(event.lastInsertRowid);
      if (effectiveUserRequest) {
        for (const sideId of new Set([task.creator.id, task.assignee.id])) {
          this.db.prepare("INSERT OR IGNORE INTO handoff_user_request_notifications(task_id,block_seq,side_id) VALUES(?,?,?)")
            .run(id, blockSeq, sideId);
        }
      }
      return this.read(id, actor);
    });
  }

  reply(id: number, actor: string, message: string, idempotencyKey: string, inReplyTo?: number): HandoffTask {
    text(message, "Reply message", 4000);
    text(idempotencyKey, "Reply idempotency key", 160);
    if (inReplyTo !== undefined) integer(inReplyTo, "reply seq", 1);
    return this.update(id, actor, "reply", { message, idempotencyKey, ...(inReplyTo !== undefined ? { inReplyTo } : {}) }, (task) => {
      const previous = task.events.find(event => event.kind === "reply" && event.actor === actor && event.data.idempotencyKey === idempotencyKey);
      if (previous) {
        if (previous.data.message !== message || previous.data.inReplyTo !== inReplyTo) throw new Error("Reply idempotency key is already bound to different content");
        return false;
      }
      if (task.state === "closed" || task.state === "cancelled") throw new Error(`Cannot reply to a ${task.state} task; create a new authorized task instead`);
      if (inReplyTo !== undefined && !task.events.some(event => event.seq === inReplyTo && event.kind === "reply" && event.actor !== actor)) throw new Error("inReplyTo must name a peer reply on this task");
      return true;
    });
  }

  unblock(id: number, actor: string, note: string, actionRevision?: number): HandoffTask {
    text(note, "Unblock evidence", 2000);
    if (actionRevision !== undefined) integer(actionRevision, 'action revision', 1);
    return this.update(id, actor, "unblock", { note, actionRevision }, (task) => {
      if (task.assignee.id !== actor || task.state !== "open") throw new Error("Only the assignee can unblock an open task");
      const action = task.block?.action;
      if (action && (action.status !== 'ready' || action.revision !== actionRevision) || !action && actionRevision !== undefined) {
        throw new Error('Verify the current ready action result and supply its revision before unblocking');
      }
      return task.block !== null;
    });
  }

  check(id: number, actor: string, item: number, checked: boolean): HandoffTask {
    integer(item, "checklist item", 1);
    if (typeof checked !== "boolean") throw new Error("checked must be boolean");
    return this.update(id, actor, "check", { item, checked }, (task) => {
      if (task.assignee.id !== actor || task.state !== "open") throw new Error("Only the assignee can check items on an open task");
      if (item > task.items.length) throw new Error("Unknown checklist item");
      return task.items[item - 1].checked !== checked;
    });
  }

  complete(id: number, actor: string, commit: string | null, summary: string, deliveryId?: string, artifactRef?: string): HandoffTask {
    text(summary, "Completion summary", 4000);
    if (commit !== null && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new Error("A full Git commit hash is required");
    if (artifactRef !== undefined) text(artifactRef, "Artifact reference", 512);
    return this.update(id, actor, "complete", { commit, summary, ...(deliveryId ? { deliveryId } : {}), ...(artifactRef ? { artifactRef } : {}) }, (task) => {
      if (task.assignee.id !== actor) throw new Error("Only the assignee can complete this task");
      if (commit === null && task.requiresIntegration) throw new Error("Code tasks (requiresIntegration=true) require a real Git commit hash");
      if (task.state === "completed" && task.commit === commit && task.summary === summary && task.artifactRef === artifactRef) return false;
      if (task.state !== "open" || task.items.some((item) => !item.checked)) throw new Error("Check every item before completing an open task");
      if (task.block) throw new Error("Recheck dependencies and unblock the task before completing it");
      if (deliveryId) {
        if (!commit) throw new Error("Delivery snapshot requires a commit hash");
        const delivery = this.db.prepare('SELECT d.tip,w.owner FROM handoff_deliveries d JOIN handoff_workspaces w ON w.id=d.workspace_id WHERE d.id=?').get(deliveryId);
        if (!delivery || delivery.tip !== commit || delivery.owner !== actor) throw new Error('Delivery snapshot must match this side and commit');
      }
      return true;
    });
  }

  closeTask(id: number, actor: string, reviewedCommit: string | null, note: string): HandoffTask {
    text(note, "Review note", 4000);
    const data: Record<string, unknown> = { commit: reviewedCommit, note };
    return this.update(id, actor, "close", data, (task) => {
      if (task.state === "cancelled") throw new Error("Cannot close a cancelled task");
      if ((task.commit ?? null) !== (reviewedCommit ?? null)) throw new Error("Reviewed commit must match the completed commit");
      if (task.state === "closed") return false;
      if (task.state !== "completed") throw new Error("The assignee must complete the task before review closure");
      if (task.requiresIntegration) {
        if (!reviewedCommit || task.integration?.state !== "pushed" || task.integration.commit !== reviewedCommit || !task.integration.mainCommit) throw new Error("Integrate and push the reviewed commit before closing this code task");
        data.mainCommit = task.integration.mainCommit;
        data.jobId = task.integration.jobId;
      }
      data.reviewMode = task.assignee.id === actor ? "self" : "peer";
      return true;
    });
  }

  cancel(id: number, actor: string, reason: string): HandoffTask {
    text(reason, "Cancellation reason", 2000);
    return this.update(id, actor, "cancel", { reason }, (task) => {
      if (task.state === "cancelled") {
        if (task.cancellation?.reason !== reason) throw new Error("Task was already cancelled with a different reason");
        return false;
      }
      if (task.state === "closed") throw new Error("Cannot cancel a closed task");
      if (task.integration && task.integration.state !== "blocked") throw new Error("Cannot cancel queued/running or pushed code; preserve it and wait for integration, or create a corrective task");
      return true;
    });
  }

  reopen(id: number, actor: string, note: string): HandoffTask {
    text(note, "Return reason", 4000);
    return this.update(id, actor, "reopen", { note }, (task) => {
      if (task.creator.id !== actor || task.state !== "completed") throw new Error("Only the creator can return a completed task for changes");
      if (task.integration?.state === "queued" || task.integration?.state === "running") throw new Error("Integration is queued/running; wait for its result before returning changes");
      if (task.integration?.state === "pushed") throw new Error("Already integrated code requires a new corrective task, not reopening the delivered commit");
      if (task.assignee.id !== actor && !this.isSideArchived(task.assignee.id)) {
        const paused = this.isRoutingPaused(task.assignee.id);
        if (paused.paused) {
          throw new Error(`Cannot return work to paused side ${task.assignee.name} (${task.assignee.id})${paused.reason ? ` (${paused.reason})` : ""}; handle locally or create a new task for an available side`);
        }
      }
      return true;
    });
  }

  status(actor: string): Record<string, unknown> {
    const visible = this.db.prepare("SELECT COUNT(*) AS total FROM handoff_tasks WHERE creator=? OR assignee=?").get(actor, actor)!;
    return {
      extensionVersion: HANDOFF_EXTENSION_VERSION, dbPath: this.dbPath, visibleTasks: Number(visible.total),
      autoResume: this.resumeStatus(actor),
      integrity: String(Object.values(this.db.prepare("PRAGMA integrity_check").get()!)[0]),
      takeovers: this.db.prepare("SELECT * FROM handoff_side_transfers WHERE side_id=? ORDER BY seq").all(actor),
    };
  }
}
