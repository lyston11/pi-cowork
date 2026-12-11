import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { assertDatabaseVersion, installSqlSchema, openVersionedDatabase } from "./database.ts";

export interface BudgetCall {
  callId: string;
  channelId: string;
  sideId: string;
  jobId: string;
  attemptId: string;
  ordinal: number;
  profileId: string;
  runner: "http" | "pi-cli";
  model: string;
  configHash: string;
  requestHash: string;
  /** Conservative reservation, not actual usage. */
  inputTokens: number;
  outputTokens: number;
  /** Absolute UTC milliseconds, at most 24 hours after admission. */
  deadlineMs: number;
}

export interface BudgetLimits {
  maxConcurrency: number;
  maxCallsPerDay: number;
  maxTokensPerDay: number;
}

export type BudgetUsageSource = "unknown" | "provider" | "cli";
export type BudgetState = "reserved" | "dispatching" | "succeeded" | "failed" | "unknown" | "cancelled";
export interface BudgetSettlement {
  state: "succeeded" | "failed" | "unknown" | "cancelled";
  inputTokens?: number | null;
  outputTokens?: number | null;
  usageSource?: BudgetUsageSource;
  errorCode?: string | null;
}

export interface BudgetReceipt extends BudgetCall {
  /** Immutable reservation owner, retained after the slot is released. */
  owner: string;
  state: BudgetState;
  revision: number;
  utcDay: string;
  reservedAtMs: number;
  dispatchAtMs: number | null;
  completedAtMs: number | null;
  slotOwner: string | null;
  slotUntilMs: number | null;
  reservedTokens: number;
  actualInputTokens: number | null;
  actualOutputTokens: number | null;
  usageSource: BudgetUsageSource;
  errorCode: string | null;
  chargedCalls: number;
  chargedTokens: number;
  overrunTokens: number;
}

export interface BudgetReservation {
  /** True also for an existing terminal receipt; NEVER permission to resend. */
  accepted: boolean;
  duplicate: boolean;
  receipt?: BudgetReceipt;
  gap?: string;
}

export interface BudgetUsage {
  utcDay: string;
  calls: number;
  tokens: number;
  /** Global persisted active slots, across days/channels; expire() reclaims stale slots. */
  active: number;
  /** Unknown outcomes on the requested admission day. */
  unknown: number;
  overrunTokens: number;
  legacyCalls: number;
  legacyTokens: number;
}

export interface BudgetPendingOptions {
  /** 1..1000, default 100. */
  limit?: number;
  after?: { reservedAtMs: number; callId: string };
}

const family = "cowork-memory-budget";
const version = 1;
const maxTime = 253402300799999; // Last millisecond of year 9999; UTC day always YYYY-MM-DD.
const maxLeaseMs = 86_400_000;
const callKeys = ["callId", "channelId", "sideId", "jobId", "attemptId", "ordinal", "profileId", "runner", "model",
  "configHash", "requestHash", "inputTokens", "outputTokens", "deadlineMs"] as const;
const limitKeys = ["maxConcurrency", "maxCallsPerDay", "maxTokensPerDay"] as const;

function fail(code: string): never { throw new Error(`Memory budget: ${code}`); }

/** Do not echo untrusted values, unknown field names, secrets or provider errors. */
function object(value: unknown, allowed: readonly string[], required: readonly string[] = allowed): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail("INVALID_FIELDS");
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.includes(key)
        || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, "value")) fail("INVALID_FIELDS");
  }
  if (required.some(key => !Object.hasOwn(value, key))) fail("INVALID_FIELDS");
}

function text(value: unknown, max = 128): asserts value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > max
      || /[\s\p{Cc}\p{Cs}]/u.test(value)) fail("INVALID_STRING");
}

function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) fail("INVALID_INTEGER");
}

function time(value: unknown): asserts value is number { integer(value, 0, maxTime); }
function total(input: number, output: number): number {
  if (input > Number.MAX_SAFE_INTEGER - output) fail("TOKEN_TOTAL_OUT_OF_RANGE");
  return input + output;
}
function day(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length !== 10 || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail("INVALID_UTC_DAY");
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) fail("INVALID_UTC_DAY");
}
function validateCall(call: BudgetCall): void {
  object(call, callKeys);
  for (const key of ["callId", "channelId", "jobId", "attemptId", "profileId"] as const) text(call[key]);
  text(call.sideId, 256);
  text(call.model, 512);
  if (call.runner !== "http" && call.runner !== "pi-cli") fail("INVALID_RUNNER");
  for (const hash of [call.configHash, call.requestHash]) {
    if (typeof hash !== "string" || hash.length !== 64 || !/^[0-9a-f]{64}$/.test(hash)) fail("INVALID_HASH");
  }
  integer(call.ordinal, 1);
  integer(call.inputTokens);
  integer(call.outputTokens, 1);
  total(call.inputTokens, call.outputTokens);
  time(call.deadlineMs);
}

function validateSettlement(value: BudgetSettlement): Required<BudgetSettlement> {
  object(value, ["state", "inputTokens", "outputTokens", "usageSource", "errorCode"], ["state"]);
  if (!["succeeded", "failed", "unknown", "cancelled"].includes(value.state)) fail("INVALID_STATE");
  for (const key of ["inputTokens", "outputTokens"] as const) {
    if (Object.hasOwn(value, key) && value[key] !== null) integer(value[key]);
  }
  const inputTokens = value.inputTokens ?? null, outputTokens = value.outputTokens ?? null;
  total(inputTokens ?? 0, outputTokens ?? 0);
  const usageSource = Object.hasOwn(value, "usageSource") ? value.usageSource : "unknown";
  if (!["unknown", "provider", "cli"].includes(usageSource as string)
      || (usageSource === "unknown") !== (inputTokens === null && outputTokens === null)) fail("INVALID_USAGE_SOURCE");
  if (Object.hasOwn(value, "errorCode") && value.errorCode !== null
      && (typeof value.errorCode !== "string" || value.errorCode.length < 1 || value.errorCode.length > 128
        || /[^A-Za-z0-9_.:-]/.test(value.errorCode))) fail("INVALID_ERROR_CODE");
  if (value.state === "cancelled" && usageSource !== "unknown") fail("CANCELLATION_HAS_USAGE");
  return { state: value.state, inputTokens, outputTokens, usageSource: usageSource!, errorCode: value.errorCode ?? null };
}

function receipt(row: Record<string, any>): BudgetReceipt {
  return {
    callId: row.call_id, channelId: row.channel_id, sideId: row.side_id, jobId: row.job_id,
    attemptId: row.attempt_id, ordinal: row.ordinal, profileId: row.profile_id, runner: row.runner,
    model: row.provider_model, configHash: row.config_hash, requestHash: row.request_hash,
    inputTokens: row.reserved_input_tokens, outputTokens: row.reserved_output_tokens, deadlineMs: row.request_deadline_ms,
    owner: row.reservation_owner, state: row.state, revision: row.revision, utcDay: row.utc_day,
    reservedAtMs: row.reserved_at_ms, dispatchAtMs: row.dispatch_at_ms, completedAtMs: row.completed_at_ms,
    slotOwner: row.slot_owner, slotUntilMs: row.slot_until_ms, reservedTokens: row.reserved_tokens,
    actualInputTokens: row.actual_input_tokens, actualOutputTokens: row.actual_output_tokens,
    usageSource: row.usage_source, errorCode: row.error_code, chargedCalls: row.charged_calls,
    chargedTokens: row.charged_tokens, overrunTokens: Math.max(0, row.charged_tokens - row.reserved_tokens),
  };
}

/** User-level admission ledger. No model/network/worker/store dependencies or automatic legacy upgrades.
 * The caller supplies an explicitly trusted absolute state root and host-authoritative time/identities.
 * A successful dispatch CAS, plus a fresh worker fence/deadline check, is the ONLY permission to send.
 */
export class MemoryBudget {
  private readonly db: DatabaseSync;
  private readonly readOnly: boolean;
  private closed = false;

  constructor(stateBase: string, options: { readOnly?: boolean } = {}) {
    object(options, ["readOnly"], []);
    if (Object.hasOwn(options, "readOnly") && typeof options.readOnly !== "boolean") fail("INVALID_READ_ONLY");
    if (typeof stateBase !== "string" || !isAbsolute(stateBase) || stateBase.length > 4096
        || /[\p{Cc}\p{Cs}]/u.test(stateBase)) fail("TRUSTED_ABSOLUTE_STATE_BASE_REQUIRED");
    this.readOnly = options.readOnly ?? false;
    if (!this.readOnly) mkdirSync(stateBase, { recursive: true, mode: 0o700 });
    this.db = openVersionedDatabase(join(stateBase, "memory-budget.sqlite"), {
      family, version, readOnly: this.readOnly, create: !this.readOnly,
      initialize: db => installSqlSchema(db, "budget"),
    });
  }

  private check(write = false): void {
    if (this.closed) fail("CLOSED");
    if (write && this.readOnly) fail("READ_ONLY");
    assertDatabaseVersion(this.db, { family, version, readOnly: !write });
  }

  private tx<T>(operation: () => T): T {
    this.check(true);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Recheck inside the write lock: a maintenance mode change must not race admission.
      this.check(true);
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private get(callId: string): BudgetReceipt | null {
    const row = this.db.prepare("SELECT * FROM model_call_ledger WHERE call_id=?").get(callId);
    return row ? receipt(row) : null;
  }

  reserve(call: BudgetCall, limits: BudgetLimits, owner: string, now = Date.now()): BudgetReservation {
    validateCall(call);
    object(limits, limitKeys);
    for (const key of limitKeys) integer(limits[key]);
    text(owner);
    time(now);
    return this.tx(() => {
      // Before expiration, charging or the new-request deadline check, even after midnight/settlement.
      const old = this.get(call.callId);
      if (old) {
        if (callKeys.some(key => old[key] !== call[key]) || old.owner !== owner) fail("RESERVATION_CONFLICT");
        return { accepted: true, duplicate: true, receipt: old };
      }
      if (call.deadlineMs <= now || call.deadlineMs - now > maxLeaseMs) fail("INVALID_DEADLINE");
      if (this.db.prepare(`SELECT 1 FROM model_call_ledger
          WHERE channel_id=? AND side_id=? AND job_id=? AND attempt_id=? AND ordinal=?`)
          .get(call.channelId, call.sideId, call.jobId, call.attemptId, call.ordinal)) fail("CALL_ORDINAL_CONFLICT");
      this.expireRows(now);
      const usage = this.getUsage(new Date(now).toISOString().slice(0, 10));
      const cost = total(call.inputTokens, call.outputTokens);
      const gap = usage.active >= limits.maxConcurrency ? "MAX_CONCURRENCY"
        : usage.calls >= limits.maxCallsPerDay ? "MAX_CALLS_PER_DAY"
        : cost > limits.maxTokensPerDay - usage.tokens ? "MAX_TOKENS_PER_DAY" : null;
      if (gap) return { accepted: false, duplicate: false, gap };
      this.db.prepare(`INSERT INTO model_call_ledger
        (call_id,channel_id,side_id,job_id,attempt_id,ordinal,profile_id,runner,provider_model,config_hash,request_hash,
         reserved_input_tokens,reserved_output_tokens,usage_source,state,reservation_owner,slot_owner,slot_until_ms,
         request_deadline_ms,reserved_at_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'unknown','reserved',?,?,?,?,?)`)
        .run(call.callId, call.channelId, call.sideId, call.jobId, call.attemptId, call.ordinal, call.profileId,
          call.runner, call.model, call.configHash, call.requestHash, call.inputTokens, call.outputTokens,
          owner, owner, call.deadlineMs, call.deadlineMs, now);
      return { accepted: true, duplicate: false, receipt: this.get(call.callId)! };
    });
  }

  dispatch(callId: string, owner: string, now = Date.now()): BudgetReceipt {
    text(callId);
    text(owner);
    time(now);
    return this.tx(() => {
      const changed = this.db.prepare(`UPDATE model_call_ledger
        SET state='dispatching',revision=revision+1,dispatch_at_ms=?
        WHERE call_id=? AND state='reserved' AND slot_owner=? AND reserved_at_ms<=?
          AND slot_until_ms>? AND request_deadline_ms>?`).run(now, callId, owner, now, now, now).changes;
      if (changed !== 1) fail("DISPATCH_REJECTED");
      return this.get(callId)!;
    });
  }

  settle(callId: string, outcome: BudgetSettlement, now = Date.now()): BudgetReceipt {
    text(callId);
    const value = validateSettlement(outcome);
    time(now);
    return this.tx(() => {
      const old = this.get(callId);
      if (!old) fail("CALL_NOT_FOUND");
      total(value.inputTokens ?? old.inputTokens, value.outputTokens ?? old.outputTokens);
      if (old.state === value.state) {
        if (old.actualInputTokens !== value.inputTokens || old.actualOutputTokens !== value.outputTokens
            || old.usageSource !== value.usageSource || old.errorCode !== value.errorCode) fail("SETTLEMENT_CONFLICT");
        return old;
      }
      if (now < Math.max(old.reservedAtMs, old.dispatchAtMs ?? 0, old.completedAtMs ?? 0)) fail("TIME_BEFORE_RECEIPT");
      const allowed = old.state === "reserved"
        ? value.state === "unknown" || (value.state === "cancelled" && now < old.deadlineMs)
        : old.state === "dispatching" ? ["succeeded", "failed", "unknown"].includes(value.state)
        : old.state === "unknown" && old.dispatchAtMs !== null && ["succeeded", "failed"].includes(value.state);
      if (!allowed) fail("INVALID_TRANSITION");
      if ((old.actualInputTokens !== null && (value.inputTokens === null || value.inputTokens < old.actualInputTokens))
          || (old.actualOutputTokens !== null && (value.outputTokens === null || value.outputTokens < old.actualOutputTokens))
          || (old.usageSource !== "unknown" && value.usageSource !== old.usageSource)) fail("USAGE_REGRESSION");
      this.db.prepare(`UPDATE model_call_ledger SET state=?,revision=revision+1,slot_owner=NULL,slot_until_ms=NULL,
        completed_at_ms=?,actual_input_tokens=?,actual_output_tokens=?,usage_source=?,error_code=? WHERE call_id=?`)
        .run(value.state, now, value.inputTokens, value.outputTokens, value.usageSource, value.errorCode, callId);
      return this.get(callId)!;
    });
  }

  read(callId: string): BudgetReceipt | null {
    text(callId);
    this.check();
    return this.get(callId);
  }

  private expireRows(now: number): number {
    return Number(this.db.prepare(`UPDATE model_call_ledger SET state='unknown',revision=revision+1,
      slot_owner=NULL,slot_until_ms=NULL,completed_at_ms=?,error_code='SLOT_EXPIRED'
      WHERE state IN ('reserved','dispatching') AND slot_until_ms<=?`).run(now, now).changes);
  }

  expire(now = Date.now()): number {
    time(now);
    return this.tx(() => this.expireRows(now));
  }

  private getUsage(utcDay: string): BudgetUsage {
    // One SQLite snapshot; INTEGER sums are read as bigint to reject imprecise JS totals, never round them.
    const stmt = this.db.prepare(`SELECT
      coalesce((SELECT calls FROM daily_budget_usage WHERE utc_day=?1),0) AS calls,
      coalesce((SELECT tokens FROM daily_budget_usage WHERE utc_day=?1),0) AS tokens,
      (SELECT count(*) FROM model_call_ledger WHERE state IN ('reserved','dispatching')) AS active,
      (SELECT count(*) FROM model_call_ledger WHERE utc_day=?1 AND state='unknown') AS unknown,
      (SELECT coalesce(sum(max(0,charged_tokens-reserved_tokens)),0) FROM model_call_ledger WHERE utc_day=?1) AS overrunTokens,
      coalesce((SELECT calls FROM legacy_budget_balances WHERE utc_day=?1),0) AS legacyCalls,
      coalesce((SELECT tokens FROM legacy_budget_balances WHERE utc_day=?1),0) AS legacyTokens`);
    stmt.setReadBigInts(true);
    const row = stmt.get(utcDay)!;
    const result = { utcDay } as BudgetUsage;
    for (const key of ["calls", "tokens", "active", "unknown", "overrunTokens", "legacyCalls", "legacyTokens"] as const) {
      const n = row[key];
      if (typeof n !== "bigint" || n < 0n || n > BigInt(Number.MAX_SAFE_INTEGER)) fail("USAGE_TOTAL_OUT_OF_RANGE");
      result[key] = Number(n);
    }
    return result;
  }

  usage(utcDay = new Date().toISOString().slice(0, 10)): BudgetUsage {
    day(utcDay);
    this.check();
    return this.getUsage(utcDay);
  }

  /** Reconciliation metadata only; this method never dispatches or mutates a receipt. */
  listPending(options: BudgetPendingOptions = {}): BudgetReceipt[] {
    object(options, ["limit", "after"], []);
    const limit = Object.hasOwn(options, "limit") ? options.limit! : 100;
    integer(limit, 1, 1000);
    if (Object.hasOwn(options, "after")) {
      object(options.after, ["reservedAtMs", "callId"]);
      time(options.after!.reservedAtMs);
      text(options.after!.callId);
    }
    this.check();
    const cursor = options.after;
    const stmt = this.db.prepare(`SELECT * FROM model_call_ledger WHERE state IN ('reserved','dispatching','unknown')
      ${cursor ? "AND (reserved_at_ms,call_id)>(?,?)" : ""} ORDER BY reserved_at_ms,call_id LIMIT ?`);
    const rows = cursor ? stmt.all(cursor.reservedAtMs, cursor.callId, limit) : stmt.all(limit);
    return rows.map(receipt);
  }

  close(): void {
    if (!this.closed) { this.db.close(); this.closed = true; }
  }
}
