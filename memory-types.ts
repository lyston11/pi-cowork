import type { TaskSummary } from "./types.ts";

/** External task/log/commit references are evidence, not task state or cross-database FKs.
 * The trusted caller must supply participant-visible external evidence. Memory references
 * are checked against this capability's side, including on version replacement. */
export type MemorySourceRef =
  | { kind: "task"; taskId: number }
  | { kind: "event"; taskId: number; eventSeq: number }
  | { kind: "evidence"; id: string }
  | { kind: "record"; id: string; version: number }
  | { kind: "commit"; commitOid: string; taskId?: number; ledgerId?: string }
  | { kind: "message"; sessionId: string; messageId: string; logPath?: string }
  | { kind: "file"; path: string; startLine?: number; endLine?: number }
  | { kind: "episode" | "note"; id: string };
export interface FailedAttempt { approach: string; outcome: string }
export interface MemoryValidation { check: string; result: "passed" | "failed" | "skipped"; detail?: string }
export interface EpisodeInput {
  taskId?: number | null;
  role: string;
  goal: string;
  summaryShort: string;
  summaryDetail?: string;
  approach?: string;
  rationale?: string;
  failedAttempts?: FailedAttempt[];
  validation?: MemoryValidation[];
  scope?: string;
  nextStep?: string;
  sourceRefs?: MemorySourceRef[];
  modelId?: string | null;
  applicability?: MemoryScope;
}
export interface MemoryEpisode extends MemoryRecordMetadata {
  id: string; sideId: string; taskId: number | null; role: string; goal: string;
  summaryShort: string; summaryDetail: string; approach: string; rationale: string;
  failedAttempts: FailedAttempt[]; validation: MemoryValidation[]; scope: string;
  nextStep: string; sourceRefs: MemorySourceRef[]; modelId: string | null;
  generation: number; supersededBy: string | null; forgottenAt: string | null;
  createdAt: string; updatedAt: string;
}
export type MemoryNoteKind = "fact" | "rule" | "role" | "decision" | "procedure" | "pitfall" | "checkpoint";
export interface NoteInput {
  kind: MemoryNoteKind; content: string; scope?: string;
  applicability?: MemoryScope; topicKey?: string | null; claim?: FactClaim;
  verifiedBy?: string | null; sourceRefs?: MemorySourceRef[];
}
export interface MemoryNote extends MemoryRecordMetadata {
  id: string; sideId: string; kind: MemoryNoteKind; content: string; scope: string;
  status: "active" | "superseded" | "forgotten"; verifiedBy: string | null;
  sourceRefs: MemorySourceRef[]; supersededBy: string | null; createdAt: string; updatedAt: string;
}
export interface MemorySourceTombstone {
  sideId: string; fingerprint: string; fingerprintVersion: number; sourceRef: MemorySourceRef | Record<string, unknown>; forgottenAt: string;
}
export interface MemoryPageOptions { limit?: number; offset?: number }
export interface MemoryListOptions extends MemoryPageOptions { includeInactive?: boolean }
export interface MemoryPage<T> { items: T[]; total: number | null; totalExact?: boolean; nextOffset: number | null }
export interface CursorKey { sessionId: string; hostKind: string; logPath: string }
export interface CursorInput extends CursorKey { byteOffset: number; lastMessageId?: string | null }
export interface ContextSourceCursor extends CursorInput { sideId: string; lastMessageId: string | null; updatedAt: string; sourceGap?: string }
export interface ContextSourceRange extends CursorKey {
  startByte: number; endByte: number; firstMessageId?: string; lastMessageId?: string;
}
export type CompressionJobStatus = "pending" | "running" | "done" | "failed";
export interface CompressionJobInput { sourceRange: ContextSourceRange[]; modelProfile: string }
export interface CompressionJobPatch {
  status?: CompressionJobStatus; leaseOwner?: string | null; leaseUntil?: string | null;
  attempts?: number; lastError?: string | null;
}
export interface CompressionJob {
  id: string; sideId: string; status: CompressionJobStatus; sourceRange: ContextSourceRange[];
  modelProfile: string; leaseOwner: string | null; leaseUntil: string | null;
  attempts: number; lastError: string | null; createdAt: string; updatedAt: string;
  state: string; fence: number;
}
export interface MemoryEvidence {
  key: string; content: string; sourceRefs: MemorySourceRef[]; milestone?: boolean;
  range?: ContextSourceRange;
  evidenceId?: string; taskId?: number;
}
export interface MemoryCheckpoint {
  key: string; offset: number; identity: string; gap: string | null; updatedAt: string;
}
export interface ClaimedCompression {
  job: CompressionJob; evidence: MemoryEvidence[]; revision: number;
  attemptId: string; fence: number; owner: string; sessionId: string; bindingGeneration: number;
}
export interface InjectionBinding { bindingGeneration: number; sessionId: string }
export interface InjectionKey extends InjectionBinding { snapshotHash: string }
export interface MemoryInjection extends InjectionKey { sideId: string; injectedAt: string }
/** Structurally accepts HandoffStore TaskSummary/HandoffTask; never infer these facts from episodes. */
export type MemoryLiveTask = Pick<TaskSummary, "id" | "creator" | "assignee" | "subject" | "state" | "priority" | "block" | "items" | "commit" | "summary" | "integration">;
export interface MemoryCommitSummary { taskId: number; commitOid: string; subject: string }
export interface HandoffPackOptions {
  tokenBudget?: number;
  liveInputTruncated?: boolean;
  commitSummaries?: MemoryCommitSummary[];
  /** Page through the omitted-item index, using the same input snapshot and budget. */
  indexOffset?: number;
  indexLimit?: number;
}
export interface MemoryPackTask {
  id: number; creatorSideId: string; assigneeSideId: string; subject: string;
  state: MemoryLiveTask["state"]; priority: MemoryLiveTask["priority"];
  block: MemoryLiveTask["block"]; items: MemoryLiveTask["items"];
  commit: string | null; summary: string | null; integration: MemoryLiveTask["integration"];
}
export interface HandoffPackSections {
  roleNotes: MemoryNote[]; liveTasks: MemoryPackTask[]; episodes: MemoryEpisode[];
  commits: MemoryCommitSummary[]; longTermNotes: MemoryNote[]; verifiedFacts: MemoryNote[];
}
export type HandoffPackSection = keyof HandoffPackSections;
export interface HandoffPackIndexEntry { section: HandoffPackSection; id: string | number }
export interface HandoffPack {
  version: 1; sideId: string; taskStateSource: "liveTasks";
  coverage?: { complete: boolean; candidateLimit: number; moreRecords: boolean; liveInputTruncated: boolean };
  budget: { tokenBudget: number; maxChars: number; serializedChars: number; approximateTokens: number };
  sections: HandoffPackSections;
  /** Counts omitted CONTENT records, including records named by the index. */
  omitted: Record<HandoffPackSection, number>;
  index: { entries: HandoffPackIndexEntry[]; offset: number; total: number; nextOffset: number | null; remaining: number };
}

export interface MemoryScope {
  kind: "side" | "host" | "repository";
  key: string;
  conditions: Partial<Record<"hostKind" | "hostVersion" | "repositoryIdentity" | "configHash", string>>;
  validFromMs?: number;
  validUntilMs?: number | null;
}
export type VerificationState = "candidate" | "verified" | "stale" | "conflict" | "rejected";
export interface MemoryEnvironment {
  hostKey?: string; hostKind?: string; hostVersion?: string; repositoryIdentity?: string; configHash?: string;
}
export interface FactClaim {
  subject: "runtime.node" | "runtime.platform" | "package.engine.node" | "package.script";
  expected: string;
  script?: string;
}
export interface MemoryRecordMetadata {
  recordId: string; version: number; verificationState: VerificationState;
  applicability: MemoryScope; topicKey?: string | null; claim?: FactClaim;
  recordedBy?: string | null;
  sourceGap?: string;
}
export interface MemoryQuery {
  type?: "episode" | "knowledge"; kind?: MemoryNoteKind; taskId?: number;
  query?: string; limit?: number; cursor?: string; environment?: MemoryEnvironment;
}
export interface MemoryQueryPage {
  pageVersion: 2; items: Array<MemoryEpisode | MemoryNote>; nextCursor: string | null;
  total: null; totalExact: false; scanned: number; provenanceTruncated: boolean;
}
export interface VerificationInput {
  recordId: string; version: number; expectedRevision: number; expectedVerificationSeq: number;
  result: "verified" | "stale" | "conflict" | "rejected";
  method: "user_assertion" | "source_check" | "tool_check" | "invalidation" | "conflict_review";
  verifier: string; report: { key: string; content: string; claimHash?: string; humanConfirmed?: boolean };
  environment: MemoryEnvironment; checkedAtMs?: number; validUntilMs?: number | null;
}
