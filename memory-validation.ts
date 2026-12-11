import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { MemorySourceRef, EpisodeInput, NoteInput, CursorKey, ContextSourceRange, InjectionKey, MemoryPageOptions, MemoryScope, FactClaim } from "./memory-types.ts";

export type Row = Record<string, unknown>;
export const episodeKeys = ["taskId", "role", "goal", "summaryShort", "summaryDetail", "approach", "rationale", "failedAttempts", "validation", "scope", "nextStep", "sourceRefs", "modelId", "applicability"];
export const noteKeys = ["kind", "content", "scope", "verifiedBy", "sourceRefs", "applicability", "topicKey", "claim"];
export const noteKinds = ["fact", "rule", "role", "decision", "procedure", "pitfall", "checkpoint"] as const;
const jobStatuses = ["pending", "running", "done", "failed"] as const;
export function object(value: unknown, keys: readonly string[], name: string): asserts value is Row {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype
      || Object.keys(value).some(key => !keys.includes(key))) throw new Error(`Invalid ${name} fields`);
}
export function text(value: unknown, name: string, max = 32768, allowEmpty = false): string {
  if (typeof value !== "string" || value.length > max || (!allowEmpty && !value.trim()) || value.includes("\0")) throw new Error(`Invalid ${name}`);
  return value;
}
export function integer(value: unknown, name: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`);
  return value;
}
export function choice<T extends string>(value: unknown, choices: readonly T[], name: string): T {
  if (!choices.includes(value as T)) throw new Error(`Invalid ${name}`);
  return value as T;
}
export function nullableText(value: unknown, name: string, max: number): string | null {
  return value === undefined || value === null ? null : text(value, name, max);
}
export function boundedArray<T>(value: unknown, name: string, validate: (entry: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > 64) throw new Error(`Invalid ${name}: maximum 64 entries`);
  const result = Array.from(value, validate);
  if (JSON.stringify(result).length > 32768) throw new Error(`${name} exceeds 32768 serialized characters`);
  return result;
}
export function sourceRefs(value: unknown): MemorySourceRef[] {
  return boundedArray<MemorySourceRef>(value, "sourceRefs", entry => {
    object(entry, ["kind", "taskId", "commitOid", "sessionId", "messageId", "logPath", "path", "startLine", "endLine", "id", "eventSeq", "version", "ledgerId"], "sourceRef");
    switch (entry.kind) {
      case "task":
        object(entry, ["kind", "taskId"], "task sourceRef");
        return { kind: "task", taskId: integer(entry.taskId, "taskId", 1) };
      case "event":
        object(entry, ["kind", "taskId", "eventSeq"], "event sourceRef");
        return { kind: "event", taskId: integer(entry.taskId, "taskId", 1), eventSeq: integer(entry.eventSeq, "eventSeq", 1) };
      case "evidence":
        object(entry, ["kind", "id"], "evidence sourceRef");
        return { kind: "evidence", id: text(entry.id, "evidence id", 128) };
      case "record":
        object(entry, ["kind", "id", "version"], "record sourceRef");
        return { kind: "record", id: text(entry.id, "record id", 128), version: integer(entry.version, "version", 1) };
      case "commit": {
        object(entry, ["kind", "commitOid", "taskId", "ledgerId"], "commit sourceRef");
        const commitOid = text(entry.commitOid, "commitOid", 64);
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commitOid)) throw new Error("Invalid full commitOid");
        return { kind: "commit", commitOid, ...(entry.ledgerId === undefined ? {} : { ledgerId: text(entry.ledgerId, "ledgerId", 128) }), ...(entry.taskId === undefined ? {} : { taskId: integer(entry.taskId, "taskId", 1) }) };
      }
      case "message":
        object(entry, ["kind", "sessionId", "messageId", "logPath"], "message sourceRef");
        return { kind: "message", sessionId: text(entry.sessionId, "sessionId", 256), messageId: text(entry.messageId, "messageId", 256),
          ...(entry.logPath === undefined ? {} : { logPath: text(entry.logPath, "logPath", 4096) }) };
      case "file": {
        object(entry, ["kind", "path", "startLine", "endLine"], "file sourceRef");
        const startLine = entry.startLine === undefined ? undefined : integer(entry.startLine, "startLine", 1);
        const endLine = entry.endLine === undefined ? undefined : integer(entry.endLine, "endLine", startLine ?? 1);
        if (endLine !== undefined && startLine === undefined) throw new Error("endLine requires startLine");
        return { kind: "file", path: text(entry.path, "path", 4096), ...(startLine === undefined ? {} : { startLine }), ...(endLine === undefined ? {} : { endLine }) };
      }
      case "episode": case "note":
        object(entry, ["kind", "id"], "memory sourceRef");
        return { kind: entry.kind, id: text(entry.id, "sourceRef id", 128) };
      default: throw new Error("Invalid sourceRef kind");
    }
  });
}
/** Identity, not evidence metadata: log relocation and commit task association do not
 * change a source. File paths are normalized lexically (POSIX), without cwd/symlink
 * resolution or case folding; line bounds remain part of the identity. */
export function canonicalSource(ref: MemorySourceRef): MemorySourceRef {
  switch (ref.kind) {
    case "task": return { kind: "task", taskId: ref.taskId };
    case "event": return { kind: "event", taskId: ref.taskId, eventSeq: ref.eventSeq };
    case "evidence": return { kind: "evidence", id: ref.id };
    case "record": return { kind: "record", id: ref.id, version: ref.version };
    case "commit": return { kind: "commit", commitOid: ref.commitOid };
    case "message": return { kind: "message", sessionId: ref.sessionId, messageId: ref.messageId };
    case "file": return { kind: "file", path: posix.normalize(ref.path),
      ...(ref.startLine === undefined ? {} : { startLine: ref.startLine }), ...(ref.endLine === undefined ? {} : { endLine: ref.endLine }) };
    case "episode": case "note": return { kind: ref.kind, id: ref.id };
  }
}
export function sourceFingerprint(ref: MemorySourceRef): string {
  return createHash("sha256").update(JSON.stringify(["memory-source-v1", canonicalSource(ref)])).digest("hex");
}
/** Every cited event also depends on the historical task-wide forgetting identity. */
export function barrierAliases(ref: MemorySourceRef): MemorySourceRef[] {
  return ref.kind === "event" ? [ref, { kind: "task", taskId: ref.taskId }] : [ref];
}
/** Historical collector keys, shared by explicit import and the runtime replay gate. */
export function legacyHostCollectionKeys(hostKind: string, sessionId: string, logPath: string): string[] {
  const keys = [`host:${hostKind}:${sessionId}:${logPath}`];
  if (hostKind === "desktop-ssh" && /^ssh-client:.+\.jsonl$/.test(logPath)) keys.push(`host:desktop-ssh:${sessionId}:${logPath.slice(11,-6)}`);
  return keys;
}
export function mergeSources(oldRefs: MemorySourceRef[], newRefs: MemorySourceRef[]): MemorySourceRef[] {
  return sourceRefs([...new Map([...oldRefs, ...newRefs].map(ref => [JSON.stringify(ref), ref])).values()]);
}
export function episodeInput(input: EpisodeInput) {
  object(input, episodeKeys, "episode");
  return {
    applicability: memoryScope(input.applicability),
    taskId: input.taskId == null ? null : integer(input.taskId, "taskId", 1),
    role: text(input.role, "role", 2048), goal: text(input.goal, "goal", 8192), summaryShort: text(input.summaryShort, "summaryShort", 2048),
    summaryDetail: text(input.summaryDetail ?? "", "summaryDetail", 32768, true), approach: text(input.approach ?? "", "approach", 8192, true),
    rationale: text(input.rationale ?? "", "rationale", 8192, true), scope: text(input.scope ?? "", "scope", 2048, true), nextStep: text(input.nextStep ?? "", "nextStep", 8192, true),
    modelId: nullableText(input.modelId, "modelId", 256), sourceRefs: sourceRefs(input.sourceRefs === undefined ? [] : input.sourceRefs),
    failedAttempts: boundedArray(input.failedAttempts === undefined ? [] : input.failedAttempts, "failedAttempts", entry => {
      object(entry, ["approach", "outcome"], "failedAttempt");
      return { approach: text(entry.approach, "attempt approach", 8192), outcome: text(entry.outcome, "attempt outcome", 8192) };
    }),
    validation: boundedArray(input.validation === undefined ? [] : input.validation, "validation", entry => {
      object(entry, ["check", "result", "detail"], "validation");
      return { check: text(entry.check, "check", 4096), result: choice(entry.result, ["passed", "failed", "skipped"], "result"),
        ...(entry.detail === undefined ? {} : { detail: text(entry.detail, "detail", 8192) }) };
    }),
  };
}
export function noteInput(input: NoteInput) {
  object(input, noteKeys, "note");
  return { applicability: memoryScope(input.applicability), topicKey: nullableText(input.topicKey, "topicKey", 512), claim: input.claim === undefined ? undefined : factClaim(input.claim), kind: choice(input.kind, noteKinds, "note kind"), content: text(input.content, "content"), scope: text(input.scope ?? "", "scope", 2048, true),
    verifiedBy: nullableText(input.verifiedBy, "verifiedBy", 512), sourceRefs: sourceRefs(input.sourceRefs === undefined ? [] : input.sourceRefs) };
}
export function cursorKey(input: CursorKey): CursorKey {
  return { sessionId: text(input.sessionId, "sessionId", 256), hostKind: text(input.hostKind, "hostKind", 128), logPath: text(input.logPath, "logPath", 4096) };
}
export function ranges(input: unknown): ContextSourceRange[] {
  return boundedArray(input, "sourceRange", entry => {
    object(entry, ["sessionId", "hostKind", "logPath", "startByte", "endByte", "firstMessageId", "lastMessageId"], "sourceRange");
    const startByte = integer(entry.startByte, "startByte");
    return { ...cursorKey(entry as unknown as CursorKey), startByte, endByte: integer(entry.endByte, "endByte", startByte),
      ...(entry.firstMessageId === undefined ? {} : { firstMessageId: text(entry.firstMessageId, "firstMessageId", 256) }),
      ...(entry.lastMessageId === undefined ? {} : { lastMessageId: text(entry.lastMessageId, "lastMessageId", 256) }) };
  });
}
export function injectionKey(input: InjectionKey): InjectionKey {
  object(input, ["bindingGeneration", "sessionId", "snapshotHash"], "injection");
  const snapshotHash = text(input.snapshotHash, "snapshotHash", 64);
  if (!/^[a-f0-9]{64}$/.test(snapshotHash)) throw new Error("snapshotHash must be a SHA-256 hex digest");
  return { bindingGeneration: integer(input.bindingGeneration, "bindingGeneration"), sessionId: text(input.sessionId, "sessionId", 256), snapshotHash };
}
export function pageOptions(options: MemoryPageOptions): { limit: number; offset: number } {
  return { limit: integer(options.limit ?? 30, "limit", 1, 100), offset: integer(options.offset ?? 0, "offset") };
}
export function inactiveOption(options: { includeInactive?: boolean }): boolean {
  object(options, ["includeInactive"], "read options");
  if (options.includeInactive !== undefined && typeof options.includeInactive !== "boolean") throw new Error("Invalid includeInactive");
  return options.includeInactive ?? false;
}

export function canonical(value: unknown): string {
  const visit = (v: unknown, depth = 0): unknown => {
    if (depth > 24) throw new Error("JSON nesting limit exceeded");
    if (v === null || typeof v === "boolean" || typeof v === "string") return v;
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (Array.isArray(v)) return Array.from(v, e => visit(e, depth + 1));
    if (v && typeof v === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(v))) {
      return Object.fromEntries(Object.keys(v).sort().map(k => [k, visit((v as Row)[k], depth + 1)]));
    }
    throw new Error("Invalid canonical JSON value");
  };
  return JSON.stringify(visit(value));
}
export function hash(value: unknown): string { return createHash("sha256").update(typeof value === "string" ? value : canonical(value)).digest("hex"); }
export function sha(value: unknown, name = "hash"): string {
  const result = text(value, name, 64); if (!/^[a-f0-9]{64}$/.test(result)) throw new Error(`Invalid ${name}`); return result;
}
export function memoryScope(value: unknown): MemoryScope {
  if (value === undefined) return { kind: "side", key: "this-side", conditions: {}, validFromMs: 0, validUntilMs: null };
  object(value, ["kind", "key", "conditions", "validFromMs", "validUntilMs"], "applicability");
  const kind = choice(value.kind, ["side", "host", "repository"], "scope kind"), key = text(value.key, "scope key", 1024);
  object(value.conditions, ["hostKind", "hostVersion", "repositoryIdentity", "configHash"], "scope conditions");
  const conditions = Object.fromEntries(Object.entries(value.conditions).map(([k,v]) => [k,text(v, "scope condition", 1024)]));
  if (kind === "side" && key !== "this-side" && key !== "legacy-uninterpreted") throw new Error("Invalid side scope key");
  if (kind === "host" && (!conditions.hostKind || !conditions.hostVersion)) throw new Error("Host scope requires hostKind and hostVersion");
  if (kind === "repository" && conditions.repositoryIdentity !== key) throw new Error("Repository scope requires matching identity");
  const validFromMs = integer(value.validFromMs ?? 0, "validFromMs"), validUntilMs = value.validUntilMs == null ? null : integer(value.validUntilMs, "validUntilMs", validFromMs + 1);
  return { kind, key, conditions, validFromMs, validUntilMs };
}
export function factClaim(value: unknown): FactClaim {
  object(value, ["subject", "expected", "script"], "fact claim");
  const subject = choice(value.subject, ["runtime.node", "runtime.platform", "package.engine.node", "package.script"], "fact subject");
  const expected = text(value.expected, "fact expected value", 4096);
  const script = value.script === undefined ? undefined : text(value.script, "script name", 128);
  if ((subject === "package.script") !== (script !== undefined)) throw new Error("Only package.script requires script");
  return { subject, expected, ...(script === undefined ? {} : { script }) };
}
export function iso(ms: unknown): string { return new Date(integer(ms, "time")).toISOString(); }
export function transaction<T>(db: DatabaseSync, body: () => T): T {
  db.exec("BEGIN IMMEDIATE"); try { const result = body(); db.exec("COMMIT"); return result; } catch (error) { db.exec("ROLLBACK"); throw error; }
}
