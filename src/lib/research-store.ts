// Research job store — dual-mode: in-memory (active jobs) + persistent DB.
//
// Active jobs (queued/planning/.../synthesizing) live in the in-memory Map
// because they have runtime state (logs, thoughts, reportStream) that's only
// useful during execution and would be too heavy to write to the DB on every
// token.
//
// When a job reaches a milestone (status change, report complete), we persist
// its essential fields to the `research_jobs` table (SQLite or Postgres). This
// means:
//   - Server restart → completed/failed jobs survive (GET /api/research/status/[id] still works)
//   - In-memory Map is still the source of truth for active jobs
//
// The DB stores: id, owner, query, config, cancellation, status, results and timestamps.
// Runtime fields (logs, thoughts, reportStream, etc.) are NOT persisted — they're
import * as Sentry from "@sentry/nextjs";

// only relevant during execution.

import { randomUUID } from "crypto";
import type { ResearchJob, ResearchConfig, ResearchStatus } from "./types";
import { getDb as getSqliteDb } from "./db";
import { logger } from "./logger";

// In-memory job cap. Defaults to 100 (configurable via MAX_JOBS env var).
//
// When BullMQ + Redis is configured (REDIS_URL), jobs that exceed this limit
// are NOT rejected — they remain queued in Redis and only the in-memory Map
// (which holds runtime state: logs, thoughts, reportStream) is pruned. The
// pruned job's essential fields survive in the SQLite `research_jobs` table
// (see persistJob) so it can still be polled via /api/research/status/[id].
//
// Without Redis, this limit also does not reject — it evicts the oldest
// inactive job from memory (same SQLite fallback applies).
const MAX_JOBS = parseInt(process.env.MAX_JOBS || "100", 10);
const JOB_TTL_MS = 1000 * 60 * 60;

const ACTIVE_STATUSES: ReadonlySet<ResearchStatus> = new Set([
  "queued",
  "planning",
  "decomposing",
  "searching",
  "reading",
  "extracting",
  "analyzing_gaps",
  "synthesizing",
]);

type JobMap = Map<string, ResearchJob>;

function getStore(): JobMap {
  const g = globalThis as typeof globalThis & {
    __deepResearchJobs?: JobMap;
  };
  if (!g.__deepResearchJobs) {
    g.__deepResearchJobs = new Map<string, ResearchJob>();
  }
  return g.__deepResearchJobs;
}

// ---------- DB persistence ----------
// We use the SQLite client (always available). Postgres path is handled
// by db.ts if DATABASE_URL is postgresql://. For the research store, we
// only use SQLite because it's always available and the data volume is small.

let dbAvailable: boolean | null = null;

function getDb() {
  if (dbAvailable === false) return null;
  try {
    const db = getSqliteDb();
    if (dbAvailable === null) dbAvailable = true;
    return db;
  } catch {
    dbAvailable = false;
    return null;
  }
}

/**
 * Persist a job's essential fields to the `research_jobs` table.
 * Fire-and-forget: failures are logged but don't break the research flow.
 * Called by setStatus() in research-engine.ts on every status change.
 */
export function persistJob(job: ResearchJob): void {
  if (dbAvailable === false) return;
  const db = getDb();
  if (!db) return;

  try {
    db.prepare(
      `INSERT INTO research_jobs
        (id, user_id, query, plan, report, sources, stats, verification_report, config, cancelled, error, status, created_at, updated_at)
       VALUES (@id, @userId, @query, @plan, @report, @sources, @stats, @verificationReport, @config, @cancelled, @error, @status, @createdAt, @updatedAt)
       ON CONFLICT(id) DO UPDATE SET
        user_id=excluded.user_id, query=excluded.query, plan=excluded.plan, report=excluded.report,
        sources=excluded.sources, stats=excluded.stats, verification_report=excluded.verification_report,
        config=excluded.config, cancelled=excluded.cancelled, error=excluded.error,
        status=excluded.status, updated_at=excluded.updated_at`
    ).run({
      id: job.id,
      userId: job.userId,
      query: job.query,
      plan: job.plan ? JSON.stringify(job.plan) : null,
      report: job.report || null,
      sources: job.sources.length > 0 ? JSON.stringify(job.sources.slice(0, 50)) : null,
      stats: JSON.stringify(job.stats),
      verificationReport: null,
      config: JSON.stringify(job.config),
      cancelled: job.cancelled ? 1 : 0,
      error: job.error,
      status: job.status,
      createdAt: new Date(job.createdAt).toISOString(),
      updatedAt: new Date(job.updatedAt).toISOString(),
    });
  } catch (err) {
    // Non-critical: persistJob failed (DB locked, schema mismatch, disk
    // full). Don't break the research — the in-memory Map still has the
    // full runtime state, and the job will be re-persisted on the next
    // milestone. Logged so a persistent failure is visible in Sentry/logs.
    Sentry.captureException(err);
    logger.warn(
      { module: "research-store", err: err instanceof Error ? err.message : String(err) },
      "persistJob: DB write failed — job continues in-memory only"
    );
  }
}

/**
 * Reconstruct a ResearchJob from a DB row.
 * Runtime fields (logs, thoughts, etc.) are empty — they were not persisted.
 */
function recordToJob(row: Record<string, unknown>): ResearchJob {
  const now = Date.now();
  let plan: ResearchJob["plan"] = null;
  try {
    if (row.plan) plan = JSON.parse(String(row.plan));
  } catch (err) {
    // Non-critical: plan JSON was corrupted in the DB. Treat as no plan —
    // the engine will regenerate one on the next run.
    Sentry.captureException(err);
    logger.warn(
      { module: "research-store", err: err instanceof Error ? err.message : String(err) },
      "recordToJob: plan JSON parse failed — using null"
    );
  }

  let sources: ResearchJob["sources"] = [];
  try {
    if (row.sources) sources = JSON.parse(String(row.sources));
  } catch (err) {
    // Non-critical: sources JSON was corrupted. Empty sources is safe —
    // the report still renders, just without citation hover-cards.
    Sentry.captureException(err);
    logger.warn(
      { module: "research-store", err: err instanceof Error ? err.message : String(err) },
      "recordToJob: sources JSON parse failed — using []"
    );
  }

  let stats: ResearchJob["stats"] = {
    totalPagesFound: 0,
    totalPagesRead: 0,
    totalPagesSucceeded: 0,
    totalTokensUsed: 0,
    elapsedMs: 0,
    subQueriesCompleted: 0,
    roundsCompleted: 0,
    llmCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCost: 0,
  };
  try {
    if (row.stats) stats = { ...stats, ...JSON.parse(String(row.stats)) };
  } catch (err) {
    // Non-critical: stats JSON was corrupted. Use the zero-defaults object
    // — the dashboard shows 0s rather than crashing on a single bad row.
    Sentry.captureException(err);
    logger.warn(
      { module: "research-store", err: err instanceof Error ? err.message : String(err) },
      "recordToJob: stats JSON parse failed — using zero defaults"
    );
  }

  const createdAt = row.created_at ? new Date(String(row.created_at)).getTime() : now;
  const updatedAt = row.updated_at ? new Date(String(row.updated_at)).getTime() : now;
  const status = String(row.status || "completed") as ResearchStatus;

  let config: ResearchConfig = { query: String(row.query || ""), depth: "standard", numSubQueries: 5, maxLinksPerQuery: 5, pageReadConcurrency: 3, reportMaxTokens: 4000, retriever: "duckduckgo", llmProvider: "nvidia", enableMultiRound: true, numGapQueries: 3 } as ResearchConfig;
  try {
    if (row.config) config = { ...config, ...JSON.parse(String(row.config)), query: String(row.query || "") };
  } catch {
    logger.warn({ module: "research-store", jobId: String(row.id) }, "recordToJob: config JSON invalid; using defaults");
  }

  return {
    id: String(row.id),
    query: String(row.query || ""),
    status,
    createdAt,
    updatedAt,
    finishedAt: (status === "completed" || status === "failed") ? updatedAt : undefined,
    // A-3: jobs persisted before the userId column was added are treated as
    // "default" — matches the legacy behavior and avoids serving cross-user
    // cached results.
    userId: row.user_id ? String(row.user_id) : "default",
    config,
    plan,
    gapAnalysis: null,
    round2FollowUps: [],
    subQueries: [],
    sources,
    report: row.report ? String(row.report) : null,
    logs: [],
    thoughts: [],
    followUpQuestions: [],
    clarifyingQuestions: [],
    error: row.error ? String(row.error) : null,
    stats,
    cancelled: Number(row.cancelled || 0) === 1,
    abortController: new AbortController(),
    reportStream: [],
    reportStreaming: false,
  };
}

export function createJob(
  query: string,
  config: ResearchConfig,
  clientIP?: string,
  userId?: string
): ResearchJob {
  const jobs = getStore();

  if (jobs.size >= MAX_JOBS) {
    const now = Date.now();
    for (const [id, job] of jobs) {
      if (now - job.updatedAt > JOB_TTL_MS && !ACTIVE_STATUSES.has(job.status)) {
        jobs.delete(id);
      }
    }
  }

  if (jobs.size >= MAX_JOBS) {
    let oldestId: string | null = null;
    let oldestTs = Infinity;
    for (const [id, job] of jobs) {
      if (ACTIVE_STATUSES.has(job.status)) continue;
      if (job.updatedAt < oldestTs) {
        oldestTs = job.updatedAt;
        oldestId = id;
      }
    }
    if (oldestId) jobs.delete(oldestId);
  }

  const id = randomUUID();
  const now = Date.now();
  const job: ResearchJob = {
    id,
    query,
    status: "queued",
    createdAt: now,
    updatedAt: now,
    // A-3: per-user cache key (defaults to "default" for legacy/basic-auth
    // deployments where getUserId returns "default").
    userId: userId || "default",
    config,
    plan: null,
    gapAnalysis: null,
    round2FollowUps: [],
    subQueries: [],
    sources: [],
    report: null,
    logs: [],
    thoughts: [],
    followUpQuestions: [],
    clarifyingQuestions: [],
    error: null,
    stats: {
      totalPagesFound: 0,
      totalPagesRead: 0,
      totalPagesSucceeded: 0,
      totalTokensUsed: 0,
      elapsedMs: 0,
      subQueriesCompleted: 0,
      roundsCompleted: 0,
      llmCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCost: 0,
    },
    clientIP,
    cancelled: false,
    abortController: new AbortController(),
    reportStream: [],
    reportStreaming: false,
  };
  jobs.set(id, job);

  // Persist to DB so the job survives server restarts.
  persistJob(job);

  return job;
}

/**
 * Get a job by ID.
 * 1. Check in-memory Map first (active jobs with full runtime state).
 * 2. If not found, check the DB (completed/failed jobs that survived a restart).
 */
export function getJob(id: string, ownerId?: string): ResearchJob | undefined {
  // Keep runtime-only fields in memory but refresh persisted fields so the API
  // process sees progress written by the separate BullMQ worker process.
  const memJob = getStore().get(id);
  if (memJob && ownerId && memJob.userId !== ownerId) return undefined;

  // 2. DB (slow path, essential fields only).
  if (dbAvailable === false) return undefined;
  const db = getDb();
  if (!db) return undefined;

  try {
    const row = db.prepare(
      ownerId ? "SELECT * FROM research_jobs WHERE id = ? AND user_id = ?" : "SELECT * FROM research_jobs WHERE id = ?"
    ).get(...(ownerId ? [id, ownerId] : [id])) as Record<string, unknown> | undefined;

    if (row) {
      const job = recordToJob(row);
      if (memJob) {
        memJob.status = job.status;
        memJob.updatedAt = job.updatedAt;
        memJob.plan = job.plan ?? memJob.plan;
        memJob.report = job.report ?? memJob.report;
        memJob.sources = job.sources.length ? job.sources : memJob.sources;
        memJob.stats = job.stats;
        memJob.cancelled = job.cancelled;
        memJob.error = job.error;
        if (job.finishedAt) memJob.finishedAt = job.finishedAt;
        if (job.cancelled && !memJob.abortController?.signal.aborted) {
          memJob.abortController?.abort(new Error(job.error || "Cancelled by user"));
        }
        return memJob;
      }
      // Cache in memory so subsequent calls are fast.
      getStore().set(id, job);
      return job;
    }
  } catch (err) {
    logger.warn(
      { module: "research-store", err: err instanceof Error ? err.message : String(err) },
      "getJob DB query failed"
    );
  }

  return memJob;
}

/** Refresh cross-process cancellation state from the shared SQLite database. */
export function refreshJobCancellation(job: ResearchJob): boolean {
  const db = getDb();
  if (!db) return job.cancelled;
  try {
    const row = db.prepare("SELECT cancelled, status, error FROM research_jobs WHERE id = ? AND user_id = ?")
      .get(job.id, job.userId) as { cancelled?: number; status?: string; error?: string | null } | undefined;
    if (row?.cancelled === 1 && !job.cancelled) {
      job.cancelled = true;
      job.error = row.error || "Cancelled by user";
      job.abortController?.abort(new Error(job.error));
    }
    return job.cancelled;
  } catch (err) {
    logger.warn({ module: "research-store", jobId: job.id, err: err instanceof Error ? err.message : String(err) }, "Cancellation refresh failed");
    return job.cancelled;
  }
}

/** Persist a cancellation request so a separate BullMQ worker can observe it. */
export function requestJobCancellation(job: ResearchJob, message = "Cancelled by user"): void {
  job.cancelled = true;
  job.error = message;
  job.abortController?.abort(new Error(message));
  const db = getDb();
  if (!db) return;
  db.prepare("UPDATE research_jobs SET cancelled = 1, error = ?, status = 'failed', updated_at = ? WHERE id = ? AND user_id = ?")
    .run(message, new Date().toISOString(), job.id, job.userId);
}

export function listJobs(): ResearchJob[] {
  // Merge in-memory jobs with DB jobs.
  const memJobs = Array.from(getStore().values());
  const memIds = new Set(memJobs.map((j) => j.id));

  const dbJobs: ResearchJob[] = [];
  if (dbAvailable !== false) {
    const db = getDb();
    if (db) {
      try {
        const rows = db.prepare(
          "SELECT * FROM research_jobs ORDER BY datetime(created_at) DESC LIMIT 100"
        ).all() as Record<string, unknown>[];
        for (const row of rows) {
          const id = String(row.id);
          if (!memIds.has(id)) {
            dbJobs.push(recordToJob(row));
          }
        }
      } catch (err) {
        logger.warn(
          { module: "research-store", err: err instanceof Error ? err.message : String(err) },
          "listJobs DB query failed"
        );
      }
    }
  }

  // Merge and sort by createdAt desc.
  return [...memJobs, ...dbJobs].sort((a, b) => b.createdAt - a.createdAt);
}

export function deleteJob(id: string): boolean {
  const deletedFromMem = getStore().delete(id);

  // Also delete from DB.
  if (dbAvailable !== false) {
    const db = getDb();
    if (db) {
      try {
        db.prepare("DELETE FROM research_jobs WHERE id = ?").run(id);
      } catch (err) {
        // Non-critical: DB delete failed (DB locked, table missing). The
        // in-memory copy was already removed, so the user sees the job as
        // gone. The orphaned DB row will be reaped by the next TTL sweep.
        Sentry.captureException(err);
        logger.warn(
          { module: "research-store", jobId: id, err: err instanceof Error ? err.message : String(err) },
          "deleteJob: DB delete failed — in-memory copy was removed"
        );
      }
    }
  }

  return deletedFromMem;
}

// Get all jobs that are currently active (not completed/failed).
// Used by /api/sessions to show in-progress research in the History drawer.
export function getActiveJobs(): ResearchJob[] {
  return Array.from(getStore().values())
    .filter((j) => ACTIVE_STATUSES.has(j.status))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

