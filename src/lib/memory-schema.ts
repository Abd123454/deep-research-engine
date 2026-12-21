// SQLite additive migration; kept separate for native database regression tests.
import type { Database } from "better-sqlite3";

export function migrateMemorySqlite(db: Database) {
  db.transaction(() => {
    const columns = new Set((db.pragma("table_info(long_term_memories)") as { name: string }[]).map(c => c.name));
    const additions: Record<string, string> = {
      source_kind: "TEXT NOT NULL DEFAULT 'legacy'",
      source_ref: "TEXT",
      observed_at: "TEXT",
      valid_until: "TEXT",
      retain_until: "TEXT",
      sensitivity: "TEXT NOT NULL DEFAULT 'private'",
      memory_status: "TEXT NOT NULL DEFAULT 'pending'",
      claim_key: "TEXT",
      revision: "INTEGER NOT NULL DEFAULT 1",
      updated_at: "TEXT",
    };
    for (const [name, definition] of Object.entries(additions)) {
      if (!columns.has(name)) db.exec(`ALTER TABLE long_term_memories ADD COLUMN ${name} ${definition}`);
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS memory_lifecycle_owner ON long_term_memories(user_id, memory_status, claim_key);
      CREATE INDEX IF NOT EXISTS memory_lifecycle_retention ON long_term_memories(retain_until);
      CREATE TABLE IF NOT EXISTS memory_suppressions (
        user_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
        PRIMARY KEY(user_id, fingerprint)
      );
      CREATE TABLE IF NOT EXISTS memory_provenance (
        user_id TEXT NOT NULL, memory_id TEXT NOT NULL, revision INTEGER NOT NULL,
        source_kind TEXT NOT NULL, source_ref TEXT, observed_at TEXT,
        PRIMARY KEY(user_id,memory_id,revision)
      );
      CREATE TABLE IF NOT EXISTS memory_write_barriers (user_id TEXT PRIMARY KEY, blocked_before TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS memory_edges (
        id TEXT PRIMARY KEY, source_memory_id TEXT NOT NULL, target_memory_id TEXT NOT NULL,
        relation_type TEXT NOT NULL, weight REAL NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `);
    // Existing unverified memories are reviewable, never silently trusted.
    db.exec(`UPDATE long_term_memories SET
      retain_until = COALESCE(retain_until, strftime('%Y-%m-%dT%H:%M:%fZ','now','+30 days')),
      observed_at = COALESCE(observed_at, strftime('%Y-%m-%dT%H:%M:%fZ',created_at))
      WHERE source_kind = 'legacy' AND retain_until IS NULL`);
    db.exec(`INSERT INTO memory_provenance(user_id,memory_id,revision,source_kind,source_ref,observed_at)
      SELECT user_id,id,revision,source_kind,source_ref,observed_at FROM long_term_memories WHERE source_kind='legacy'
      ON CONFLICT DO NOTHING`);
  }).immediate();
}
