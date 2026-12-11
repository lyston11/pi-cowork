import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import type { HandoffStore } from "./store.ts";
import type { Side } from "./types.ts";
import { MemoryStore, type MemoryEvidence, type MemorySourceRef } from "./memory-store.ts";

const privateKey = /^(?:thinking|reasoning(?:_content)?|signature|api[_-]?key|authorization|proxy-authorization|cookie|set-cookie|password|secret|access[_-]?token|refresh[_-]?token)$/i;
const memoryMarker = /handoffMemory|side_memory_(?:episodes|notes)|\[cowork-memory-compression\]|<cowork[-_]memory|"snapshotHash"|"compression_jobs"/i;
/** Visible evidence only. This is minimization, not a claim to recognize every possible secret. */
export function redactMemory(value: unknown, depth = 0): unknown {
  if (depth > 12) return "[depth limit]";
  if (typeof value === "string") {
    if (memoryMarker.test(value)) return "[CoWork derived memory excluded]";
    if (/^\s*[\[{]/.test(value)) {
      try { return JSON.stringify(redactMemory(JSON.parse(value), depth + 1)); } catch { /* Non-JSON prose: redact below. */ }
    }
    return value.replace(/<(think|thinking|reasoning)>[\s\S]*?(?:<\/\1>|$)/gi, "[private reasoning excluded]")
      .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, "[private key redacted]")
      .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9_.+/=-]+/gi, "[authorization redacted]")
      .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{12,}|AKIA[A-Z0-9]{16})\b/g, "[credential redacted]")
      .replace(/(^|\n)\s*(authorization|proxy-authorization|cookie|set-cookie)\s*:[^\r\n]*/gi, "$1$2: [redacted]")
      .replace(/(["']?)(api[_-]?key|authorization|cookie|set-cookie|password|secret|access[_-]?token|refresh[_-]?token)\1\s*[=:]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n,;]+)/gi, "$2=[redacted]");
  }
  if (Array.isArray(value)) return value.slice(0, 100).flatMap(item => {
    if (item && typeof item === "object" && /thinking|reasoning|redacted_thinking/i.test(String(item.type))) return [];
    return [redactMemory(item, depth + 1)];
  });
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).slice(0, 100)
    .filter(([key]) => !privateKey.test(key) && !/handoffMemory|compressionOutput/i.test(key))
    .map(([key, entry]) => [key, redactMemory(entry, depth + 1)]));
  return value;
}
function boundedText(value: unknown, max = 1400): string {
  const clean = redactMemory(value), raw = typeof clean === "string" ? clean : JSON.stringify(clean);
  // UTF-8 byte bound also bounds transport and conservative input-token reservation.
  return Buffer.from(raw ?? "").subarray(0, max).toString("utf8").replace(/\uFFFD$/, "");
}
export function collectTaskEvidence(board: HandoffStore, memory: MemoryStore): number {
  let added = 0;
  for (const kind of ["tasks", "events", "commits"] as const) {
    const key = `task-feed:${kind}`, previous = memory.checkpoint(key);
    const rows = board.memoryEvidencePage(memory.actorSideId, kind, previous.offset);
    const records: MemoryEvidence[] = rows.map(row => {
      const taskId = Number(row.task_id ?? row.id);
      const sourceRefs: MemorySourceRef[] = kind === "commits"
        ? [{ kind: "commit", commitOid: String(row.commit_oid), ledgerId: String(row.ledger_id), ...(row.task_id ? { taskId } : {}) }]
        : kind === "events" ? [{ kind: "event", taskId, eventSeq: Number(row.position) }] : [{ kind: "task", taskId }];
      const data = kind === "events" ? { ...row, data_json: undefined, data: JSON.parse(String(row.data_json)) } : row;
      return { key: `${key}:${row.position}`, content: boundedText(data), sourceRefs,
        milestone: kind === "commits" || ["complete", "close", "reopen", "block"].includes(String(row.kind)) };
    });
    if (rows.length && memory.ingestEvidence(records, { key, expectedOffset: previous.offset, offset: Number(rows.at(-1)!.position) })) added += records.length;
  }
  return added;
}
export interface VisibleMessage { messageId: string; role: "user" | "assistant" | "tool"; text: string }
export function visibleMessage(raw: any, fallbackId: string): VisibleMessage | null {
  if (!raw || typeof raw !== "object" || raw.type === "cowork-memory-compression" || raw.source === "cowork-memory") return null;
  const message = raw.message ?? raw;
  if (/cowork_(?:memory|identity|takeover)/i.test(String(message.toolName ?? message.name ?? ""))) return null;
  let role = message.role ?? raw.type;
  if (role === "USER_INPUT") role = "user";
  if (role === "PLANNER_RESPONSE") role = "assistant";
  // Antigravity GENERIC steps are raw tool dumps (read_file chunks, OK acks, command logs);
  // durable decisions and outcomes already appear in USER_INPUT, PLANNER_RESPONSE and task/commit feeds.
  if (role === "GENERIC") return null;
  if (role === "toolResult" || role === "tool_result") role = "tool";
  if (!["user", "assistant", "tool"].includes(role)) return null;
  const content = message.content ?? message.blocks ?? message.text;
  // Never stringify arbitrary message objects: that could reintroduce private reasoning.
  const visible = typeof content === "string" ? content : Array.isArray(content)
    ? content.flatMap((p: any) => {
      if (p?.type === "text" && typeof p.text === "string") return [p.text];
      if (p?.type === "tool_call" && typeof p.name === "string" && !/cowork_(?:memory|identity|takeover)/i.test(p.name)) {
        return [boundedText({ tool: p.name, status: p.status, isError: p.isError, result: p.result }, 700)];
      }
      return [];
    }).join("\n") : "";
  if (!visible.trim() || memoryMarker.test(visible)) return null;
  const id = String(raw.id ?? raw.messageId ?? message.id ?? (Number.isSafeInteger(raw.step_index) ? `step:${raw.step_index}` : fallbackId));
  if (!id || id.length > 256 || id.includes("\0")) return null;
  return { role, messageId: id, text: boundedText(visible, role === "tool" ? 700 : 1400) };
}
export interface LogBatch {
  version: 1; logId: string; identity: string; startByte: number; endByte: number;
  messages: VisibleMessage[];
}
/** Reads complete lines only. A partial/oversized line is a visible gap; its offset is not lost. */
export function readLogBatch(path: string, startByte: number): LogBatch {
  const canonical = realpathSync(path);
  if (!canonical.endsWith(".jsonl")) throw new Error("Host source must be JSONL");
  const fd = openSync(canonical, "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < startByte) throw new Error("Host log was truncated or replaced; retained cursor requires review");
    const header = Buffer.alloc(Math.min(stat.size, 512));
    const headerSize = readSync(fd, header, 0, header.length, 0);
    const firstNewline = header.subarray(0, headerSize).indexOf(10);
    // inode catches rotation; a completed first line catches same-inode rewrites without changing on append.
    const identity = createHash("sha256").update(`${stat.dev}:${stat.ino}:`).update(firstNewline < 0 ? Buffer.alloc(0) : header.subarray(0, firstNewline)).digest("hex");
    const buffer = Buffer.alloc(Math.min(64 * 1024, stat.size - startByte));
    const length = readSync(fd, buffer, 0, buffer.length, startByte);
    let end = 0; const messages: VisibleMessage[] = []; let lines = 0;
    while (end < length && lines < 24) {
      const newline = buffer.indexOf(10, end);
      if (newline < 0) break;
      const position = startByte + end;
      let raw: unknown;
      try { raw = JSON.parse(buffer.subarray(end, newline).toString("utf8")); }
      catch { throw new Error("Host JSONL contains an invalid complete record; cursor retained"); }
      const message = visibleMessage(raw, `byte:${position}`);
      if (message) messages.push(message);
      end = newline + 1; lines++;
    }
    if (length && !end) throw new Error("Host log has an incomplete or oversized line; cursor retained");
    return { version: 1, logId: createHash("sha256").update(canonical).digest("hex"), identity,
      startByte, endByte: startByte + end, messages };
  } finally { closeSync(fd); }
}
function requireBinding(board: HandoffStore, side: Side) {
  const current = board.sessionSide(side.sessionId);
  if (!current || current.id !== side.id || current.bindingGeneration !== side.bindingGeneration || current.removedAt || board.isSideArchived(side.id)) throw new Error("Memory collector binding changed");
}
function recordsFor(batch: LogBatch, sessionId: string, hostKind: string, logPath: string): MemoryEvidence[] {
  return batch.messages.map(message => ({ key: `message:${sessionId}:${message.messageId}`,
    content: `${message.role}: ${boundedText(message.text)}`,
    sourceRefs: [{ kind: "message", sessionId, messageId: message.messageId, logPath }],
    range: { sessionId, hostKind, logPath, startByte: batch.startByte, endByte: batch.endByte } }));
}
export function collectHostLog(board: HandoffStore, memory: MemoryStore, side: Side, hostKind: string, path?: string): boolean {
  requireBinding(board, side);
  if (memory.actorSideId !== side.id) throw new Error("Memory collector capability mismatch");
  const statusKey = `host:${hostKind}:${side.sessionId}`;
  if (!path) { memory.collectionGap(statusKey, "Host JSONL unavailable; only task and commit evidence collected"); return false; }
  try {
    const canonical = realpathSync(path), key = `${statusKey}:${canonical}`, previous = memory.checkpoint(key);
    const batch = readLogBatch(canonical, previous.offset);
    const saved = memory.ingestEvidence(recordsFor(batch, side.sessionId, hostKind, canonical),
      { key, expectedOffset: batch.startByte, offset: batch.endByte, identity: batch.identity },
      { sessionId: side.sessionId, hostKind, logPath: canonical, byteOffset: batch.endByte, lastMessageId: batch.messages.at(-1)?.messageId ?? memory.listCursors({ limit: 100 }).items.find(c => c.sessionId === side.sessionId && c.logPath === canonical)?.lastMessageId });
    if (saved) memory.collectionGap(statusKey, null);
    return saved;
  } catch (error) { memory.collectionGap(statusKey, error instanceof Error ? error.message : "Host log unavailable"); return false; }
}
/** Internal signed transport only; no model tool registration and no caller-selected side/path. */
export function ingestDesktopBatch(board: HandoffStore, side: Side, input: unknown) {
  requireBinding(board, side);
  const batch = input as LogBatch;
  const keys = ["version", "logId", "identity", "startByte", "endByte", "messages"];
  if (!batch || typeof batch !== "object" || Object.keys(batch).length !== keys.length || Object.keys(batch).some(k => !keys.includes(k)) ||
      Buffer.byteLength(JSON.stringify(batch)) > 48 * 1024 || batch.version !== 1 || !/^[a-f0-9]{64}$/.test(batch.logId) || !/^[a-f0-9]{64}$/.test(batch.identity) ||
      !Number.isSafeInteger(batch.startByte) || batch.startByte < 0 || !Number.isSafeInteger(batch.endByte) || batch.endByte < batch.startByte || batch.endByte - batch.startByte > 64 * 1024 ||
      !Array.isArray(batch.messages) || batch.messages.length > 24) throw new Error("Invalid Desktop memory batch");
  const messages = batch.messages.map(message => {
    if (!message || Object.keys(message).some(k => !["messageId", "role", "text"].includes(k)) || typeof message.messageId !== "string" || !message.messageId || message.messageId.length > 256 ||
        !["user", "assistant", "tool"].includes(message.role) || typeof message.text !== "string" || Buffer.byteLength(message.text) > 1400) throw new Error("Invalid Desktop memory message");
    return { ...message, text: boundedText(message.text) };
  });
  const memory = new MemoryStore(dirname(board.rootDir), side.id);
  try {
    const logPath = `ssh-client:${batch.logId}.jsonl`, key = `host:desktop-ssh:${side.sessionId}:${batch.logId}`;
    const previous = memory.checkpoint(key);
    if (previous.identity && previous.identity !== batch.identity) throw new Error("Desktop log identity changed");
    if (batch.endByte <= previous.offset) return { accepted: true, duplicate: true, nextByte: previous.offset };
    if (batch.startByte !== previous.offset) throw new Error("Desktop cursor conflict");
    const accepted = memory.ingestEvidence(recordsFor({ ...batch, messages }, side.sessionId, "desktop-ssh", logPath),
      { key, expectedOffset: batch.startByte, offset: batch.endByte, identity: batch.identity },
      { sessionId: side.sessionId, hostKind: "desktop-ssh", logPath, byteOffset: batch.endByte, lastMessageId: messages.at(-1)?.messageId });
    memory.collectionGap(`host:desktop-ssh:${side.sessionId}`, null);
    return { accepted, nextByte: memory.checkpoint(key).offset };
  } finally { memory.close(); }
}
