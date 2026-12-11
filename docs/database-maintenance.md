# Explicit database maintenance

Maintenance tooling is not permission to operate on production. Every real cutover requires a separate explicit user/operator authorization. Commands do not stop processes, deploy code, restart services, call models, or perform Git operations. Ordinary opens, queries, and status never call the importer.

## Source-tree CLI and API

Requires Node >=24 with `node:sqlite` backup support. Run `node database-maintenance.mjs --help`. All database/run/root paths are explicit canonical absolute paths. Files must not be symlinks or hardlinks. The filesystem root `/`, the home directory itself, and the broad home `.pi` / `.config/pi-cowork` roots are always refused. Descendant default-state locations are refused unless `prepare` receives a `productionAuthorization` bound to the exact real root, run directory, complete database specs, host, UID and a validity window of at most 24 hours. No generic `force` flag or environment bypass exists. This explicit authorization does not replace stopped-writer proof or any backup/cutover check. Other locations still require separate operational authorization; path classification cannot discover every production deployment.

| Command | API | Effect |
|---|---|---|
| `diagnose DATABASE` | `diagnoseDatabase(path)` | Read-only schema/count/integrity inspection; never creates a missing DB |
| `backup SOURCE NEW_BACKUP` | `backupDatabase(source,destination)` | SQLite online backup, integrity, SHA-256 and logical digest; never a main-file-only copy |
| `capture PID` | `captureProcessIdentity(pid)` | Read Linux `/proc` start ticks, boot ID and UID while the process is running |
| `prepare SPEC_JSON` | `prepareMaintenance({stateRoot,directory,databases})` | Create a private run manifest; no sentinel, DB write, or writer stop |
| `authorize RUN_DIRECTORY AUTH_JSON` | `renewProductionAuthorization(directory,auth)` | Renew an existing, unreleased authorization for exactly the same root/run/database scope; retain authorization history |
| `status RUN_DIRECTORY` | `readMaintenanceManifest(directory)` | Read the journal only; does not repair anything |
| `acquire RUN_DIRECTORY PROOF_JSON` | `acquireMaintenance(directory,proof)` | Verify offline contract, acquire exclusive root lock, then fence compatible openers |
| `backup-set RUN_DIRECTORY PROOF_JSON` | `backupMaintenanceSet(directory,proof)` | Back up the whole declared set under a common stopped-writer boundary |
| `shadow RUN_DIRECTORY PROOF_JSON` | `buildMaintenanceShadows(directory,proof)` | Convert only fresh private shadows and write per-file validation reports |
| `recover-lock RUN_DIRECTORY PROOF_JSON` | `recoverMaintenanceLock(directory,proof)` | Recover a dead operation coordinator; refuse any live/inaccessible recorded PID |
| `cutover RUN_DIRECTORY PROOF_JSON CUTOVER:RUN_ID` | `cutoverMaintenanceSet(directory,proof,confirmation)` | Explicit, separately authorized, journaled whole-set replacement |
| `release RUN_DIRECTORY PROOF_JSON RELEASE:RUN_ID` | `releaseMaintenanceWriters(directory,proof,confirmation)` | Persist irreversible release mark, then remove compatible-client gates |

### Explicit production authorization

Add this field to the preparation spec only after the user has authorized that exact operational migration:

```json
{
  "productionAuthorization": {
    "version": 1,
    "stateRoot": "/exact/state/root",
    "directory": "/exact/state/root/maintenance-run",
    "databases": [{"path":"/exact/state/root/channels.sqlite","family":"registry"}],
    "host": "actual hostname",
    "uid": 1000,
    "issuedAtMs": 0,
    "expiresAtMs": 0,
    "approvedBy": "operator / change ticket",
    "userRequest": "verbatim explicit operational authorization",
    "acknowledgement": "AUTHORIZE_EXACT_DATABASE_SET_CUTOVER_NO_POST_RELEASE_ROLLBACK"
  }
}
```

Replace timestamps with real current/future milliseconds (at most 24 hours apart), and include **every** declared member, family and channel identity. The root/run/spec set must match `prepare` exactly. The durable manifest retains the authorization and renewal history; it is an operator attestation, not a cryptographic permission or an automatically granted user approval. Authorization is checked again for mutation phases. Expired journals remain readable with `status`; use `authorize` with fresh explicit authorization for the same scope. It cannot widen scope, undo writer release, bypass a live coordinator lock, or substitute for fresh offline proof. After a crash following irreversible release, repeated release only finishes removing matching gates.

Database specs use `family: "memory" | "budget" | "registry" | "handoff"`; memory/handoff require an explicit `channelId`. Include every related user-level budget/registry and channel-level hot/memory database. The tool cannot infer an omitted database or a remote host. All members and the new run directory must be under one explicit real root, on the same filesystem. Use the same maintenance root for every run covering that state set; do not create overlapping maintenance scopes.

A standalone online `backup` is single-database consistent, not a common multi-database boundary. Its source connection is read-only, but SQLite may create WAL coordination sidecars. Backup outputs are normalized to rollback-journal mode only **after** the backup API closes, then fsynced and checksummed. Sources are never copied with `copyFile` or changed to another journal mode. Private shadows also use standalone rollback journaling; changing runtime journal policy later is a separately reviewed integration decision.

**Diagnostics and WAL:** SQLite's `readOnly` open can create `-wal`/`-shm` even for a closed WAL-mode database. To meet the no-creation diagnostic contract, WAL-mode files receive a 100-byte header-only result (`shape: uninspected-wal`) with an explicit reason. For SQL diagnostics, explicitly make a consistent backup and inspect that private artifact. No `immutable=1` shortcut ignores WAL. Preparation accepts an uninspected WAL member provisionally; the backed-up shape must pass exact recognition before conversion.

## Offline proof: concrete contract, not automatic process discovery

A sentinel only fences compatible **new opens**. It cannot stop already-loaded old code. Before `acquire`, the authorized operator must:

1. Inventory every relevant Pi/Desktop/SSH/AGY process, integration/memory worker, and restarting supervisor across the complete declared scope. Inventory remote hosts separately.
2. Capture each local PID with `capture` **before** stopping it. Preserve the returned `{pid,startTicks,bootId,uid}` identities.
3. Separately stop those processes and supervisors using the approved operational procedure. The tooling does not send signals, restart processes, or claim it discovered all writers.
4. Account for uncertain external requests without refunding legacy charges; ensure all future entrypoints are compatible with the gates and new formats.
5. Supply and attest the exact scope using this proof structure:

```json
{
  "version": 1,
  "runId": "THE-PREPARED-RUN-ID",
  "host": "EXACT-os.hostname()",
  "bootId": "CAPTURED-LINUX-BOOT-ID",
  "issuedAtMs": 0,
  "processes": [{"pid": 1234, "startTicks": "123456", "bootId": "CAPTURED-LINUX-BOOT-ID", "uid": 1000}],
  "databasePaths": ["/explicit/offline/root/memory.sqlite", "/explicit/offline/root/budget.sqlite"],
  "attestor": "responsible operator/change ticket",
  "attestation": "ALL_WRITERS_STOPPED_SUPERVISORS_DISABLED_COMPATIBLE_ENTRYPOINTS_ONLY",
  "externalRequests": "NONE_OR_ACCOUNTED_WITHOUT_REFUND"
}
```

`issuedAtMs` must be the actual current timestamp, not zero; proofs expire after five minutes and must be refreshed honestly for later phases. The implementation validates format, host, boot, exact database set, positive distinct PIDs, numeric start identities/UIDs, and independently probes **every supplied PID** with signal 0. Any live PID (including PID reuse or a zombie), EPERM, or ambiguous result refuses progress. Start identities establish the recorded pre-stop inventory; their historical authenticity and inventory completeness remain the named operator's attestation, not a claim of cryptographic process discovery.

Only a newly created fixture/offline set that **never had a writer process** may use an empty `processes` array with `noWriterProcessesEverStarted: true`. This is not an escape hatch for unidentified production writers. The tests use this declaration for their own temporary fixtures, plus real captured child PIDs to test absence checking. Linux `/proc` is currently required; Windows/remote proof automation is not implemented.

Lock files and `.cowork-maintenance` are cooperative same-UID coordination, not a hostile-user sandbox. Keep directories private and do not manually remove gates to reopen databases.

## Conversion rules

Hot-store migration additionally recognizes six reviewed complete historical schema fingerprints from `database-legacy.ts`. The schema-only fixtures document the exact tables/indexes/triggers; runtime never derives trust from these fixtures or a supplied arbitrary checksum. Notification delivery receipts and all original columns/rowids remain intact. Old extra-check fields are historical evidence only; no queued/running integration may be carried into a runtime that cannot execute those extra checks.

`memory-migration.ts` is independent of `memory-store.ts` and imports no test/design fixtures. Its reviewed legacy DDL is pinned in runtime code, including exact approved table constraints and optional historical indexes/revision triggers. It recognizes only v0/five-table, v2/six-table, v2/ten-table memory and v0 `daily`/`leases` budget. Wrong version/shape combinations, altered constraints, unknown columns/tables/indexes/triggers, application IDs, and future versions refuse conversion. Missing optional historical indexes are tolerated; present ones must match exactly. The historical revision-trigger suite must be absent or complete; a partial suite is rejected. Low-level import APIs establish their own consistent source read transaction when the caller has not already opened one.

- All sides are retained. One valid old episode/note becomes one independent record/version 1. Superseded old IDs are **not merged**; `legacy_record_ids` and parent provenance point to the exact old version.
- Legacy `verified_by` is preserved in `details_json.legacyVerifiedBy` and compatibility field `verifiedBy`, as historical metadata only. No verified rows, model calls, attempts, publications, leases, or fictitious per-call usage are manufactured.
- `details_json` includes `scope`, `sourceRefs`, `verifiedBy`, `modelId`, `legacyScope`, `legacyVerifiedBy`, `legacyGeneration`, `legacyUpdatedAt`, and `legacyRowEvidence`. Episodes additionally use public camelCase fields `role`, `goal`, `summaryShort`, `summaryDetail`, `approach`, `rationale`, `failedAttempts`, `validation`, `nextStep`, `taskId`, `modelId`, `generation`; notes include `kind` and `content`. The relational scope remains `side / legacy-uninterpreted`, never a guessed host/repository condition. Oversized historical details are available through `legacyRowEvidence` with `detailsInArchive: true` rather than silently truncated.
- Every source row from all legacy tables is losslessly retained as private `legacy_archive` evidence chunks: table, row index/hash, UTF-8 byte length, byte offset, base64 bytes, and import-observation semantics. This includes raw errors, cursors, revisions, invalid records and orphan job payloads. These artifacts can contain sensitive source bodies and are not printed by CLI reports. Budget raw rows remain in its private report archive and consistent original backup.
- References are validated structurally. Invalid timestamps, cross-side/missing parents, provenance/replacement cycles and dependent records are isolated as explicit gaps; they do not receive misleading old-ID aliases. Reports account for imported plus quarantined counts. Strict UTC ISO millisecond parsing uses calendar roundtrip, rejecting normalized dates and timezone alternatives.
- External pointer keys equal canonical JSON of the legacy canonical reference. Evidence payloads retain public `key`, `content`, `sourceRefs`, optional `range`/`milestone` at top level, alongside `kind: legacy_payload`, `availability`, and `redaction` metadata. Evidence content hashes bind canonical `{payload,taskId}`. Event payloads with a proven task/sequence use the runtime v2 event identity; v2 fingerprints are SHA-256 of canonical `["memory-source-v2", kind, key]`. V1 fingerprints preserve the historical **JSON.stringify**, property order, POSIX lexical file normalization, task-independent commit ID and path-independent message identity. Payload identities carry every applicable v1 barrier alias. Commit ledger IDs are not invented from ambiguous legacy rows; unknown payload identities remain explicitly legacy imports.
- Full ten-table conversion validates both evidence and job-payload copies, pins unique ordered job inputs to immutable snapshots, reuses identical copies and preserves conflicting copies separately. A conflict quarantines the job and blocks cutover. `done` becomes `legacy_done`; all other legacy states remain quarantined, with no live lease. Missing input copies never cause the tool to read old log paths or run a model. Invalid jobs retain original archive evidence and explicit error codes.
- Cursor reconciliation uses only the historical collector's exact local/SSH key construction. Equal offsets remain `MIGRATED_BINDING_UNVERIFIED`; conflicting offsets become position 0 plus `MIGRATION_CURSOR_CONFLICT`, **not permission to resume from zero**. Other collection keys and hot-feed watermarks stay gaps until independently validated. The tool does not reconnect source capabilities or enable collection. **There is no cursor-adoption API in this module.** Review saved prefix evidence, source identity/binding, authorization and hot watermarks manually; a separately validated runtime adoption/retry path is required. Removing a gap or replaying from zero is not a supported maintenance operation.
- Existing valid v1 tombstones preserve exact fingerprints, references and first timestamps, including orphan tombstones. V0 forgotten records backfill recursive source closure and full-record barriers. Conflicting forget timestamps or invalid tombstones block cutover. Injection triples/hash/first timestamps are retained exactly; invalid receipts block cutover.
- Old daily calls/tokens are immutable opening balances only, with strict real UTC days and safe integers. Old leases are archived and invalidated without refunds or fabricated ledger calls.

Validation checks integrity, foreign keys, every original archive row's reconstructed bytes, record/quarantine counts, exact legacy aliases, provenance presence, tombstone coverage/first times, evidence checksums, input manifests, no fabricated runtime authority, and receipt/job counts. Per-file backup/shadow/report hashes and logical data digests bind the multi-database manifest. A report with a blocking gap leaves the shadow `read_only`; cutover is refused. Do not edit reports to bypass that decision: checksums bind them.

## Cutover, crash recovery and release

A separately authorized cutover requires fresh offline proof, a valid production authorization when applicable, and `CUTOVER:<runId>`; it revalidates the complete set before changing any live path.

The root lock is exclusive (`wx`); the sentinel fences compatible opens. Each operation additionally has a PID-bearing exclusive coordinator lock. Manifest updates are temp-write/fsync/rename/directory-fsync. Before source replacement, the source logical digest must still match the common offline backup; SQLite is checkpointed only in this explicitly confirmed offline cutover. Any remaining SQLite sidecar refuses replacement.

Each file journals `checkpointed`, `original_saved`, `installed`, and `verified`. The original file remains a private recovery artifact. A process can die between rename and journal update: recovery checks exact artifact presence/hashes instead of assuming rename atomicity across the entire set. `recover-lock` removes only a dead coordinator's operation lock under a fresh scope proof; `cutover` then resumes **forward only**, keeping the whole set fenced until all members are verified. There is no automatic rollback or old-snapshot restore command.

Partial **backup or shadow construction** with no completed checksum is intentionally not auto-adopted. Preserve its evidence and gates; manual reviewed artifact cleanup/replanning is required. Do not treat a partial artifact as a validated snapshot.

`release` writes `writersReleased: true` durably **before** removing either gate. After this irreversible mark, cutover and recovery reject snapshot replacement even if a compatible writer has already reopened the database. A repeated release can only reclaim a dead operation coordinator and finish removing matching gates after a crash. It still refuses a live/inaccessible coordinator PID. No path back to old snapshots is offered. Restoring after release requires a separately designed new-write export/forward repair procedure. Unknown release history must be treated as released.

## Limits and validation scope

The tests use fresh system temporary fixture directories and an isolated subprocess HOME for protected-root authorization; they cover all three memory shapes, malformed/newer shapes, invalid dates, all sides, exact old-ID/supersession semantics, full payloads, v1 barriers, opening balances, WAL backup, real PID absence and a real subprocess exit between cutover renames. These automated tests do not certify an operational production rollout; actual inventory and cutover receipts are separate delivery artifacts.

The importer materializes rows and a fresh in-memory target before SQLite-backing it to a shadow. This favors isolation and correctness, not large-database streaming; measure memory for large datasets before a separately authorized rehearsal. Remote host discovery, Git object/ref preservation, external log reachability, hot/stream watermark reconciliation, ACL verification on Windows/WSL, and deployment packaging are operator/integration gates, not automatic features.

The source-tree tool-definition hash includes maintenance/importer/factory/hot-initializer TypeScript and runtime SQL assets. A packaged build must explicitly ship these assets or adapt the build-time definition hash under review; this task does not change the package/build system.
