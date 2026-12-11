-- SYNTHETIC OLD-SHAPE FIXTURE ONLY. Exactly the five phase-1 memory tables.
-- Derived from f61e8b7 memory-store.ts table definitions, before tombstones/pipeline tables.
PRAGMA foreign_keys=ON;
CREATE TABLE side_memory_episodes (
  id TEXT PRIMARY KEY, side_id TEXT NOT NULL, task_id INTEGER,
  role TEXT NOT NULL, goal TEXT NOT NULL, summary_short TEXT NOT NULL, summary_detail TEXT NOT NULL,
  approach TEXT NOT NULL, rationale TEXT NOT NULL, failed_attempts_json TEXT NOT NULL CHECK(json_valid(failed_attempts_json)),
  validation_json TEXT NOT NULL CHECK(json_valid(validation_json)), scope TEXT NOT NULL, next_step TEXT NOT NULL,
  source_refs_json TEXT NOT NULL CHECK(json_valid(source_refs_json)), model_id TEXT,
  generation INTEGER NOT NULL CHECK(generation>=1), superseded_by TEXT, forgotten_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(side_id,id),
  FOREIGN KEY(side_id,superseded_by) REFERENCES side_memory_episodes(side_id,id), CHECK(superseded_by IS NULL OR superseded_by<>id)
);
CREATE TABLE side_memory_notes (
  id TEXT PRIMARY KEY, side_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('role','decision','procedure','pitfall','checkpoint')),
  content TEXT NOT NULL, scope TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','superseded','forgotten')),
  verified_by TEXT, source_refs_json TEXT NOT NULL CHECK(json_valid(source_refs_json)), superseded_by TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(side_id,id),
  FOREIGN KEY(side_id,superseded_by) REFERENCES side_memory_notes(side_id,id),
  CHECK(superseded_by IS NULL OR superseded_by<>id), CHECK(status<>'superseded' OR superseded_by IS NOT NULL), CHECK(status<>'active' OR superseded_by IS NULL)
);
CREATE TABLE context_source_cursors (
  side_id TEXT NOT NULL, session_id TEXT NOT NULL, host_kind TEXT NOT NULL, log_path TEXT NOT NULL,
  byte_offset INTEGER NOT NULL CHECK(byte_offset>=0), last_message_id TEXT, updated_at TEXT NOT NULL,
  PRIMARY KEY(side_id,session_id,host_kind,log_path)
);
CREATE TABLE compression_jobs (
  id TEXT PRIMARY KEY, side_id TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','running','done','failed')),
  source_range_json TEXT NOT NULL CHECK(json_valid(source_range_json)), model_profile TEXT NOT NULL,
  lease_owner TEXT, lease_until TEXT, attempts INTEGER NOT NULL CHECK(attempts>=0), last_error TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE side_memory_injections (
  side_id TEXT NOT NULL, binding_generation INTEGER NOT NULL CHECK(binding_generation>=0), session_id TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL, injected_at TEXT NOT NULL,
  PRIMARY KEY(side_id,binding_generation,session_id)
);
PRAGMA user_version=0;
