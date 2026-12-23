import { randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";

// Experimental component: NOT wired to provider calls or a durable production store.
// Amounts are integer micro-dollars. A reservation alone is not permission to send.
const MAX_MICROS = 1_000_000_000_000;
type Status = "reserved" | "dispatching" | "settled" | "released";
export type BudgetReservation = {
  id: string; owner_id: string; period: string; request_key: string;
  upper_micros: number; settled_micros: number | null; status: Status;
};

export function migrateBudgetLedger(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS budget_accounts (
      owner_id TEXT NOT NULL, period TEXT NOT NULL,
      limit_micros INTEGER NOT NULL CHECK(limit_micros>=0),
      frozen INTEGER NOT NULL DEFAULT 0 CHECK(frozen IN (0,1)),
      PRIMARY KEY(owner_id,period)
    );
    CREATE TABLE IF NOT EXISTS budget_reservations (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, period TEXT NOT NULL, request_key TEXT NOT NULL,
      upper_micros INTEGER NOT NULL CHECK(upper_micros>0), settled_micros INTEGER,
      status TEXT NOT NULL CHECK(status IN ('reserved','dispatching','settled','released')),
      UNIQUE(owner_id,request_key),
      FOREIGN KEY(owner_id,period) REFERENCES budget_accounts(owner_id,period),
      CHECK((status='settled' AND settled_micros IS NOT NULL AND settled_micros>=0 AND settled_micros<=upper_micros)
        OR (status IN ('reserved','dispatching','released') AND settled_micros IS NULL))
    );
    CREATE INDEX IF NOT EXISTS idx_budget_owner_period ON budget_reservations(owner_id,period,status);
  `);
}

function identity(owner: string, period: string): void {
  if (!owner.trim() || owner.length > 200 || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new Error("Invalid budget identity or period");
}
function amount(value: number, allowZero: boolean): void {
  if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1) || value > MAX_MICROS) throw new Error("Invalid micro-dollar amount");
}
function allocated(db: Database, owner: string, period: string): number {
  const row = db.prepare(`SELECT COALESCE(SUM(CASE WHEN status IN ('reserved','dispatching') THEN upper_micros
    WHEN status='settled' THEN settled_micros ELSE 0 END),0) AS amount
    FROM budget_reservations WHERE owner_id=? AND period=?`).get(owner, period) as { amount: number };
  if (!Number.isSafeInteger(row.amount) || row.amount < 0) throw new Error("Invalid ledger balance");
  return row.amount;
}

export function setBudgetLimit(db: Database, owner: string, period: string, limitMicros: number): void {
  identity(owner, period); amount(limitMicros, true);
  db.transaction(() => {
    if (allocated(db, owner, period) > limitMicros) throw new Error("Limit below allocated amount");
    db.prepare(`INSERT INTO budget_accounts(owner_id,period,limit_micros) VALUES(?,?,?)
      ON CONFLICT(owner_id,period) DO UPDATE SET limit_micros=excluded.limit_micros`).run(owner, period, limitMicros);
  }).immediate();
}

export function reserveBudget(db: Database, owner: string, period: string, key: string, upperMicros: number): BudgetReservation {
  identity(owner, period); amount(upperMicros, false);
  if (!key.trim() || key.length > 200) throw new Error("Invalid reservation key");
  return db.transaction(() => {
    const prior = db.prepare("SELECT * FROM budget_reservations WHERE owner_id=? AND request_key=?").get(owner, key) as BudgetReservation | undefined;
    if (prior) {
      if (prior.period !== period || prior.upper_micros !== upperMicros) throw new Error("Reservation key conflict");
      return prior;
    }
    const account = db.prepare("SELECT limit_micros,frozen FROM budget_accounts WHERE owner_id=? AND period=?").get(owner, period) as { limit_micros: number; frozen: number } | undefined;
    if (!account) throw new Error("Budget limit not configured");
    if (account.frozen !== 0) throw new Error("Budget account frozen");
    if (upperMicros > account.limit_micros - allocated(db, owner, period)) throw new Error("Budget limit exceeded");
    const id = randomUUID();
    db.prepare(`INSERT INTO budget_reservations(id,owner_id,period,request_key,upper_micros,status)
      VALUES(?,?,?,?,?,'reserved')`).run(id, owner, period, key, upperMicros);
    return { id, owner_id: owner, period, request_key: key, upper_micros: upperMicros, settled_micros: null, status: "reserved" as const };
  }).immediate();
}

/** Exactly one caller can claim a reservation for dispatch; crash leaves it unresolved. */
export function beginBudgetAttempt(db: Database, owner: string, id: string): boolean {
  return db.transaction(() => {
    return db.prepare(`UPDATE budget_reservations SET status='dispatching'
      WHERE owner_id=? AND id=? AND status='reserved' AND EXISTS (
        SELECT 1 FROM budget_accounts a WHERE a.owner_id=budget_reservations.owner_id
          AND a.period=budget_reservations.period AND a.frozen=0
      )`).run(owner, id).changes === 1;
  }).immediate();
}

/** Settle a known actual cost; an exceeded bound commits a freeze before throwing. */
export function settleBudget(db: Database, owner: string, id: string, actualMicros: number): void {
  amount(actualMicros, true);
  const outcome = db.transaction(() => {
    const row = db.prepare("SELECT * FROM budget_reservations WHERE owner_id=? AND id=?").get(owner, id) as BudgetReservation | undefined;
    if (!row) throw new Error("Reservation not found");
    if (row.status === "settled" && row.settled_micros === actualMicros) return "ok";
    if (row.status !== "dispatching") throw new Error("Cannot settle reservation");
    if (actualMicros > row.upper_micros) {
      db.prepare("UPDATE budget_accounts SET frozen=1 WHERE owner_id=? AND period=?").run(owner, row.period);
      return "over-bound";
    }
    db.prepare("UPDATE budget_reservations SET status='settled',settled_micros=? WHERE owner_id=? AND id=?").run(actualMicros, owner, id);
    return "ok";
  }).immediate();
  if (outcome === "over-bound") throw new Error("Actual cost exceeded reservation; budget frozen");
}

/** Only a reservation never claimed for dispatch can be released here. */
export function releaseUndispatchedBudget(db: Database, owner: string, id: string): void {
  db.transaction(() => {
    const row = db.prepare("SELECT status FROM budget_reservations WHERE owner_id=? AND id=?").get(owner, id) as { status: Status } | undefined;
    if (!row) throw new Error("Reservation not found");
    if (row.status === "released") return;
    if (row.status !== "reserved") throw new Error("Cannot release reservation");
    db.prepare("UPDATE budget_reservations SET status='released' WHERE owner_id=? AND id=?").run(owner, id);
  }).immediate();
}
