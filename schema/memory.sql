-- Runtime new-store schema. Existing databases require explicit maintenance migration.
-- Target: memory schema family cowork-memory, version 3. NOT an upgrade script.
-- Run only against an empty in-memory/temp database. No IF NOT EXISTS: wrong shape must fail.
-- All times are trusted-host UTC Unix milliseconds; all *_hash/fingerprint values are SHA-256 hex.
-- The application MUST validate authorization, canonicalization, payload schemas and clock inputs.
PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;

CREATE TABLE db_meta (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  family TEXT NOT NULL CHECK(family = 'cowork-memory'),
  store_id TEXT NOT NULL CHECK(length(store_id) BETWEEN 1 AND 128),
  channel_id TEXT NOT NULL CHECK(length(channel_id) BETWEEN 1 AND 128),
  import_manifest_hash TEXT CHECK(import_manifest_hash IS NULL OR (length(import_manifest_hash)=64 AND import_manifest_hash NOT GLOB '*[^0-9a-f]*')),
  schema_version INTEGER NOT NULL CHECK(schema_version = 3),
  min_reader INTEGER NOT NULL CHECK(min_reader = 3),
  min_writer INTEGER NOT NULL CHECK(min_writer = 3),
  mode TEXT NOT NULL CHECK(mode IN ('migrating','ready','read_only')),
  created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0)
) STRICT;
CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY CHECK(version > 0),
  predecessor INTEGER NOT NULL CHECK(predecessor >= 0 AND predecessor < version),
  migration_key TEXT NOT NULL UNIQUE,
  checksum TEXT NOT NULL CHECK(length(checksum)=64 AND checksum NOT GLOB '*[^0-9a-f]*'),
  applied_at_ms INTEGER NOT NULL CHECK(applied_at_ms >= 0)
) STRICT;

-- One row per incarnation. Rotation creates a NEW row after explicitly retiring the old one.
CREATE TABLE source_streams (
  side_id TEXT NOT NULL,
  stream_id TEXT NOT NULL,
  stream_key TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation >= 1),
  source_kind TEXT NOT NULL CHECK(source_kind IN ('task_created','task_events','commit_changes','host_log','manual','legacy')),
  cursor_kind TEXT NOT NULL CHECK(cursor_kind IN ('sequence','byte','none')),
  session_id TEXT,
  host_kind TEXT CHECK(host_kind IN ('pi','desktop','desktop-ssh','antigravity')),
  source_identity TEXT NOT NULL,
  locator_json TEXT NOT NULL CHECK(json_valid(locator_json) AND json_type(locator_json)='object'),
  position INTEGER NOT NULL DEFAULT 0 CHECK(position >= 0),
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
  state TEXT NOT NULL CHECK(state IN ('ready','gap','retired')),
  gap_code TEXT,
  updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0),
  PRIMARY KEY(side_id,stream_id),
  UNIQUE(side_id,stream_key,generation),
  CHECK((state='gap' AND gap_code IS NOT NULL) OR (state<>'gap' AND gap_code IS NULL)),
  CHECK(source_kind<>'host_log' OR (session_id IS NOT NULL AND host_kind IS NOT NULL AND cursor_kind='byte')),
  CHECK(cursor_kind<>'none' OR position=0)
) STRICT;
CREATE UNIQUE INDEX source_streams_live_key ON source_streams(side_id,stream_key) WHERE state<>'retired';

-- External evidence identity. Does not recreate handoff sides/tasks or confer permissions.
CREATE TABLE memory_sources (
  side_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('task','event','commit','message','file','assertion','verification_report','legacy_import')),
  canonical_key TEXT NOT NULL,
  fingerprint_version INTEGER NOT NULL CHECK(fingerprint_version IN (1,2)),
  fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
  source_ref_json TEXT NOT NULL CHECK(json_valid(source_ref_json) AND json_type(source_ref_json)='object'),
  current_revision INTEGER CHECK(current_revision >= 1),
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
  created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0),
  PRIMARY KEY(side_id,source_id),
  UNIQUE(side_id,kind,canonical_key),
  UNIQUE(side_id,fingerprint_version,fingerprint),
  FOREIGN KEY(side_id,source_id,current_revision) REFERENCES evidence_snapshots(side_id,source_id,source_revision) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TABLE evidence_snapshots (
  side_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_revision INTEGER NOT NULL CHECK(source_revision >= 1),
  task_id INTEGER CHECK(task_id>=1),
  stream_id TEXT,
  start_position INTEGER,
  end_position INTEGER,
  payload_version INTEGER NOT NULL CHECK(payload_version = 1),
  redaction_version INTEGER NOT NULL CHECK(redaction_version >= 1),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json) AND json_type(payload_json)='object' AND length(CAST(payload_json AS BLOB))<=65536),
  content_hash TEXT NOT NULL CHECK(length(content_hash)=64 AND content_hash NOT GLOB '*[^0-9a-f]*'),
  observed_at_ms INTEGER NOT NULL CHECK(observed_at_ms >= 0),
  PRIMARY KEY(side_id,evidence_id),
  UNIQUE(side_id,source_id,source_revision),
  FOREIGN KEY(side_id,source_id) REFERENCES memory_sources(side_id,source_id),
  FOREIGN KEY(side_id,stream_id) REFERENCES source_streams(side_id,stream_id),
  CHECK((stream_id IS NULL AND start_position IS NULL AND end_position IS NULL) OR
        (stream_id IS NOT NULL AND start_position IS NOT NULL AND end_position IS NOT NULL AND start_position>=0 AND end_position>=start_position))
) STRICT;
CREATE INDEX evidence_stream_range ON evidence_snapshots(side_id,stream_id,end_position,evidence_id);
CREATE INDEX evidence_task_lookup ON evidence_snapshots(side_id,task_id,evidence_id) WHERE task_id IS NOT NULL;

-- Additional barrier identities only; never an alias that grants visibility or ownership.
-- Example: a v2 event must still honor a legacy v1 task-wide forget barrier.
CREATE TABLE source_barrier_aliases (
  side_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  fingerprint_version INTEGER NOT NULL CHECK(fingerprint_version IN (1,2)),
  fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
  reason TEXT NOT NULL CHECK(reason IN ('legacy_coverage','identity_upgrade')),
  PRIMARY KEY(side_id,source_id,fingerprint_version,fingerprint),
  FOREIGN KEY(side_id,source_id) REFERENCES memory_sources(side_id,source_id)
) STRICT;
CREATE INDEX source_barrier_reverse ON source_barrier_aliases(side_id,fingerprint_version,fingerprint,source_id);

CREATE TABLE memory_records (
  side_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  record_type TEXT NOT NULL CHECK(record_type IN ('episode','knowledge')),
  knowledge_kind TEXT CHECK(knowledge_kind IN ('fact','rule','role','decision','procedure','pitfall','checkpoint')),
  topic_key TEXT,
  lifecycle TEXT NOT NULL CHECK(lifecycle IN ('draft','active','superseded','forgotten')),
  current_version INTEGER CHECK(current_version >= 1),
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
  superseded_by TEXT,
  forgotten_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0),
  PRIMARY KEY(side_id,record_id),
  FOREIGN KEY(side_id,record_id,current_version) REFERENCES memory_versions(side_id,record_id,version) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY(side_id,superseded_by) REFERENCES memory_records(side_id,record_id),
  CHECK((record_type='episode' AND knowledge_kind IS NULL) OR (record_type='knowledge' AND knowledge_kind IS NOT NULL)),
  CHECK((lifecycle='draft' AND current_version IS NULL) OR (lifecycle<>'draft' AND current_version IS NOT NULL)),
  CHECK((lifecycle='superseded' AND superseded_by IS NOT NULL) OR lifecycle<>'superseded'),
  CHECK(lifecycle<>'active' OR superseded_by IS NULL),
  CHECK(superseded_by IS NULL OR superseded_by<>record_id),
  CHECK((lifecycle='forgotten' AND forgotten_at_ms IS NOT NULL AND forgotten_at_ms>=0) OR (lifecycle<>'forgotten' AND forgotten_at_ms IS NULL))
) STRICT;
CREATE INDEX memory_records_active ON memory_records(side_id,lifecycle,record_type,created_at_ms DESC,record_id DESC);
CREATE INDEX memory_records_topic ON memory_records(side_id,topic_key,knowledge_kind,lifecycle) WHERE topic_key IS NOT NULL;
CREATE TABLE memory_versions (
  side_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version >= 1),
  content TEXT NOT NULL CHECK(length(trim(content))>0 AND length(CAST(content AS BLOB))<=131072),
  payload_version INTEGER NOT NULL CHECK(payload_version=1),
  details_json TEXT NOT NULL CHECK(json_valid(details_json) AND json_type(details_json)='object' AND length(CAST(details_json AS BLOB))<=131072),
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('side','host','repository')),
  scope_key TEXT NOT NULL,
  conditions_json TEXT NOT NULL CHECK(json_valid(conditions_json) AND json_type(conditions_json)='object'),
  scope_hash TEXT NOT NULL CHECK(length(scope_hash)=64 AND scope_hash NOT GLOB '*[^0-9a-f]*'),
  content_hash TEXT NOT NULL CHECK(length(content_hash)=64 AND content_hash NOT GLOB '*[^0-9a-f]*'),
  valid_from_ms INTEGER NOT NULL CHECK(valid_from_ms>=0),
  valid_until_ms INTEGER CHECK(valid_until_ms>valid_from_ms),
  origin TEXT NOT NULL CHECK(origin IN ('manual','model','legacy')),
  authored_by TEXT NOT NULL,
  model_profile TEXT,
  origin_job_id TEXT,
  output_index INTEGER CHECK(output_index >= 0),
  created_at_ms INTEGER NOT NULL CHECK(created_at_ms>=0),
  PRIMARY KEY(side_id,record_id,version),
  UNIQUE(side_id,origin_job_id,output_index),
  FOREIGN KEY(side_id,record_id) REFERENCES memory_records(side_id,record_id),
  FOREIGN KEY(side_id,origin_job_id) REFERENCES memory_jobs(side_id,job_id),
  CHECK((origin_job_id IS NULL AND output_index IS NULL) OR (origin_job_id IS NOT NULL AND output_index IS NOT NULL)),
  CHECK(origin<>'model' OR (model_profile IS NOT NULL AND origin_job_id IS NOT NULL))
) STRICT;

-- One edge, exactly one target: an immutable evidence snapshot OR an already published version.
CREATE TABLE memory_provenance (
  side_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  edge_id TEXT NOT NULL,
  evidence_id TEXT,
  parent_record_id TEXT,
  parent_version INTEGER,
  edge_kind TEXT NOT NULL CHECK(edge_kind IN ('supports','context','contradicts')),
  require_current INTEGER NOT NULL CHECK(require_current IN (0,1)),
  PRIMARY KEY(side_id,record_id,version,edge_id),
  FOREIGN KEY(side_id,record_id,version) REFERENCES memory_versions(side_id,record_id,version),
  FOREIGN KEY(side_id,evidence_id) REFERENCES evidence_snapshots(side_id,evidence_id),
  FOREIGN KEY(side_id,parent_record_id,parent_version) REFERENCES memory_versions(side_id,record_id,version),
  CHECK((evidence_id IS NOT NULL AND parent_record_id IS NULL AND parent_version IS NULL) OR
        (evidence_id IS NULL AND parent_record_id IS NOT NULL AND parent_version IS NOT NULL)),
  CHECK(parent_record_id IS NULL OR parent_record_id<>record_id OR parent_version<>version)
) STRICT;
CREATE UNIQUE INDEX provenance_evidence_unique ON memory_provenance(side_id,record_id,version,evidence_id) WHERE evidence_id IS NOT NULL;
CREATE UNIQUE INDEX provenance_parent_unique ON memory_provenance(side_id,record_id,version,parent_record_id,parent_version) WHERE parent_record_id IS NOT NULL;
CREATE INDEX provenance_evidence_reverse ON memory_provenance(side_id,evidence_id,record_id,version);
CREATE INDEX provenance_parent_reverse ON memory_provenance(side_id,parent_record_id,parent_version,record_id,version);

CREATE TABLE memory_verifications (
  verification_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  side_id TEXT NOT NULL,
  verification_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  scope_hash TEXT NOT NULL CHECK(length(scope_hash)=64 AND scope_hash NOT GLOB '*[^0-9a-f]*'),
  result TEXT NOT NULL CHECK(result IN ('verified','stale','conflict','rejected')),
  method TEXT NOT NULL CHECK(method IN ('user_assertion','source_check','tool_check','invalidation','conflict_review')),
  verifier TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  basis_json TEXT NOT NULL CHECK(json_valid(basis_json) AND json_type(basis_json)='object'),
  checked_at_ms INTEGER NOT NULL CHECK(checked_at_ms>=0),
  valid_until_ms INTEGER CHECK(valid_until_ms>checked_at_ms),
  origin_job_id TEXT,
  output_index INTEGER CHECK(output_index>=0),
  UNIQUE(side_id,verification_id),
  UNIQUE(side_id,origin_job_id,output_index),
  FOREIGN KEY(side_id,record_id,version) REFERENCES memory_versions(side_id,record_id,version),
  FOREIGN KEY(side_id,evidence_id) REFERENCES evidence_snapshots(side_id,evidence_id),
  FOREIGN KEY(side_id,origin_job_id) REFERENCES memory_jobs(side_id,job_id),
  CHECK((origin_job_id IS NULL AND output_index IS NULL) OR (origin_job_id IS NOT NULL AND output_index IS NOT NULL)),
  CHECK(result<>'verified' OR method IN ('user_assertion','source_check','tool_check'))
) STRICT;
CREATE INDEX verification_latest ON memory_verifications(side_id,record_id,version,verification_seq DESC);

-- No FK to sources: the barrier must outlive missing or quarantined legacy source rows.
CREATE TABLE memory_tombstones (
  side_id TEXT NOT NULL,
  fingerprint_version INTEGER NOT NULL CHECK(fingerprint_version IN (1,2)),
  fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
  source_ref_json TEXT NOT NULL CHECK(json_valid(source_ref_json) AND json_type(source_ref_json)='object'),
  target_record_id TEXT,
  target_version INTEGER,
  forgotten_at_ms INTEGER NOT NULL CHECK(forgotten_at_ms>=0),
  reason_code TEXT NOT NULL,
  PRIMARY KEY(side_id,fingerprint_version,fingerprint),
  FOREIGN KEY(side_id,target_record_id) REFERENCES memory_records(side_id,record_id),
  FOREIGN KEY(side_id,target_record_id,target_version) REFERENCES memory_versions(side_id,record_id,version),
  CHECK(target_version IS NULL OR (target_record_id IS NOT NULL AND target_version>=1))
) STRICT;
CREATE INDEX tombstone_record ON memory_tombstones(side_id,target_record_id,target_version);

CREATE TABLE memory_jobs (
  side_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('compress','verify')),
  idempotency_key TEXT NOT NULL,
  retry_of_job_id TEXT,
  state TEXT NOT NULL CHECK(state IN ('draft','queued','running','retry','succeeded','failed','cancelled','quarantined','legacy_done')),
  input_hash TEXT NOT NULL CHECK(length(input_hash)=64 AND input_hash NOT GLOB '*[^0-9a-f]*'),
  policy_json TEXT NOT NULL CHECK(json_valid(policy_json) AND json_type(policy_json)='object'),
  policy_hash TEXT NOT NULL CHECK(length(policy_hash)=64 AND policy_hash NOT GLOB '*[^0-9a-f]*'),
  next_attempt_at_ms INTEGER NOT NULL CHECK(next_attempt_at_ms>=0),
  max_attempts INTEGER NOT NULL CHECK(max_attempts BETWEEN 1 AND 100),
  legacy_attempts INTEGER NOT NULL DEFAULT 0 CHECK(legacy_attempts>=0),
  legacy_state TEXT CHECK(legacy_state IN ('pending','running','failed','done')),
  fence INTEGER NOT NULL DEFAULT 0 CHECK(fence>=0),
  lease_owner TEXT,
  lease_until_ms INTEGER,
  error_code TEXT,
  created_at_ms INTEGER NOT NULL CHECK(created_at_ms>=0),
  updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms>=created_at_ms),
  PRIMARY KEY(side_id,job_id),
  UNIQUE(side_id,idempotency_key),
  FOREIGN KEY(side_id,retry_of_job_id) REFERENCES memory_jobs(side_id,job_id),
  CHECK(retry_of_job_id IS NULL OR retry_of_job_id<>job_id),
  CHECK(state<>'legacy_done' OR legacy_state='done'),
  CHECK((state='running' AND lease_owner IS NOT NULL AND lease_until_ms IS NOT NULL AND lease_until_ms>updated_at_ms) OR
        (state<>'running' AND lease_owner IS NULL AND lease_until_ms IS NULL))
) STRICT;
CREATE UNIQUE INDEX jobs_one_running_side ON memory_jobs(side_id) WHERE state='running';
CREATE INDEX jobs_due ON memory_jobs(side_id,state,next_attempt_at_ms,created_at_ms,job_id);
CREATE TABLE memory_job_inputs (
  side_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  input_index INTEGER NOT NULL CHECK(input_index>=0),
  evidence_id TEXT NOT NULL,
  require_current INTEGER NOT NULL CHECK(require_current IN (0,1)),
  PRIMARY KEY(side_id,job_id,input_index),
  UNIQUE(side_id,job_id,evidence_id),
  FOREIGN KEY(side_id,job_id) REFERENCES memory_jobs(side_id,job_id),
  FOREIGN KEY(side_id,evidence_id) REFERENCES evidence_snapshots(side_id,evidence_id)
) STRICT;
CREATE INDEX job_inputs_reverse ON memory_job_inputs(side_id,evidence_id,job_id);
CREATE TABLE memory_job_targets (
  side_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  expected_version INTEGER NOT NULL,
  expected_revision INTEGER NOT NULL CHECK(expected_revision>=0),
  expected_verification_seq INTEGER NOT NULL CHECK(expected_verification_seq>=0),
  PRIMARY KEY(side_id,job_id,record_id),
  FOREIGN KEY(side_id,job_id) REFERENCES memory_jobs(side_id,job_id),
  FOREIGN KEY(side_id,record_id,expected_version) REFERENCES memory_versions(side_id,record_id,version)
) STRICT;
CREATE TABLE memory_attempts (
  side_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  fence INTEGER NOT NULL CHECK(fence>=1),
  session_id TEXT NOT NULL,
  binding_generation INTEGER NOT NULL CHECK(binding_generation>=1),
  owner TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('running','succeeded','failed','expired','unknown','cancelled')),
  started_at_ms INTEGER NOT NULL CHECK(started_at_ms>=0),
  ended_at_ms INTEGER,
  error_code TEXT,
  PRIMARY KEY(side_id,attempt_id),
  UNIQUE(side_id,job_id,fence),
  UNIQUE(side_id,job_id,fence,attempt_id),
  FOREIGN KEY(side_id,job_id) REFERENCES memory_jobs(side_id,job_id),
  CHECK((state='running' AND ended_at_ms IS NULL) OR (state<>'running' AND ended_at_ms IS NOT NULL AND ended_at_ms>=started_at_ms))
) STRICT;
CREATE UNIQUE INDEX attempts_one_running_job ON memory_attempts(side_id,job_id) WHERE state='running';
CREATE TABLE memory_calls (
  side_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK(ordinal>=1),
  profile_id TEXT NOT NULL,
  config_hash TEXT NOT NULL CHECK(length(config_hash)=64 AND config_hash NOT GLOB '*[^0-9a-f]*'),
  actual_input_tokens INTEGER CHECK(actual_input_tokens>=0),
  actual_output_tokens INTEGER CHECK(actual_output_tokens>=0),
  usage_source TEXT NOT NULL DEFAULT 'unknown' CHECK(usage_source IN ('unknown','provider','cli')),
  error_code TEXT,
  state TEXT NOT NULL CHECK(state IN ('planned','reserved','dispatching','succeeded','failed','unknown','cancelled')),
  request_deadline_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL CHECK(created_at_ms>=0),
  completed_at_ms INTEGER,
  PRIMARY KEY(side_id,call_id),
  UNIQUE(call_id),
  UNIQUE(side_id,attempt_id,ordinal),
  FOREIGN KEY(side_id,attempt_id) REFERENCES memory_attempts(side_id,attempt_id),
  CHECK(request_deadline_ms>created_at_ms),
  CHECK((usage_source='unknown' AND actual_input_tokens IS NULL AND actual_output_tokens IS NULL) OR
    (usage_source<>'unknown' AND (actual_input_tokens IS NOT NULL OR actual_output_tokens IS NOT NULL))),
  CHECK(state NOT IN ('planned','reserved','dispatching','cancelled') OR usage_source='unknown'),
  CHECK((state IN ('planned','reserved','dispatching') AND completed_at_ms IS NULL) OR
        (state IN ('succeeded','failed','unknown','cancelled') AND completed_at_ms IS NOT NULL AND completed_at_ms>=created_at_ms))
) STRICT;
CREATE INDEX calls_attempt ON memory_calls(side_id,attempt_id,state,ordinal);

-- Insert receipt BEFORE output rows in one transaction; update job to succeeded LAST.
CREATE TABLE memory_publications (
  side_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  fence INTEGER NOT NULL,
  attempt_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  output_hash TEXT NOT NULL CHECK(length(output_hash)=64 AND output_hash NOT GLOB '*[^0-9a-f]*'),
  version_count INTEGER NOT NULL CHECK(version_count>=0),
  verification_count INTEGER NOT NULL CHECK(verification_count>=0),
  published_at_ms INTEGER NOT NULL CHECK(published_at_ms>=0),
  PRIMARY KEY(side_id,job_id),
  FOREIGN KEY(side_id,job_id,fence,attempt_id) REFERENCES memory_attempts(side_id,job_id,fence,attempt_id),
  FOREIGN KEY(side_id,call_id) REFERENCES memory_calls(side_id,call_id),
  CHECK(version_count+verification_count>0)
) STRICT;
CREATE TABLE memory_injections (
  side_id TEXT NOT NULL,
  binding_generation INTEGER NOT NULL CHECK(binding_generation>=0),
  session_id TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL CHECK(length(snapshot_hash)=64 AND snapshot_hash NOT GLOB '*[^0-9a-f]*'),
  injected_at_ms INTEGER NOT NULL CHECK(injected_at_ms>=0),
  PRIMARY KEY(side_id,binding_generation,session_id)
) STRICT;
CREATE TABLE legacy_record_ids (
  side_id TEXT NOT NULL,
  legacy_kind TEXT NOT NULL CHECK(legacy_kind IN ('episode','note')),
  legacy_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  PRIMARY KEY(side_id,legacy_kind,legacy_id),
  FOREIGN KEY(side_id,record_id,version) REFERENCES memory_versions(side_id,record_id,version)
) STRICT;

CREATE VIEW memory_forbidden_sources AS
SELECT s.side_id,s.source_id FROM memory_sources s JOIN memory_tombstones t
  ON t.side_id=s.side_id AND t.fingerprint_version=s.fingerprint_version AND t.fingerprint=s.fingerprint
UNION
SELECT a.side_id,a.source_id FROM source_barrier_aliases a JOIN memory_tombstones t
  ON t.side_id=a.side_id AND t.fingerprint_version=a.fingerprint_version AND t.fingerprint=a.fingerprint;

-- Declared citations are only a subset of what a model could read. Keep all frozen inputs
-- and parent targets as implicit context dependencies, without N copies of every edge.
CREATE VIEW memory_effective_provenance AS
WITH edges(side_id,record_id,version,evidence_id,parent_record_id,parent_version,require_current) AS (
  SELECT side_id,record_id,version,evidence_id,parent_record_id,parent_version,require_current FROM memory_provenance
  UNION ALL
  SELECT v.side_id,v.record_id,v.version,i.evidence_id,NULL,NULL,i.require_current
    FROM memory_versions v JOIN memory_job_inputs i ON i.side_id=v.side_id AND i.job_id=v.origin_job_id
  UNION ALL
  SELECT v.side_id,v.record_id,v.version,NULL,t.record_id,t.expected_version,CASE WHEN t.record_id=v.record_id THEN 0 ELSE 1 END
    FROM memory_versions v JOIN memory_job_targets t ON t.side_id=v.side_id AND t.job_id=v.origin_job_id
)
SELECT side_id,record_id,version,evidence_id,parent_record_id,parent_version,max(require_current) AS require_current,
  CASE WHEN evidence_id IS NOT NULL THEN 'e:'||evidence_id ELSE 'p:'||parent_record_id||':'||parent_version END AS edge_id
FROM edges GROUP BY side_id,record_id,version,evidence_id,parent_record_id,parent_version;

-- Effective replay barrier. A forgotten ancestor blocks every dependent version.
CREATE VIEW memory_blocked_versions AS
WITH RECURSIVE blocked(side_id,record_id,version) AS (
  SELECT v.side_id,v.record_id,v.version FROM memory_versions v JOIN memory_records r USING(side_id,record_id)
    WHERE r.lifecycle='forgotten'
  UNION
  SELECT v.side_id,v.record_id,v.version FROM memory_versions v JOIN memory_tombstones t
    ON t.side_id=v.side_id AND t.target_record_id=v.record_id AND (t.target_version IS NULL OR t.target_version=v.version)
  UNION
  SELECT p.side_id,p.record_id,p.version FROM memory_effective_provenance p
    JOIN evidence_snapshots e ON e.side_id=p.side_id AND e.evidence_id=p.evidence_id
    JOIN memory_sources s ON s.side_id=e.side_id AND s.source_id=e.source_id
    JOIN memory_forbidden_sources t ON t.side_id=s.side_id AND t.source_id=s.source_id
  UNION
  SELECT p.side_id,p.record_id,p.version FROM memory_effective_provenance p JOIN blocked b
    ON p.side_id=b.side_id AND p.parent_record_id=b.record_id AND p.parent_version=b.version
) SELECT side_id,record_id,version FROM blocked;

-- Candidate/declared verification only; caller additionally checks scope, expiry and freshness.
CREATE VIEW memory_current_versions AS
SELECT r.side_id,r.record_id,r.record_type,r.knowledge_kind,r.topic_key,r.revision AS record_revision,r.created_at_ms,
       v.version,v.content,v.details_json,v.scope_kind,v.scope_key,v.conditions_json,v.scope_hash,
       v.valid_from_ms,v.valid_until_ms,coalesce(k.result,'candidate') AS declared_verification,
       k.verification_seq,k.evidence_id AS verification_evidence_id,k.valid_until_ms AS verification_valid_until_ms
FROM memory_records r JOIN memory_versions v ON v.side_id=r.side_id AND v.record_id=r.record_id AND v.version=r.current_version
LEFT JOIN memory_verifications k ON k.verification_seq=(
  SELECT max(x.verification_seq) FROM memory_verifications x WHERE x.side_id=v.side_id AND x.record_id=v.record_id AND x.version=v.version AND x.scope_hash=v.scope_hash)
WHERE r.lifecycle='active' AND (v.origin_job_id IS NULL OR EXISTS(
  SELECT 1 FROM memory_jobs j WHERE j.side_id=v.side_id AND j.job_id=v.origin_job_id AND j.state='succeeded')) AND NOT EXISTS(
  SELECT 1 FROM memory_blocked_versions b WHERE b.side_id=v.side_id AND b.record_id=v.record_id AND b.version=v.version);

CREATE TRIGGER streams_update BEFORE UPDATE ON source_streams BEGIN
  SELECT CASE WHEN NEW.side_id<>OLD.side_id OR NEW.stream_id<>OLD.stream_id OR NEW.stream_key<>OLD.stream_key OR NEW.generation<>OLD.generation
    OR NEW.source_identity<>OLD.source_identity OR NEW.source_kind<>OLD.source_kind OR NEW.cursor_kind<>OLD.cursor_kind
    OR NEW.session_id IS NOT OLD.session_id OR NEW.host_kind IS NOT OLD.host_kind
    OR NEW.position<OLD.position OR NEW.revision<>OLD.revision+1 OR OLD.state='retired'
    THEN RAISE(ABORT,'stream identity/position/revision violation') END;
END;
CREATE TRIGGER sources_update BEFORE UPDATE ON memory_sources BEGIN
  SELECT CASE WHEN NEW.side_id<>OLD.side_id OR NEW.source_id<>OLD.source_id OR NEW.kind<>OLD.kind OR NEW.canonical_key<>OLD.canonical_key
    OR NEW.fingerprint_version<>OLD.fingerprint_version OR NEW.fingerprint<>OLD.fingerprint OR NEW.source_ref_json<>OLD.source_ref_json
    OR NEW.created_at_ms<>OLD.created_at_ms OR NEW.revision<>OLD.revision+1
    OR (OLD.current_revision IS NOT NULL AND (NEW.current_revision IS NULL OR NEW.current_revision<OLD.current_revision))
    THEN RAISE(ABORT,'source identity/revision violation') END;
END;
CREATE TRIGGER evidence_no_update BEFORE UPDATE ON evidence_snapshots BEGIN SELECT RAISE(ABORT,'immutable evidence'); END;
CREATE TRIGGER evidence_no_delete BEFORE DELETE ON evidence_snapshots BEGIN SELECT RAISE(ABORT,'retention requires a separate approved operation'); END;
CREATE TRIGGER versions_no_update BEFORE UPDATE ON memory_versions BEGIN SELECT RAISE(ABORT,'immutable content version'); END;
CREATE TRIGGER versions_no_delete BEFORE DELETE ON memory_versions BEGIN SELECT RAISE(ABORT,'immutable content version'); END;
CREATE TRIGGER versions_next BEFORE INSERT ON memory_versions BEGIN
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM memory_records r WHERE r.side_id=NEW.side_id AND r.record_id=NEW.record_id
    AND r.lifecycle IN ('draft','active') AND NEW.version=coalesce(r.current_version,0)+1)
    THEN RAISE(ABORT,'version is not next active revision') END;
  SELECT CASE WHEN NEW.origin_job_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM memory_publications p JOIN memory_jobs j USING(side_id,job_id)
    WHERE p.side_id=NEW.side_id AND p.job_id=NEW.origin_job_id AND j.state='running')
    THEN RAISE(ABORT,'model output requires a publication transaction') END;
END;
CREATE TRIGGER provenance_insert BEFORE INSERT ON memory_provenance BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM memory_records r WHERE r.side_id=NEW.side_id AND r.record_id=NEW.record_id AND r.current_version>=NEW.version)
    THEN RAISE(ABORT,'published provenance is immutable') END;
  SELECT CASE WHEN NEW.parent_record_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM memory_records r
    WHERE r.side_id=NEW.side_id AND r.record_id=NEW.parent_record_id AND r.current_version>=NEW.parent_version AND r.lifecycle='active')
    THEN RAISE(ABORT,'parent must already be published and active') END;
  SELECT CASE WHEN EXISTS(SELECT 1 FROM memory_blocked_versions b WHERE b.side_id=NEW.side_id AND b.record_id=NEW.parent_record_id AND b.version=NEW.parent_version)
    THEN RAISE(ABORT,'forgotten parent source') END;
  SELECT CASE WHEN EXISTS(SELECT 1 FROM evidence_snapshots e JOIN memory_sources s USING(side_id,source_id)
    JOIN memory_forbidden_sources t ON t.side_id=s.side_id AND t.source_id=s.source_id
    WHERE e.side_id=NEW.side_id AND e.evidence_id=NEW.evidence_id) THEN RAISE(ABORT,'forgotten external source') END;
  SELECT CASE WHEN EXISTS(SELECT 1 FROM memory_versions v WHERE v.side_id=NEW.side_id AND v.record_id=NEW.record_id AND v.version=NEW.version
    AND v.origin_job_id IS NOT NULL AND (
      (NEW.evidence_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM memory_job_inputs i WHERE i.side_id=v.side_id AND i.job_id=v.origin_job_id AND i.evidence_id=NEW.evidence_id)) OR
      (NEW.parent_record_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM memory_job_targets t WHERE t.side_id=v.side_id AND t.job_id=v.origin_job_id
        AND t.record_id=NEW.parent_record_id AND t.expected_version=NEW.parent_version))))
    THEN RAISE(ABORT,'output provenance outside frozen job manifest') END;
END;
CREATE TRIGGER provenance_no_update BEFORE UPDATE ON memory_provenance BEGIN SELECT RAISE(ABORT,'immutable provenance'); END;
CREATE TRIGGER provenance_no_delete BEFORE DELETE ON memory_provenance BEGIN SELECT RAISE(ABORT,'immutable provenance'); END;
CREATE TRIGGER records_update BEFORE UPDATE ON memory_records BEGIN
  SELECT CASE WHEN NEW.side_id<>OLD.side_id OR NEW.record_id<>OLD.record_id OR NEW.record_type<>OLD.record_type
    OR NEW.knowledge_kind IS NOT OLD.knowledge_kind OR NEW.topic_key IS NOT OLD.topic_key OR NEW.created_at_ms<>OLD.created_at_ms
    OR NEW.revision<>OLD.revision+1 OR OLD.lifecycle='forgotten'
    OR (OLD.lifecycle='superseded' AND NEW.lifecycle<>'forgotten')
    OR (NEW.lifecycle='draft')
    OR (NEW.current_version IS NOT OLD.current_version AND NEW.current_version<>coalesce(OLD.current_version,0)+1)
    THEN RAISE(ABORT,'record identity/lifecycle/revision violation') END;
  SELECT CASE WHEN NEW.current_version IS NOT OLD.current_version AND NOT EXISTS(SELECT 1 FROM memory_provenance p
    WHERE p.side_id=NEW.side_id AND p.record_id=NEW.record_id AND p.version=NEW.current_version)
    THEN RAISE(ABORT,'published version requires provenance') END;
  SELECT CASE WHEN NEW.lifecycle='active' AND EXISTS(SELECT 1 FROM memory_blocked_versions b
    WHERE b.side_id=NEW.side_id AND b.record_id=NEW.record_id AND b.version=NEW.current_version)
    THEN RAISE(ABORT,'forgotten version cannot become active') END;
  SELECT CASE WHEN NEW.lifecycle='forgotten' AND NOT EXISTS(SELECT 1 FROM memory_tombstones t
    WHERE t.side_id=NEW.side_id AND t.target_record_id=NEW.record_id AND t.target_version IS NULL)
    THEN RAISE(ABORT,'forget requires a persistent record tombstone') END;
END;
CREATE TRIGGER verifications_scope BEFORE INSERT ON memory_verifications BEGIN
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM memory_versions v WHERE v.side_id=NEW.side_id AND v.record_id=NEW.record_id
    AND v.version=NEW.version AND v.scope_hash=NEW.scope_hash) THEN RAISE(ABORT,'verification scope/version mismatch') END;
  SELECT CASE WHEN NEW.origin_job_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM memory_publications p JOIN memory_jobs j USING(side_id,job_id)
    WHERE p.side_id=NEW.side_id AND p.job_id=NEW.origin_job_id AND j.state='running')
    THEN RAISE(ABORT,'verification output requires a publication transaction') END;
END;
CREATE TRIGGER verifications_no_update BEFORE UPDATE ON memory_verifications BEGIN SELECT RAISE(ABORT,'append-only verification'); END;
CREATE TRIGGER verifications_no_delete BEFORE DELETE ON memory_verifications BEGIN SELECT RAISE(ABORT,'append-only verification'); END;
CREATE TRIGGER tombstones_no_update BEFORE UPDATE ON memory_tombstones BEGIN SELECT RAISE(ABORT,'permanent replay barrier'); END;
CREATE TRIGGER tombstones_no_delete BEFORE DELETE ON memory_tombstones BEGIN SELECT RAISE(ABORT,'permanent replay barrier'); END;
CREATE TRIGGER inputs_insert BEFORE INSERT ON memory_job_inputs BEGIN
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM memory_jobs j WHERE j.side_id=NEW.side_id AND j.job_id=NEW.job_id AND j.state='draft')
    THEN RAISE(ABORT,'job inputs frozen') END;
END;
CREATE TRIGGER inputs_no_update BEFORE UPDATE ON memory_job_inputs BEGIN SELECT RAISE(ABORT,'immutable job inputs'); END;
CREATE TRIGGER inputs_no_delete BEFORE DELETE ON memory_job_inputs BEGIN SELECT RAISE(ABORT,'immutable job inputs'); END;
CREATE TRIGGER targets_insert BEFORE INSERT ON memory_job_targets BEGIN
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM memory_jobs j WHERE j.side_id=NEW.side_id AND j.job_id=NEW.job_id AND j.state='draft')
    THEN RAISE(ABORT,'job targets frozen') END;
END;
CREATE TRIGGER targets_no_update BEFORE UPDATE ON memory_job_targets BEGIN SELECT RAISE(ABORT,'immutable job targets'); END;
CREATE TRIGGER targets_no_delete BEFORE DELETE ON memory_job_targets BEGIN SELECT RAISE(ABORT,'immutable job targets'); END;
CREATE TRIGGER jobs_update BEFORE UPDATE ON memory_jobs BEGIN
  SELECT CASE WHEN NEW.side_id<>OLD.side_id OR NEW.job_id<>OLD.job_id OR NEW.kind<>OLD.kind OR NEW.idempotency_key<>OLD.idempotency_key
    OR NEW.input_hash<>OLD.input_hash OR NEW.policy_json<>OLD.policy_json OR NEW.policy_hash<>OLD.policy_hash OR NEW.created_at_ms<>OLD.created_at_ms
    OR NEW.legacy_attempts<>OLD.legacy_attempts OR NEW.legacy_state IS NOT OLD.legacy_state OR NEW.max_attempts<>OLD.max_attempts
    OR NEW.retry_of_job_id IS NOT OLD.retry_of_job_id
    OR OLD.state IN ('succeeded','failed','cancelled','legacy_done') OR NEW.fence<OLD.fence
    OR NEW.fence>OLD.fence+1 OR (NEW.fence<>OLD.fence AND NOT(OLD.state IN ('queued','retry') AND NEW.state='running'))
    OR (OLD.state<>'running' AND NEW.state='running' AND NEW.fence<>OLD.fence+1)
    THEN RAISE(ABORT,'job identity/fence/terminal violation') END;
  SELECT CASE WHEN NOT (
    (OLD.state='draft' AND NEW.state IN ('queued','quarantined','legacy_done','cancelled')) OR
    (OLD.state IN ('queued','retry') AND NEW.state IN ('running','failed','cancelled','quarantined')) OR
    (OLD.state='running' AND NEW.state IN ('running','retry','succeeded','failed','cancelled','quarantined')) OR
    (OLD.state='quarantined' AND NEW.state IN ('queued','cancelled','legacy_done')))
    THEN RAISE(ABORT,'invalid job state transition') END;
  SELECT CASE WHEN NEW.state='queued' AND NOT EXISTS(SELECT 1 FROM memory_job_inputs i WHERE i.side_id=NEW.side_id AND i.job_id=NEW.job_id)
    THEN RAISE(ABORT,'empty job input manifest') END;
  SELECT CASE WHEN NEW.state='succeeded' AND NOT EXISTS(SELECT 1 FROM memory_publications p WHERE p.side_id=NEW.side_id AND p.job_id=NEW.job_id
    AND p.version_count=(SELECT count(*) FROM memory_versions v WHERE v.side_id=p.side_id AND v.origin_job_id=p.job_id)
    AND p.verification_count=(SELECT count(*) FROM memory_verifications v WHERE v.side_id=p.side_id AND v.origin_job_id=p.job_id))
    THEN RAISE(ABORT,'job completion requires complete publication') END;
  SELECT CASE WHEN NEW.state='succeeded' AND EXISTS(SELECT 1 FROM memory_versions v JOIN memory_records r USING(side_id,record_id)
    WHERE v.side_id=NEW.side_id AND v.origin_job_id=NEW.job_id AND (r.current_version<>v.version OR r.lifecycle<>'active'))
    THEN RAISE(ABORT,'job outputs must be published current versions') END;
END;
CREATE TRIGGER publication_validate BEFORE INSERT ON memory_publications BEGIN
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM memory_jobs j JOIN memory_attempts a ON a.side_id=j.side_id AND a.job_id=j.job_id AND a.fence=j.fence
    JOIN memory_calls c ON c.side_id=a.side_id AND c.attempt_id=a.attempt_id
    WHERE j.side_id=NEW.side_id AND j.job_id=NEW.job_id AND j.state='running' AND j.fence=NEW.fence
    AND j.lease_until_ms>NEW.published_at_ms AND j.lease_owner=a.owner AND a.state='running' AND a.attempt_id=NEW.attempt_id
    AND c.call_id=NEW.call_id AND c.state='succeeded') THEN RAISE(ABORT,'stale or incomplete publication attempt') END;
  SELECT CASE WHEN EXISTS(SELECT 1 FROM memory_job_inputs i JOIN evidence_snapshots e USING(side_id,evidence_id)
    JOIN memory_sources s USING(side_id,source_id) LEFT JOIN memory_forbidden_sources t
      ON t.side_id=s.side_id AND t.source_id=s.source_id
    WHERE i.side_id=NEW.side_id AND i.job_id=NEW.job_id AND (t.source_id IS NOT NULL OR (i.require_current=1 AND s.current_revision IS NOT e.source_revision)))
    THEN RAISE(ABORT,'forgotten or stale job evidence') END;
  SELECT CASE WHEN EXISTS(SELECT 1 FROM memory_job_targets t JOIN memory_records r USING(side_id,record_id)
    WHERE t.side_id=NEW.side_id AND t.job_id=NEW.job_id AND (r.lifecycle<>'active' OR r.current_version<>t.expected_version OR r.revision<>t.expected_revision
      OR coalesce((SELECT max(k.verification_seq) FROM memory_verifications k WHERE k.side_id=t.side_id AND k.record_id=t.record_id AND k.version=t.expected_version),0)<>t.expected_verification_seq
      OR EXISTS(SELECT 1 FROM memory_blocked_versions b WHERE b.side_id=t.side_id AND b.record_id=t.record_id AND b.version=t.expected_version)))
    THEN RAISE(ABORT,'stale publication target') END;
END;
CREATE TRIGGER publications_no_update BEFORE UPDATE ON memory_publications BEGIN SELECT RAISE(ABORT,'immutable publication receipt'); END;
CREATE TRIGGER publications_no_delete BEFORE DELETE ON memory_publications BEGIN SELECT RAISE(ABORT,'immutable publication receipt'); END;
CREATE TRIGGER injections_no_update BEFORE UPDATE ON memory_injections BEGIN SELECT RAISE(ABORT,'one-shot receipt is immutable'); END;
CREATE TRIGGER injections_no_delete BEFORE DELETE ON memory_injections BEGIN SELECT RAISE(ABORT,'one-shot receipt is immutable'); END;
CREATE TRIGGER aliases_no_update BEFORE UPDATE ON legacy_record_ids BEGIN SELECT RAISE(ABORT,'immutable migration alias'); END;
CREATE TRIGGER aliases_no_delete BEFORE DELETE ON legacy_record_ids BEGIN SELECT RAISE(ABORT,'immutable migration alias'); END;
CREATE TRIGGER migrations_no_update BEFORE UPDATE ON schema_migrations BEGIN SELECT RAISE(ABORT,'immutable migration ledger'); END;
CREATE TRIGGER migrations_no_delete BEFORE DELETE ON schema_migrations BEGIN SELECT RAISE(ABORT,'immutable migration ledger'); END;

CREATE TRIGGER records_initial BEFORE INSERT ON memory_records BEGIN
  SELECT CASE WHEN NEW.lifecycle<>'draft' OR NEW.current_version IS NOT NULL OR NEW.revision<>0
    THEN RAISE(ABORT,'record must begin as a transaction-local draft') END;
END;
CREATE TRIGGER jobs_initial BEFORE INSERT ON memory_jobs BEGIN
  SELECT CASE WHEN NEW.state<>'draft' OR NEW.fence<>0 THEN RAISE(ABORT,'job must begin as a draft') END;
END;
CREATE TRIGGER evidence_replay_barrier BEFORE INSERT ON evidence_snapshots BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM memory_forbidden_sources s WHERE s.side_id=NEW.side_id AND s.source_id=NEW.source_id)
    THEN RAISE(ABORT,'forgotten evidence replay') END;
END;
CREATE TRIGGER attempts_initial BEFORE INSERT ON memory_attempts BEGIN
  SELECT CASE WHEN NEW.state<>'running' OR NOT EXISTS(SELECT 1 FROM memory_jobs j WHERE j.side_id=NEW.side_id AND j.job_id=NEW.job_id
    AND j.state='running' AND j.fence=NEW.fence AND j.lease_owner=NEW.owner AND j.lease_until_ms>NEW.started_at_ms)
    THEN RAISE(ABORT,'attempt needs the current live job fence') END;
END;
CREATE TRIGGER attempts_update BEFORE UPDATE ON memory_attempts BEGIN
  SELECT CASE WHEN NEW.side_id<>OLD.side_id OR NEW.attempt_id<>OLD.attempt_id OR NEW.job_id<>OLD.job_id OR NEW.fence<>OLD.fence
    OR NEW.owner<>OLD.owner OR NEW.session_id<>OLD.session_id OR NEW.binding_generation<>OLD.binding_generation
    OR NEW.started_at_ms<>OLD.started_at_ms OR OLD.state<>'running' OR NEW.state='running'
    THEN RAISE(ABORT,'attempt identity/terminal violation') END;
END;
CREATE TRIGGER calls_initial BEFORE INSERT ON memory_calls BEGIN
  SELECT CASE WHEN NEW.state<>'planned' OR NOT EXISTS(SELECT 1 FROM memory_attempts a JOIN memory_jobs j USING(side_id,job_id)
    WHERE a.side_id=NEW.side_id AND a.attempt_id=NEW.attempt_id AND a.state='running' AND j.state='running' AND j.fence=a.fence
      AND j.lease_until_ms>NEW.created_at_ms)
    THEN RAISE(ABORT,'call needs the current live attempt') END;
END;
CREATE TRIGGER calls_update BEFORE UPDATE ON memory_calls BEGIN
  SELECT CASE WHEN NEW.side_id<>OLD.side_id OR NEW.call_id<>OLD.call_id OR NEW.attempt_id<>OLD.attempt_id OR NEW.ordinal<>OLD.ordinal
    OR NEW.profile_id<>OLD.profile_id OR NEW.config_hash<>OLD.config_hash OR NEW.request_deadline_ms<>OLD.request_deadline_ms OR NEW.created_at_ms<>OLD.created_at_ms
    OR NOT ((OLD.state='planned' AND NEW.state IN ('reserved','cancelled','unknown')) OR
      (OLD.state='reserved' AND NEW.state IN ('dispatching','cancelled','unknown')) OR
      (OLD.state='dispatching' AND NEW.state IN ('succeeded','failed','unknown')) OR
      (OLD.state='unknown' AND NEW.state IN ('succeeded','failed')))
    THEN RAISE(ABORT,'call identity/state violation') END;
END;
CREATE TRIGGER records_no_delete BEFORE DELETE ON memory_records BEGIN SELECT RAISE(ABORT,'use soft forget'); END;
CREATE TRIGGER sources_no_delete BEFORE DELETE ON memory_sources BEGIN SELECT RAISE(ABORT,'retain source identity'); END;
CREATE TRIGGER streams_no_delete BEFORE DELETE ON source_streams BEGIN SELECT RAISE(ABORT,'retain stream incarnation'); END;
CREATE TRIGGER jobs_no_delete BEFORE DELETE ON memory_jobs BEGIN SELECT RAISE(ABORT,'retain job audit'); END;
CREATE TRIGGER attempts_no_delete BEFORE DELETE ON memory_attempts BEGIN SELECT RAISE(ABORT,'retain attempt audit'); END;
CREATE TRIGGER calls_no_delete BEFORE DELETE ON memory_calls BEGIN SELECT RAISE(ABORT,'retain call audit'); END;
-- Authentication and semantic verification remain trusted-host responsibilities.
CREATE TRIGGER version_target_guard BEFORE INSERT ON memory_versions WHEN NEW.origin_job_id IS NOT NULL BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM memory_records r WHERE r.side_id=NEW.side_id AND r.record_id=NEW.record_id AND r.current_version IS NOT NULL)
    AND NOT EXISTS(SELECT 1 FROM memory_job_targets t WHERE t.side_id=NEW.side_id AND t.job_id=NEW.origin_job_id AND t.record_id=NEW.record_id
      AND t.expected_version=NEW.version-1)
    THEN RAISE(ABORT,'model replacement needs a pinned target') END;
END;
CREATE TRIGGER verification_proof_guard BEFORE INSERT ON memory_verifications WHEN NEW.result='verified' BEGIN
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM evidence_snapshots e JOIN memory_sources s USING(side_id,source_id)
    WHERE e.side_id=NEW.side_id AND e.evidence_id=NEW.evidence_id AND
      ((NEW.method='user_assertion' AND s.kind='assertion') OR
       (NEW.method IN ('source_check','tool_check') AND s.kind='verification_report')))
    THEN RAISE(ABORT,'verified result needs a typed trusted report') END;
END;
CREATE TRIGGER barrier_alias_no_update BEFORE UPDATE ON source_barrier_aliases BEGIN SELECT RAISE(ABORT,'permanent compatibility barrier'); END;
CREATE TRIGGER barrier_alias_no_delete BEFORE DELETE ON source_barrier_aliases BEGIN SELECT RAISE(ABORT,'permanent compatibility barrier'); END;
PRAGMA user_version = 3;
COMMIT;
