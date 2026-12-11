-- 设计稿：仅供评审与隔离验证。禁止对生产数据库直接执行。
-- Target: user-level cowork-memory-budget schema version 1. NOT an upgrade script.
-- No prompt bodies, source text, endpoint credentials or private reasoning belong in this DB.
PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;
CREATE TABLE db_meta (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  family TEXT NOT NULL CHECK(family='cowork-memory-budget'),
  store_id TEXT NOT NULL,
  schema_version INTEGER NOT NULL CHECK(schema_version=1),
  min_reader INTEGER NOT NULL CHECK(min_reader=1),
  min_writer INTEGER NOT NULL CHECK(min_writer=1),
  mode TEXT NOT NULL CHECK(mode IN ('migrating','ready','read_only')),
  created_at_ms INTEGER NOT NULL CHECK(created_at_ms>=0)
) STRICT;
CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY CHECK(version>0),
  predecessor INTEGER NOT NULL CHECK(predecessor>=0 AND predecessor<version),
  migration_key TEXT NOT NULL UNIQUE,
  checksum TEXT NOT NULL CHECK(length(checksum)=64 AND checksum NOT GLOB '*[^0-9a-f]*'),
  applied_at_ms INTEGER NOT NULL CHECK(applied_at_ms>=0)
) STRICT;

-- Imported old totals are evidence of totals ONLY. Never manufacture individual calls.
CREATE TABLE legacy_budget_balances (
  utc_day TEXT PRIMARY KEY CHECK(length(utc_day)=10 AND date(utc_day) IS NOT NULL AND date(utc_day)=utc_day),
  calls INTEGER NOT NULL CHECK(calls>=0),
  tokens INTEGER NOT NULL CHECK(tokens>=0),
  import_id TEXT NOT NULL,
  imported_at_ms INTEGER NOT NULL CHECK(imported_at_ms>=0)
) STRICT;

-- A reservation and its eventual outcome are one idempotent row, not two mutable balances.
CREATE TABLE model_call_ledger (
  call_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  side_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK(ordinal>=1),
  profile_id TEXT NOT NULL,
  runner TEXT NOT NULL CHECK(runner IN ('http','pi-cli')),
  provider_model TEXT NOT NULL,
  config_hash TEXT NOT NULL CHECK(length(config_hash)=64 AND config_hash NOT GLOB '*[^0-9a-f]*'),
  request_hash TEXT NOT NULL CHECK(length(request_hash)=64 AND request_hash NOT GLOB '*[^0-9a-f]*'),
  reserved_input_tokens INTEGER NOT NULL CHECK(reserved_input_tokens>=0),
  reserved_output_tokens INTEGER NOT NULL CHECK(reserved_output_tokens>=1),
  reserved_tokens INTEGER GENERATED ALWAYS AS (reserved_input_tokens+reserved_output_tokens) STORED,
  actual_input_tokens INTEGER CHECK(actual_input_tokens>=0),
  actual_output_tokens INTEGER CHECK(actual_output_tokens>=0),
  usage_source TEXT NOT NULL CHECK(usage_source IN ('unknown','provider','cli')),
  state TEXT NOT NULL CHECK(state IN ('reserved','dispatching','succeeded','failed','unknown','cancelled')),
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0),
  slot_owner TEXT,
  slot_until_ms INTEGER,
  request_deadline_ms INTEGER NOT NULL,
  reserved_at_ms INTEGER NOT NULL CHECK(reserved_at_ms>=0),
  utc_day TEXT GENERATED ALWAYS AS (strftime('%Y-%m-%d',reserved_at_ms/1000,'unixepoch')) STORED NOT NULL,
  dispatch_at_ms INTEGER,
  completed_at_ms INTEGER,
  error_code TEXT,
  charged_calls INTEGER GENERATED ALWAYS AS (CASE WHEN state='cancelled' THEN 0 ELSE 1 END) STORED,
  charged_tokens INTEGER GENERATED ALWAYS AS (
    CASE WHEN state='cancelled' THEN 0 ELSE max(reserved_input_tokens+reserved_output_tokens,
      coalesce(actual_input_tokens,0)+coalesce(actual_output_tokens,0)) END) STORED,
  UNIQUE(channel_id,side_id,job_id,attempt_id,ordinal),
  CHECK(request_deadline_ms>reserved_at_ms),
  CHECK(dispatch_at_ms IS NULL OR (dispatch_at_ms>=reserved_at_ms AND dispatch_at_ms<request_deadline_ms)),
  CHECK((state IN ('reserved','dispatching') AND slot_owner IS NOT NULL AND slot_until_ms IS NOT NULL
    AND slot_until_ms>=request_deadline_ms AND completed_at_ms IS NULL) OR
    (state IN ('succeeded','failed','unknown','cancelled') AND slot_owner IS NULL AND slot_until_ms IS NULL
    AND completed_at_ms IS NOT NULL AND completed_at_ms>=reserved_at_ms)),
  CHECK(state<>'reserved' OR dispatch_at_ms IS NULL),
  CHECK(state NOT IN ('dispatching','succeeded','failed') OR dispatch_at_ms IS NOT NULL),
  CHECK(state<>'cancelled' OR dispatch_at_ms IS NULL),
  CHECK((usage_source='unknown' AND actual_input_tokens IS NULL AND actual_output_tokens IS NULL) OR
        (usage_source<>'unknown' AND (actual_input_tokens IS NOT NULL OR actual_output_tokens IS NOT NULL)))
) STRICT;
CREATE INDEX budget_day_admission ON model_call_ledger(utc_day,state,call_id);
CREATE INDEX budget_active_slots ON model_call_ledger(state,slot_until_ms) WHERE state IN ('reserved','dispatching');
CREATE INDEX budget_job_audit ON model_call_ledger(channel_id,side_id,job_id,attempt_id,ordinal);

CREATE VIEW daily_budget_usage AS
WITH entries(utc_day,calls,tokens) AS (
  SELECT utc_day,charged_calls,charged_tokens FROM model_call_ledger
  UNION ALL SELECT utc_day,calls,tokens FROM legacy_budget_balances
)
SELECT utc_day,sum(calls) AS calls,sum(tokens) AS tokens FROM entries GROUP BY utc_day;

CREATE TRIGGER budget_call_initial BEFORE INSERT ON model_call_ledger BEGIN
  SELECT CASE WHEN NEW.state<>'reserved' OR NEW.revision<>0 OR NEW.usage_source<>'unknown'
    THEN RAISE(ABORT,'call must begin as an uncharged-result reservation') END;
END;
CREATE TRIGGER budget_call_update BEFORE UPDATE ON model_call_ledger BEGIN
  SELECT CASE WHEN NEW.call_id<>OLD.call_id OR NEW.channel_id<>OLD.channel_id OR NEW.side_id<>OLD.side_id
    OR NEW.job_id<>OLD.job_id OR NEW.attempt_id<>OLD.attempt_id OR NEW.ordinal<>OLD.ordinal OR NEW.profile_id<>OLD.profile_id
    OR NEW.runner<>OLD.runner OR NEW.provider_model<>OLD.provider_model OR NEW.config_hash<>OLD.config_hash OR NEW.request_hash<>OLD.request_hash
    OR NEW.reserved_input_tokens<>OLD.reserved_input_tokens OR NEW.reserved_output_tokens<>OLD.reserved_output_tokens
    OR NEW.request_deadline_ms<>OLD.request_deadline_ms OR NEW.reserved_at_ms<>OLD.reserved_at_ms OR NEW.revision<>OLD.revision+1
    OR (OLD.dispatch_at_ms IS NOT NULL AND NEW.dispatch_at_ms IS NOT OLD.dispatch_at_ms)
    OR (OLD.slot_owner IS NOT NULL AND NEW.slot_owner IS NOT NULL AND NEW.slot_owner<>OLD.slot_owner)
    OR OLD.state IN ('succeeded','failed','cancelled')
    OR NOT ((OLD.state='reserved' AND NEW.state IN ('dispatching','unknown','cancelled'))
      OR (OLD.state='dispatching' AND NEW.state IN ('succeeded','failed','unknown'))
      OR (OLD.state='unknown' AND NEW.state IN ('succeeded','failed')))
    THEN RAISE(ABORT,'budget identity/state/revision violation') END;
END;
CREATE TRIGGER budget_call_no_delete BEFORE DELETE ON model_call_ledger BEGIN SELECT RAISE(ABORT,'retain budget audit; archive requires approved retention'); END;
CREATE TRIGGER legacy_budget_no_update BEFORE UPDATE ON legacy_budget_balances BEGIN SELECT RAISE(ABORT,'immutable legacy opening balance'); END;
CREATE TRIGGER legacy_budget_no_delete BEFORE DELETE ON legacy_budget_balances BEGIN SELECT RAISE(ABORT,'immutable legacy opening balance'); END;
CREATE TRIGGER migrations_no_update BEFORE UPDATE ON schema_migrations BEGIN SELECT RAISE(ABORT,'immutable migration ledger'); END;
CREATE TRIGGER migrations_no_delete BEFORE DELETE ON schema_migrations BEGIN SELECT RAISE(ABORT,'immutable migration ledger'); END;
PRAGMA user_version = 1;
COMMIT;
