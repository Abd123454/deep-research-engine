-- Physical names follow Prisma initial migration (quoted camelCase base columns).
ALTER TABLE long_term_memories
  ADD COLUMN IF NOT EXISTS source_kind TEXT NOT NULL DEFAULT 'legacy',
  ADD COLUMN IF NOT EXISTS source_ref TEXT,
  ADD COLUMN IF NOT EXISTS observed_at TEXT,
  ADD COLUMN IF NOT EXISTS valid_until TEXT,
  ADD COLUMN IF NOT EXISTS retain_until TEXT,
  ADD COLUMN IF NOT EXISTS sensitivity TEXT NOT NULL DEFAULT 'private',
  ADD COLUMN IF NOT EXISTS memory_status TEXT NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS claim_key TEXT,
  ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS updated_at TEXT;
UPDATE long_term_memories
SET retain_until = to_char((now() AT TIME ZONE 'UTC') + interval '30 days','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    observed_at = to_char("createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
WHERE source_kind = 'legacy' AND retain_until IS NULL;
CREATE INDEX IF NOT EXISTS memory_lifecycle_owner ON long_term_memories("userId", memory_status, claim_key);
CREATE INDEX IF NOT EXISTS memory_lifecycle_retention ON long_term_memories(retain_until);
CREATE TABLE IF NOT EXISTS memory_suppressions (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  PRIMARY KEY(user_id, fingerprint)
);
CREATE TABLE IF NOT EXISTS memory_edges (
  id TEXT PRIMARY KEY, source_memory_id TEXT NOT NULL, target_memory_id TEXT NOT NULL,
  relation_type TEXT NOT NULL, weight DOUBLE PRECISION NOT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS memory_write_barriers (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, blocked_before TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS memory_provenance (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  memory_id TEXT NOT NULL REFERENCES long_term_memories(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL, source_kind TEXT NOT NULL, source_ref TEXT, observed_at TEXT,
  PRIMARY KEY(user_id,memory_id,revision)
);
INSERT INTO memory_provenance(user_id,memory_id,revision,source_kind,source_ref,observed_at)
SELECT "userId",id,revision,source_kind,source_ref,observed_at FROM long_term_memories
WHERE source_kind='legacy' ON CONFLICT DO NOTHING;
