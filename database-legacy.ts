import { createHash } from 'node:crypto';

/** Reviewed offline 2026-12-11: six exact schemas covering nine historical stores.
 * Each digest pins the WHOLE sorted databaseSchemaInfo array (type/name/table/SQL
 * token hash), not a mix-and-match object allowlist. SQL token order, constraints,
 * indexes and triggers must all match. No runtime input can extend this list.
 * Full reviewed DDL is schema-only test/fixtures/legacy-handoff-profiles.json;
 * that fixture is NOT a runtime asset or source of trust.
 *
 * All pre-ledger profiles lack BOTH commit tables and their three indexes. The
 * initializer creates empty ledgers; integration/delivery hashes are not commits
 * to import. extra_checks_json remains intact as historical evidence. The V3
 * tables and indexes stay untouched; messages never become current tasks.
 */
const reviewedProfiles: Readonly<Record<string, string>> = {
  // Pre-identity sides; no commit ledger; nullable extra_checks_json; priority precedes requires_integration; routing_paused inline; both lazy tables.
  '2a11676b69557dcc9fbe5a89e0f900acca9cf1c178b3d2727c1ef4039d02b26b': 'pre-ledger-inline-resume-lazy',
  // Same pre-ledger integration and identity; requires_integration precedes priority; routing_paused appended; both lazy tables and the exact nine V3 tables/four indexes preserved, never imported.
  '86ffb915837fd4c4eef60ad0ffce3a1c3ac82232390ebfee387da9c935395af8': 'pre-ledger-v3',
  // Original sides/tasks/events, three indexes, four Handoff append-only guards; no priority/integration columns. Initializer adds current columns and supporting tables.
  '500cfbcbefa5a7ade6823c627a7c57148e3404c3667ac111483aab36dd814879': 'three-table',
  // Pre-ledger with priority first and appended routing_paused; branch retirements only, no desktop receipts.
  '62aa3e3d77b92784a67c34e47b1d0596e1ee21ae4592ace28efef925f8716de1': 'pre-ledger-retirements',
  // Same as pre-ledger-retirements without either lazy table.
  'bc292afea21bd3835d91319988398fbf340e4e1acccd8789957bc3cf6987d427': 'pre-ledger',
  // Same as pre-ledger but requires_integration precedes priority.
  '0e52cc040879b7b2be26f006b24fd21b7daf0224800b19777773092552dd8eb4': 'pre-ledger-integration-first',
};

export function reviewedLegacyHandoffProfile(objects: readonly {
  type: string; name: string; table: string; checksum: string;
}[]): string | undefined {
  // Explicit property order avoids depending on a caller's object construction.
  const canonical = objects.map(({ type, name, table, checksum }) => ({ type, name, table, checksum }));
  return reviewedProfiles[createHash('sha256').update(JSON.stringify(canonical)).digest('hex')];
}
