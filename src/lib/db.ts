// Database client — dual-mode: Postgres (production) or SQLite (development).
//
// If DATABASE_URL starts with "postgresql://", uses Prisma + Postgres.
// Otherwise, falls back to better-sqlite3 (SQLite) for development.
// If SQLite also fails (read-only FS), falls back to in-memory.
//
// This dual-mode approach allows:
//   - Production: full 5-layer memory system with Postgres + pgvector
//   - Development: SQLite fallback (no Postgres needed to run locally)
//   - Sandbox/CI: in-memory fallback (no filesystem writes needed)
import * as Sentry from "@sentry/nextjs";


import type { Database as SqliteDatabase } from "better-sqlite3";
import { PrismaPg } from "@prisma/adapter-pg";
import path from "path";
import fs from "fs";
import type { PrismaClient } from "../generated/prisma/client";
import { logger } from "./logger";
import { migrateMemorySqlite } from "./memory-schema";

// ---------- Type exports ----------
// The Prisma client is only imported when Postgres is available.
// We export a union type so callers can use either backend.

export type DbType = "postgres" | "sqlite" | "memory";

export let activeDbType: DbType = "memory";

// ---------- Postgres (Prisma) ----------
let prismaClient: PrismaClient | null = null;

async function getPrisma(): Promise<PrismaClient | null> {
  if (prismaClient) return prismaClient;
  const { PrismaClient } = await import("../generated/prisma/client");
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString?.startsWith("postgresql://")) return null;
  const adapter = new PrismaPg({ connectionString });
  prismaClient = new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
  });
  return prismaClient;
}

// ---------- SQLite (better-sqlite3) ----------
let sqliteInstance: SqliteDatabase | null = null;

function getSqlitePath(): string {
  let dbPath: string;
  const url = process.env.DATABASE_URL;
  if (url && url.startsWith("file:")) {
    const p = url.slice(5);
    dbPath = path.isAbsolute(p) ? p : path.join(/*turbopackIgnore: true*/ process.cwd(), p);
  } else {
    dbPath = path.join(process.cwd(), "data", "research.db");
  }
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (err) {
      // Non-critical: directory creation failed (read-only FS, permission
      // denied). The subsequent sqlite3 open will surface a clearer error
      // — better to let it throw with the actual DB path than to mask it.
      Sentry.captureException(err);
      logger.warn(
        { module: "db", dir, err: err instanceof Error ? err.message : String(err) },
        "getDbPath: mkdir failed — sqlite open will surface the real error"
      );
    }
  }
  return dbPath;
}

function initSqliteSchema(db: SqliteDatabase): void {
  db.pragma("busy_timeout = 5000");
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT,
      content TEXT,
      metadata TEXT,
      status TEXT NOT NULL DEFAULT 'completed',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_type ON sessions(type);
    CREATE INDEX IF NOT EXISTS idx_sessions_created ON sessions(created_at DESC);

    -- 5-layer memory tables (SQLite versions — no pgvector, but text search works)
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT DEFAULT 'New Conversation',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_conversations_user ON conversations(user_id);

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tokens_used INTEGER DEFAULT 0,
      model_used TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id);

    CREATE TABLE IF NOT EXISTS long_term_memories (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      type TEXT NOT NULL,
      content TEXT NOT NULL,
      confidence REAL DEFAULT 0.5,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_accessed TEXT,
      access_count INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_memories_user ON long_term_memories(user_id);

    CREATE TABLE IF NOT EXISTS research_jobs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      query TEXT NOT NULL,
      plan TEXT,
      report TEXT,
      sources TEXT,
      stats TEXT,
      verification_report TEXT,
      config TEXT,
      cancelled INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      status TEXT DEFAULT 'queued',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_research_user ON research_jobs(user_id);
    CREATE INDEX IF NOT EXISTS idx_research_status ON research_jobs(status);

    CREATE TABLE IF NOT EXISTS autonomy_settings (
      user_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      max_runs_per_day INTEGER NOT NULL DEFAULT 3,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS autonomy_goals (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      instruction TEXT NOT NULL,
      interval_minutes INTEGER NOT NULL DEFAULT 1440,
      status TEXT NOT NULL DEFAULT 'active',
      next_run_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_autonomy_goals_due ON autonomy_goals(status, next_run_at);
    CREATE INDEX IF NOT EXISTS idx_autonomy_goals_user ON autonomy_goals(user_id);
    CREATE TABLE IF NOT EXISTS autonomy_runs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      goal_id TEXT NOT NULL,
      research_job_id TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      error TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_autonomy_runs_user_time ON autonomy_runs(user_id, started_at DESC);

    -- Local, opt-in calendar source for the first proactive reminder path.
    -- It is not an OAuth connector and never sends a message to an external provider.
    CREATE TABLE IF NOT EXISTS autonomy_event_sources (
      user_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY(user_id, source_id)
    );
    CREATE TABLE IF NOT EXISTS calendar_event_inbox (
      user_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      event_version INTEGER NOT NULL,
      title TEXT NOT NULL,
      starts_at TEXT NOT NULL,
      event_status TEXT NOT NULL CHECK(event_status IN ('confirmed','cancelled')),
      observed_at TEXT NOT NULL,
      processed_version INTEGER NOT NULL DEFAULT 0,
      decision_reason TEXT,
      PRIMARY KEY(user_id, source_id, event_id)
    );
    CREATE INDEX IF NOT EXISTS idx_calendar_inbox_pending ON calendar_event_inbox(user_id, processed_version, event_version);
    CREATE TABLE IF NOT EXISTS internal_reminders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      event_version INTEGER NOT NULL,
      title TEXT NOT NULL,
      starts_at TEXT NOT NULL,
      remind_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('scheduled','cancelled','expired')),
      decision_reason TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(user_id, source_id, event_id)
    );

    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size INTEGER NOT NULL,
      text TEXT NOT NULL,
      text_length INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_documents_user ON documents(user_id);

    CREATE TABLE IF NOT EXISTS user_preferences (
      user_id TEXT PRIMARY KEY,
      preferred_language TEXT DEFAULT 'auto',
      preferred_depth TEXT DEFAULT 'standard',
      preferred_format TEXT DEFAULT 'markdown',
      preferred_provider TEXT DEFAULT 'auto',
      timezone TEXT
    );

    -- Auxiliary tables (previously lazily created in route handlers —
    -- moved here to fix schema drift so all tables exist on first startup).
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE,
      name TEXT,
      password_hash TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_projects_user ON projects(user_id);

    CREATE TABLE IF NOT EXISTS connectors (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      type TEXT NOT NULL,
      credentials TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_connectors_project ON connectors(project_id);

    CREATE TABLE IF NOT EXISTS subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      stripe_customer_id TEXT UNIQUE,
      stripe_subscription_id TEXT UNIQUE,
      stripe_price_id TEXT,
      plan TEXT NOT NULL DEFAULT 'free',
      status TEXT NOT NULL DEFAULT 'active',
      current_period_end TEXT,
      cancel_at_period_end INTEGER DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_subscriptions_user ON subscriptions(user_id);
    CREATE INDEX IF NOT EXISTS idx_subscriptions_customer ON subscriptions(stripe_customer_id);

    CREATE TABLE IF NOT EXISTS usage_records (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      type TEXT NOT NULL,
      count INTEGER DEFAULT 1,
      tokens_used INTEGER DEFAULT 0,
      period TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, type, period)
    );
    CREATE INDEX IF NOT EXISTS idx_usage_user_period ON usage_records(user_id, period);

    -- Developer platform API keys (P1 feature). The raw key is NEVER
    -- stored — only its SHA-256 hash. The raw key is returned to the
    -- caller exactly ONCE at creation time and is unrecoverable after.
    -- key_prefix stores the first 12 chars (qaesitor_.... style)
    -- so the listing UI can identify which key is which without
    -- exposing the secret.
    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      key_hash TEXT UNIQUE NOT NULL,
      key_prefix TEXT NOT NULL,
      name TEXT NOT NULL,
      last_used_at DATETIME,
      created_at DATETIME NOT NULL DEFAULT (datetime('now')),
      expires_at DATETIME
    );
    CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id);
    CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);
  `);

  // Keep this additive so existing research databases can be opened in place.
  // App and worker may initialize simultaneously on a cold deployment.
  // Serialize the additive migration and re-read schema after acquiring the
  // write lock so both processes can safely open the same shared file.
  db.transaction(() => {
    const researchColumns = new Set(
      (db.pragma("table_info(research_jobs)") as Array<{ name: string }>).map((column) => column.name)
    );
    if (!researchColumns.has("config")) db.exec("ALTER TABLE research_jobs ADD COLUMN config TEXT");
    if (!researchColumns.has("cancelled")) db.exec("ALTER TABLE research_jobs ADD COLUMN cancelled INTEGER NOT NULL DEFAULT 0");
    if (!researchColumns.has("error")) db.exec("ALTER TABLE research_jobs ADD COLUMN error TEXT");
  }).immediate();
  migrateMemorySqlite(db);
}

// Dynamic import for better-sqlite3 (native addon — can't be bundled).
const loadBetterSqlite3 = (): typeof import("better-sqlite3") => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("better-sqlite3");
};

function getSqlite(): SqliteDatabase {
  if (sqliteInstance) return sqliteInstance;
  try {
    const Database = loadBetterSqlite3();
    const dbPath = getSqlitePath();
    sqliteInstance = new Database(dbPath) as SqliteDatabase;
    initSqliteSchema(sqliteInstance);
    activeDbType = "sqlite";
  } catch (err) {
    logger.warn(
      { module: "db", err: err instanceof Error ? err.message : String(err) },
      "SQLite failed, falling back to in-memory"
    );
    const Database = loadBetterSqlite3();
    sqliteInstance = new Database(":memory:") as SqliteDatabase;
    initSqliteSchema(sqliteInstance);
    activeDbType = "memory";
  }
  return sqliteInstance;
}

// ---------- Public API ----------

// For backward compatibility — existing code uses getDb() for SQLite sessions.
export function getDb(): SqliteDatabase {
  return getSqlite();
}

// For Postgres access — returns PrismaClient or null if not available.
export async function getPrismaDb(): Promise<PrismaClient | null> {
  const url = process.env.DATABASE_URL || "";
  if (!url.startsWith("postgresql://")) return null;
  try {
    const prisma = await getPrisma();
    if (!prisma) return null;
    activeDbType = "postgres";
    return prisma;
  } catch (err) {
    logger.warn(
      { module: "db", err: err instanceof Error ? err.message : String(err) },
      "Postgres failed, falling back to SQLite"
    );
    return null;
  }
}

// Check if Postgres is configured.
export function isPostgresAvailable(): boolean {
  return (process.env.DATABASE_URL || "").startsWith("postgresql://");
}

