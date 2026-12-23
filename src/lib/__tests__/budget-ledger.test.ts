import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { beginBudgetAttempt, migrateBudgetLedger, releaseUndispatchedBudget, reserveBudget, setBudgetLimit, settleBudget } from "../budget-ledger";

let db: Database.Database;
beforeEach(() => { db = new Database(":memory:"); migrateBudgetLedger(db); });
afterEach(() => db.close());

describe("isolated SQLite budget ledger", () => {
  it("requires an explicit limit and a positive integer estimate", () => {
    expect(() => reserveBudget(db, "alice", "2026-12", "call-1", 5)).toThrow("not configured");
    setBudgetLimit(db, "alice", "2026-12", 100);
    for (const invalid of [0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER]) {
      expect(() => reserveBudget(db, "alice", "2026-12", "call-1", invalid)).toThrow("Invalid");
    }
  });
  it("prevents overspending and makes unused settlement available", () => {
    setBudgetLimit(db, "alice", "2026-12", 100);
    const first = reserveBudget(db, "alice", "2026-12", "call-1", 80);
    expect(() => reserveBudget(db, "alice", "2026-12", "call-2", 21)).toThrow("exceeded");
    expect(() => setBudgetLimit(db, "alice", "2026-12", 79)).toThrow("below allocated");
    expect(beginBudgetAttempt(db, "alice", first.id)).toBe(true);
    settleBudget(db, "alice", first.id, 30);
    settleBudget(db, "alice", first.id, 30);
    expect(reserveBudget(db, "alice", "2026-12", "call-2", 70).status).toBe("reserved");
    expect(() => reserveBudget(db, "alice", "2026-12", "call-3", 1)).toThrow("exceeded");
  });
  it("isolates owners, detects key conflicts and never reopens completed attempts", () => {
    for (const owner of ["alice", "bob"]) setBudgetLimit(db, owner, "2026-12", 100);
    const first = reserveBudget(db, "alice", "2026-12", "same", 60);
    expect(reserveBudget(db, "alice", "2026-12", "same", 60).id).toBe(first.id);
    expect(() => reserveBudget(db, "alice", "2026-12", "same", 61)).toThrow("conflict");
    expect(beginBudgetAttempt(db, "bob", first.id)).toBe(false);
    expect(() => settleBudget(db, "bob", first.id, 1)).toThrow("not found");
    expect(reserveBudget(db, "bob", "2026-12", "same", 100).owner_id).toBe("bob");
    expect(beginBudgetAttempt(db, "alice", first.id)).toBe(true);
    settleBudget(db, "alice", first.id, 60);
    expect(reserveBudget(db, "alice", "2026-12", "same", 60).status).toBe("settled");
    expect(beginBudgetAttempt(db, "alice", first.id)).toBe(false);
    expect(() => releaseUndispatchedBudget(db, "alice", first.id)).toThrow("Cannot release");
  });
  it("allows one claim and keeps an uncertain dispatched attempt reserved", () => {
    setBudgetLimit(db, "alice", "2026-12", 100);
    const first = reserveBudget(db, "alice", "2026-12", "a", 100);
    expect(beginBudgetAttempt(db, "alice", first.id)).toBe(true);
    expect(beginBudgetAttempt(db, "alice", first.id)).toBe(false);
    expect(() => releaseUndispatchedBudget(db, "alice", first.id)).toThrow("Cannot release");
    expect(() => reserveBudget(db, "alice", "2026-12", "b", 1)).toThrow("exceeded");
  });
  it("freezes the account on an over-bound actual cost and releases only undispatched holds", () => {
    setBudgetLimit(db, "alice", "2026-12", 100);
    const hold = reserveBudget(db, "alice", "2026-12", "a", 100);
    beginBudgetAttempt(db, "alice", hold.id);
    expect(() => settleBudget(db, "alice", hold.id, 101)).toThrow("budget frozen");
    setBudgetLimit(db, "alice", "2026-12", 200);
    expect(() => reserveBudget(db, "alice", "2026-12", "b", 1)).toThrow("frozen");
    setBudgetLimit(db, "bob", "2026-12", 100);
    const unclaimed = reserveBudget(db, "bob", "2026-12", "a", 100);
    releaseUndispatchedBudget(db, "bob", unclaimed.id);
    releaseUndispatchedBudget(db, "bob", unclaimed.id);
    expect(reserveBudget(db, "bob", "2026-12", "b", 100).status).toBe("reserved");
  });
  it("denies a competing connection while the write lock is held", () => {
    const dir = mkdtempSync(join(tmpdir(), "quaesitor-budget-"));
    const one = new Database(join(dir, "budget.db"));
    const two = new Database(join(dir, "budget.db"), { timeout: 0 });
    try {
      migrateBudgetLedger(one);
      setBudgetLimit(one, "alice", "2026-12", 100);
      one.exec("BEGIN IMMEDIATE");
      expect(() => reserveBudget(two, "alice", "2026-12", "b", 60)).toThrow(/locked|busy/i);
      one.exec("ROLLBACK");
      const reservation = reserveBudget(one, "alice", "2026-12", "a", 60);
      expect(() => reserveBudget(two, "alice", "2026-12", "b", 60)).toThrow("exceeded");
      expect(beginBudgetAttempt(one, "alice", reservation.id)).toBe(true);
      expect(beginBudgetAttempt(two, "alice", reservation.id)).toBe(false);
    } finally { one.close(); two.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
