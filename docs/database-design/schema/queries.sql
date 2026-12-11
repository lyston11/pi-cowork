-- 设计查询示例，仅在隔离夹具编译/验证；不得对生产库直接执行。
-- Parameters are supplied by trusted host code. Tenant is NEVER taken from model arguments.
-- Each @query marker is independently compiled by validation/queries.test.mjs.

-- @query memory list_candidates
WITH scanned AS (
  SELECT side_id,record_id,created_at_ms FROM memory_records
  WHERE side_id=$side AND lifecycle='active' AND record_type=$record_type
    AND (created_at_ms,record_id)<($before_time,$before_id)
  ORDER BY created_at_ms DESC,record_id DESC LIMIT $scan_limit
)
SELECT c.* FROM scanned p JOIN memory_current_versions c USING(side_id,record_id)
WHERE ($query='' OR instr(lower(c.content),lower($query))>0)
ORDER BY p.created_at_ms DESC,p.record_id DESC LIMIT $limit;

-- @query memory scanned_tail
WITH scanned AS (
  SELECT record_id,created_at_ms FROM memory_records
  WHERE side_id=$side AND lifecycle='active' AND record_type=$record_type
    AND (created_at_ms,record_id)<($before_time,$before_id)
  ORDER BY created_at_ms DESC,record_id DESC LIMIT $scan_limit
)
SELECT record_id,created_at_ms FROM scanned ORDER BY created_at_ms,record_id LIMIT 1;

-- @query memory task_provenance_walk
WITH RECURSIVE related(side_id,record_id,version) AS (
  SELECT p.side_id,p.record_id,p.version FROM evidence_snapshots e INDEXED BY evidence_task_lookup
    CROSS JOIN memory_effective_provenance p ON p.side_id=e.side_id AND p.evidence_id=e.evidence_id
    WHERE e.side_id=$side AND e.task_id=$task_id
  UNION
  SELECT p.side_id,p.record_id,p.version FROM memory_effective_provenance p JOIN related r
    ON p.side_id=r.side_id AND p.parent_record_id=r.record_id AND p.parent_version=r.version
  LIMIT $walk_limit
)
SELECT side_id,record_id,version FROM related;

-- @query memory topic_candidates
SELECT c.* FROM memory_records r JOIN memory_current_versions c USING(side_id,record_id)
WHERE r.side_id=$side AND r.topic_key=$topic_key AND r.knowledge_kind=$knowledge_kind AND r.lifecycle='active'
  AND (r.created_at_ms,r.record_id)<($before_time,$before_id)
ORDER BY r.created_at_ms DESC,r.record_id DESC LIMIT $limit;

-- @query memory evidence_dependents
SELECT p.record_id,p.version FROM memory_effective_provenance p
WHERE p.side_id=$side AND p.evidence_id=$evidence_id
  AND (p.record_id,p.version)>($after_record,$after_version)
ORDER BY p.record_id,p.version LIMIT $limit;

-- @query memory latest_verification
SELECT * FROM memory_verifications
WHERE side_id=$side AND record_id=$record_id AND version=$version AND scope_hash=$scope_hash
ORDER BY verification_seq DESC LIMIT 1;

-- @query memory due_jobs
SELECT j.* FROM memory_jobs j
WHERE j.side_id=$side AND j.state IN ('queued','retry') AND j.next_attempt_at_ms<=$now
ORDER BY j.next_attempt_at_ms,j.created_at_ms,j.job_id LIMIT $limit;

-- @query memory claim_job_cas
UPDATE memory_jobs SET state='running',fence=fence+1,lease_owner=$owner,lease_until_ms=$until,updated_at_ms=$now
WHERE side_id=$side AND job_id=$job_id AND fence=$expected_fence AND state IN ('queued','retry')
  AND next_attempt_at_ms<=$now
  AND NOT EXISTS(SELECT 1 FROM memory_jobs active WHERE active.side_id=$side AND active.state='running')
RETURNING job_id,fence,lease_owner,lease_until_ms;

-- @query memory expired_jobs
SELECT side_id,job_id,fence,lease_owner,lease_until_ms FROM memory_jobs
WHERE side_id=$side AND state='running' AND lease_until_ms<=$now
ORDER BY lease_until_ms,job_id LIMIT $limit;

-- @query memory publication_receipt
SELECT p.* FROM memory_publications p JOIN memory_jobs j USING(side_id,job_id)
WHERE p.side_id=$side AND p.job_id=$job_id AND j.state='succeeded';

-- @query memory injection_receipt
SELECT snapshot_hash,injected_at_ms FROM memory_injections
WHERE side_id=$side AND binding_generation=$binding_generation AND session_id=$session_id;

-- @query memory queue_counts
SELECT state,count(*) AS count FROM memory_jobs WHERE side_id=$side GROUP BY state;

-- @query memory source_gaps
SELECT stream_id,stream_key,generation,position,gap_code,locator_json FROM source_streams
WHERE side_id=$side AND state='gap' AND stream_id>$after_stream ORDER BY stream_id LIMIT $limit;

-- @query budget existing_reservation
SELECT * FROM model_call_ledger WHERE call_id=$call_id;

-- @query budget admission_day_usage
SELECT calls,tokens FROM daily_budget_usage WHERE utc_day=$utc_day;

-- @query budget active_slots
SELECT count(*) AS count FROM model_call_ledger
WHERE state IN ('reserved','dispatching') AND slot_until_ms>$now;

-- @query budget dispatch_once
UPDATE model_call_ledger SET state='dispatching',revision=revision+1,dispatch_at_ms=$now
WHERE call_id=$call_id AND state='reserved' AND revision=$expected_revision AND slot_owner=$owner
  AND slot_until_ms>$now AND request_deadline_ms>$now
RETURNING call_id,request_deadline_ms;

-- @query budget call_audit
SELECT call_id,ordinal,profile_id,state,reserved_tokens,actual_input_tokens,actual_output_tokens,charged_tokens
FROM model_call_ledger
WHERE channel_id=$channel AND side_id=$side AND job_id=$job_id AND attempt_id=$attempt_id AND ordinal>$after_ordinal
ORDER BY ordinal LIMIT $limit;
