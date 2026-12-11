// Synthetic legacy memory schema fixture for migration tests (v0-five, v2-six, v2-ten).
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const baseSql = readFileSync(new URL("./legacy-memory-v0.sql", import.meta.url), "utf8");
const tombSql = `CREATE TABLE side_memory_source_tombstones (
  id INTEGER PRIMARY KEY,side_id TEXT NOT NULL,fingerprint TEXT NOT NULL,
  source_ref_json TEXT NOT NULL CHECK(json_valid(source_ref_json)),forgotten_at TEXT NOT NULL,UNIQUE(side_id,fingerprint));`;
const pipelineSql = `
CREATE TABLE side_memory_revisions(side_id TEXT PRIMARY KEY,revision INTEGER NOT NULL DEFAULT 0);
CREATE TABLE side_memory_evidence(side_id TEXT NOT NULL,source_key TEXT NOT NULL,payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),job_id TEXT REFERENCES compression_jobs(id),created_at INTEGER NOT NULL,PRIMARY KEY(side_id,source_key));
CREATE TABLE side_memory_collection(side_id TEXT NOT NULL,source_key TEXT NOT NULL,offset_value INTEGER NOT NULL DEFAULT 0,identity TEXT NOT NULL DEFAULT '',gap TEXT,updated_at TEXT NOT NULL,PRIMARY KEY(side_id,source_key));
CREATE TABLE memory_job_payloads(job_id TEXT PRIMARY KEY REFERENCES compression_jobs(id),payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),snapshot_revision INTEGER NOT NULL DEFAULT 0,next_attempt_at INTEGER NOT NULL DEFAULT 0);`;

export function legacyFixture(shape = "v0-five") {
  const db = new DatabaseSync(":memory:");
  db.exec(baseSql);
  if (shape !== "v0-five") db.exec(tombSql + "PRAGMA user_version=2;");
  if (shape === "v2-ten") db.exec(pipelineSql);
  return db;
}
