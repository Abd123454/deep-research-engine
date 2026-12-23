import { randomUUID } from "node:crypto";
import { getDb, getPrismaDb, isPostgresAvailable } from "./db";
import {
  available, conflicted, fingerprint, materialize, MemoryError, normalize, nowIso,
  requireOwner, tokens, validateInput, type MemoryInput, type MemoryRow, type SourceKind,
} from "./memory-lifecycle-core";

type Param = string | number | null;
type Operation = { sql: string; params: Param[]; read: boolean };
type Result = unknown;
type Work<T> = Generator<Operation, T, Result>;
const select = function* <T>(sql: string, ...params: Param[]): Work<T[]> {
  return (yield { sql, params, read: true }) as T[];
};
const execute = function* (sql: string, ...params: Param[]): Work<number> {
  return (yield { sql, params, read: false }) as number;
};
const cols = (pg: boolean) => ({
  owner: pg ? '"userId"' : "user_id",
  created: pg ? '"createdAt"' : "created_at",
  accessed: pg ? '"lastAccessed"' : "last_accessed",
  count: pg ? '"accessCount"' : "access_count",
});
const projection = (pg: boolean) => {
  const c = cols(pg);
  return `id,type,content,confidence,${c.created} AS "createdAt",${c.accessed} AS "lastAccessed",
    ${c.count} AS "accessCount",source_kind AS "sourceKind",source_ref AS "sourceRef",
    observed_at AS "observedAt",valid_until AS "validUntil",retain_until AS "retainUntil",
    sensitivity,memory_status AS "memoryStatus",claim_key AS "claimKey",revision,updated_at AS "updatedAt"`;
};
// All SQL fragments come from this module, never from a user. Bind every value.
// Generator keeps SQLite transactions entirely synchronous; PG uses the same
// logic under an owner-specific transaction lock, including conflict resolution.
async function transact<T>(owner: string, work: (pg: boolean) => Work<T>): Promise<T> {
  requireOwner(owner);
  if (isPostgresAvailable()) {
    const db = await getPrismaDb();
    if (!db) throw new MemoryError(503, "Memory database unavailable.");
    return db.$transaction(async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${owner}, 0))`;
      const iter = work(true);
      let step = iter.next();
      while (!step.done) {
        const op = step.value; let n = 0;
        const sql = op.sql.replace(/\?/g, () => "$" + ++n);
        const result = op.read ? await tx.$queryRawUnsafe(sql, ...op.params) : await tx.$executeRawUnsafe(sql, ...op.params);
        step = iter.next(result);
      }
      return step.value;
    });
  }
  const db = getDb();
  return db.transaction(() => {
    const iter = work(false); let step = iter.next();
    while (!step.done) {
      const op = step.value; const stmt = db.prepare(op.sql);
      step = iter.next(op.read ? stmt.all(...op.params) : stmt.run(...op.params).changes);
    }
    return step.value;
  }).immediate();
}

function* blockOlderWrites(owner: string, now: string): Work<void> {
  yield* execute("INSERT INTO memory_write_barriers(user_id,blocked_before) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET blocked_before=excluded.blocked_before", owner, now);
}
function* suppress(owner: string, row: MemoryRow): Work<void> {
  yield* execute("INSERT INTO memory_suppressions(user_id,fingerprint) VALUES (?,?) ON CONFLICT DO NOTHING", owner, fingerprint(owner, row.content));
}
function* remove(pg: boolean, owner: string, row: MemoryRow): Work<void> {
  yield* suppress(owner, row);
  yield* blockOlderWrites(owner, nowIso());
  yield* execute("DELETE FROM memory_edges WHERE source_memory_id=? OR target_memory_id=?", row.id, row.id);
  yield* execute("DELETE FROM memory_provenance WHERE user_id=? AND memory_id=?", owner, row.id);
  yield* execute(`DELETE FROM long_term_memories WHERE ${cols(pg).owner}=? AND id=?`, owner, row.id);
}
function* ownerRows(pg: boolean, owner: string, now: string): Work<MemoryRow[]> {
  const c = cols(pg);
  // Expired content is erased, not just excluded from ranking.
  const expired = yield* select<MemoryRow>(`SELECT ${projection(pg)} FROM long_term_memories WHERE ${c.owner}=? AND retain_until<=?`, owner, now);
  for (const row of expired) yield* remove(pg, owner, row);
  const rows = yield* select<MemoryRow>(`SELECT ${projection(pg)} FROM long_term_memories WHERE ${c.owner}=? ORDER BY ${c.created} DESC,id`, owner);
  return rows;
}
function utc(value: string | Date) {
  if (value instanceof Date) return value.toISOString();
  return new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? value.replace(" ", "T") + "Z" : value).toISOString();
}
function present(row: MemoryRow, now: string, conflicts: Set<string>) {
  return {
    ...row,
    createdAt: utc(row.createdAt),
    lastAccessed: row.lastAccessed ? utc(row.lastAccessed) : null,
    status: row.memoryStatus === "pending" ? "pending" : row.validUntil && row.validUntil <= now ? "expired" : row.claimKey && conflicts.has(row.claimKey) ? "conflict" : "active",
  };
}
export async function listPersonalMemories(owner: string, type?: string) {
  return transact(owner, function*(pg) {
    const now = nowIso(), rows = yield* ownerRows(pg, owner, now), conflicts = conflicted(rows, now);
    const history = yield* select<{ memoryId: string; revision: number; sourceKind: string; sourceRef: string | null; observedAt: string | null }>(
      'SELECT memory_id AS "memoryId",revision,source_kind AS "sourceKind",source_ref AS "sourceRef",observed_at AS "observedAt" FROM memory_provenance WHERE user_id=? ORDER BY revision', owner);
    const grouped = new Map<string, typeof history>();
    for (const event of history) { const items = grouped.get(event.memoryId) ?? []; items.push(event); grouped.set(event.memoryId, items); }
    return rows.filter(r => !type || r.type === type).map(r => ({ ...present(r, now, conflicts), provenance: grouped.get(r.id) ?? [] }));
  });
}
export async function writePersonalMemories(owner: string, inputs: MemoryInput[], kind: Exclude<SourceKind, "legacy" | "correction">, sourceRef: string = randomUUID(), observedAt = nowIso()) {
  if (!inputs.length) return { stored: 0, memories: [] };
  if (inputs.length > 20) throw new MemoryError(400, "Maximum 20 memories.");
  return transact(owner, function*(pg) {
    const now = nowIso(), rows = yield* ownerRows(pg, owner, now);
    if (kind === "inferred") {
      // Final consent check on the authoritative backend, at commit time.
      const consent = yield* select<{ granted: boolean | number }>(
        "SELECT granted FROM consent_ledger WHERE user_id=? AND key=?" + (pg ? " FOR SHARE" : ""), owner, "memoryExtraction");
      if (!consent.length || !(consent[0].granted === true || consent[0].granted === 1)) return { stored: 0, memories: [] };
    }
    const barrier = yield* select<{ blocked_before: string }>("SELECT blocked_before FROM memory_write_barriers WHERE user_id=?", owner);
    if (kind !== "manual" && barrier.length && observedAt <= barrier[0].blocked_before) return { stored: 0, memories: [] };
    const result: MemoryRow[] = []; let stored = 0;
    for (const raw of inputs) {
      const input = validateInput(raw, now);
      const row = materialize({...input, confidence: Number.isFinite(raw.confidence) ? raw.confidence : undefined}, kind, now, sourceRef);
      row.observedAt = observedAt;
      const hash = fingerprint(owner, row.content);
      const suppressed = yield* select<{ fingerprint: string }>("SELECT fingerprint FROM memory_suppressions WHERE user_id=? AND fingerprint=?", owner, hash);
      if (kind === "inferred" && suppressed.length) continue;
      const duplicate = rows.find(r =>
        r.type === row.type && r.claimKey === row.claimKey && normalize(r.content) === normalize(row.content) &&
        (available([r], now).length > 0 || (kind === "inferred" && r.memoryStatus === "pending" && !!r.retainUntil && r.retainUntil > now))
      );
      if (duplicate) {
        // Active duplicates are idempotent. Inferred pending duplicates are suppressed; explicit/manual writes can re-confirm the same text as a new active record after expiry.
        if (kind !== "inferred") result.push(duplicate);
        continue;
      }
      if (rows.length >= 5000) throw new MemoryError(409, "Memory quota reached.");
      const c = cols(pg);
      yield* execute(`INSERT INTO long_term_memories(id,${c.owner},type,content,confidence,source_kind,source_ref,observed_at,valid_until,retain_until,sensitivity,memory_status,claim_key,revision,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, row.id, owner, row.type, row.content, row.confidence, row.sourceKind, row.sourceRef, row.observedAt, row.validUntil, row.retainUntil, row.sensitivity, row.memoryStatus, row.claimKey, row.revision, row.updatedAt);
      yield* execute("INSERT INTO memory_provenance(user_id,memory_id,revision,source_kind,source_ref,observed_at) VALUES (?,?,?,?,?,?)", owner,row.id,row.revision,row.sourceKind,row.sourceRef,row.observedAt);
      rows.push(row); result.push(row); stored++;
    }
    const conflicts = conflicted(rows, now);
    return { stored, memories: result.map(r => present(r, now, conflicts)) };
  });
}
export async function correctPersonalMemory(owner: string, id: string, raw: Record<string, unknown>) {
  if (!Number.isInteger(raw.revision) || (raw.revision as number) < 1) throw new MemoryError(400, "Revision required.");
  if (raw.resolveConflict !== undefined && typeof raw.resolveConflict !== "boolean") throw new MemoryError(400, "Invalid conflict resolution.");
  return transact(owner, function*(pg) {
    const now = nowIso(), rows = yield* ownerRows(pg, owner, now);
    const old = rows.find(r => r.id === id);
    if (!old) throw new MemoryError(404, "Memory not found.");
    if (old.revision !== raw.revision) throw new MemoryError(409, "Memory changed; reload.");
    if (old.revision >= 1000) throw new MemoryError(409, "Revision limit reached; create a new memory.");
    const input = validateInput({
      type: old.type, content: old.content, claimKey: old.claimKey, sensitivity: old.sensitivity,
      validUntil: old.validUntil && old.validUntil > now ? old.validUntil : null,
      ...raw,
    }, now);
    // Correction is an explicit re-confirmation. Old text is never preserved as revision history.
    const next = materialize(input, "correction", now);
    if (raw.retentionDays === undefined && old.retainUntil) {
      next.retainUntil = old.retainUntil;
      if (next.validUntil && next.validUntil > next.retainUntil) next.validUntil = next.retainUntil;
    }
    if (normalize(old.content) !== normalize(next.content)) yield* suppress(owner, old);
    yield* blockOlderWrites(owner, now);
    yield* execute("DELETE FROM memory_edges WHERE source_memory_id=? OR target_memory_id=?", id, id);
    // pgvector might not be installed. Check the actual schema before clearing.
    if (pg) {
      const vector = yield* select("SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='long_term_memories' AND column_name='embedding'");
      if (vector.length) yield* execute(`UPDATE long_term_memories SET embedding=NULL WHERE id=? AND ${cols(pg).owner}=?`, id, owner);
    }
    yield* execute(`UPDATE long_term_memories SET type=?,content=?,confidence=1,source_kind='correction',source_ref=?,observed_at=?,valid_until=?,retain_until=?,sensitivity=?,memory_status='active',claim_key=?,revision=revision+1,updated_at=? WHERE id=? AND ${cols(pg).owner}=? AND revision=?`,
      next.type,next.content,next.sourceRef,next.observedAt,next.validUntil,next.retainUntil,next.sensitivity,next.claimKey,next.updatedAt,id,owner,old.revision);
    yield* execute("INSERT INTO memory_provenance(user_id,memory_id,revision,source_kind,source_ref,observed_at) VALUES (?,?,?,?,?,?)", owner,id,old.revision+1,next.sourceKind,next.sourceRef,next.observedAt);
    if (raw.resolveConflict === true) {
      if (!old.claimKey || next.claimKey !== old.claimKey) throw new MemoryError(400, "Resolve requires the existing claim key.");
      for (const other of rows) if (other.id !== id && other.claimKey === old.claimKey) yield* remove(pg, owner, other);
    }
    return { updated: true, revision: old.revision + 1 };
  });
}
export async function erasePersonalMemory(owner: string, id: string) {
  return transact(owner, function*(pg) {
    const rows = yield* ownerRows(pg, owner, nowIso());
    const old = rows.find(r => r.id === id);
    if (!old) return false;
    yield* remove(pg, owner, old);
    return true;
  });
}
export async function eraseAllPersonalMemories(owner: string) {
  return transact(owner, function*(pg) {
    const rows = yield* ownerRows(pg, owner, nowIso());
    yield* blockOlderWrites(owner, nowIso());
    for (const row of rows) yield* remove(pg, owner, row);
    return rows.length;
  });
}
export async function recallPersonalMemories(owner: string, query: string, limit: number) {
  const queryTokens = tokens(query);
  if (!queryTokens.length) return [];
  return transact(owner, function*(pg) {
    const now = nowIso(), rows = yield* ownerRows(pg, owner, now);
    const matches = available(rows, now).filter(r => r.sensitivity === "personal").map(r => {
      const words = normalize(r.content).split(/[^\p{L}\p{N}]+/u); // exact normalized token match; no LIKE wildcard
      const similarity = queryTokens.filter(t => words.includes(t)).length / queryTokens.length;
      return { ...r, similarity, score: similarity * r.confidence };
    }).filter(r => r.similarity > 0).sort((a, b) => b.score - a.score || (b.observedAt ?? "").localeCompare(a.observedAt ?? "") || a.id.localeCompare(b.id))
      .slice(0, Math.min(20, Math.max(1, limit)));
    const c = cols(pg);
    for (const r of matches) yield* execute(`UPDATE long_term_memories SET ${c.count} = COALESCE(${c.count},0)+1,${c.accessed}=${pg ? "?::timestamp" : "?"} WHERE ${c.owner}=? AND id=?`, now, owner, r.id);
    return matches.map(r => ({ ...r, createdAt: utc(r.createdAt), lastAccessed: now }));
  });
}
// Maintenance is independent of read traffic. Periodic calls are idempotent.
export async function sweepExpiredPersonalMemories() {
  const now = nowIso(); let owners: { owner: string }[];
  if (isPostgresAvailable()) {
    const db = await getPrismaDb();
    if (!db) throw new MemoryError(503, "Memory database unavailable.");
    owners = await db.$queryRaw`SELECT DISTINCT "userId" AS owner FROM long_term_memories WHERE retain_until<=${now} LIMIT 100`;
  } else {
    owners = getDb().prepare("SELECT DISTINCT user_id AS owner FROM long_term_memories WHERE retain_until<=? LIMIT 100").all(now) as { owner: string }[];
  }
  for (const { owner } of owners) await transact(owner, function*(pg) { yield* ownerRows(pg, owner, now); });
}
