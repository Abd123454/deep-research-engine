import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import Database from "better-sqlite3";
import { migrateMemorySqlite } from "../memory-schema";
import { writePersonalMemories, listPersonalMemories, correctPersonalMemory, erasePersonalMemory, eraseAllPersonalMemories, recallPersonalMemories, sweepExpiredPersonalMemories } from "../memory-lifecycle";

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database, pg: false }));
vi.mock("../db", () => ({ getDb: () => state.db, isPostgresAvailable: () => state.pg, getPrismaDb: async () => null }));
beforeEach(() => {
  state.pg = false;
  process.env.MEMORY_TOMBSTONE_SECRET = "test-fixture-not-production-key-123456";
  state.db = new Database(":memory:");
  state.db.exec(`CREATE TABLE long_term_memories(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,type TEXT NOT NULL,content TEXT NOT NULL,confidence REAL DEFAULT .5,created_at TEXT DEFAULT CURRENT_TIMESTAMP,last_accessed TEXT,access_count INTEGER DEFAULT 0);
    CREATE TABLE consent_ledger(user_id TEXT,key TEXT,granted INTEGER);
    INSERT INTO consent_ledger VALUES('alice','memoryExtraction',1);`);
  migrateMemorySqlite(state.db);
});
afterEach(() => { state.db.close(); delete process.env.MEMORY_TOMBSTONE_SECRET; });
const personal = (content: string, claimKey?: string) => ({ type: "fact" as const, content, claimKey, sensitivity: "personal" as const });
async function create(content: string, key?: string) {
  return (await writePersonalMemories("alice", [personal(content, key)], "manual")).memories[0];
}
describe("personal memory lifecycle on real SQLite", () => {
  it("migrates idempotently and quarantines legacy rows", async () => {
    state.db.exec("INSERT INTO long_term_memories(id,user_id,type,content) VALUES('legacy','alice','fact','Old city Amman')");
    migrateMemorySqlite(state.db); migrateMemorySqlite(state.db);
    expect((await listPersonalMemories("alice"))[0]).toMatchObject({ status: "pending", sourceKind: "legacy" });
    expect(await recallPersonalMemories("alice","Amman",5)).toEqual([]);
  });
  it("records source, observed time, confidence and policy; scopes every read", async () => {
    const row = await create("User studies software engineering");
    expect(row).toMatchObject({ sourceKind: "manual", revision: 1, confidence: 1, status: "active" });
    expect(row.sourceRef).toBeTruthy(); expect(row.retainUntil).toBeTruthy();
    expect(await listPersonalMemories("bob")).toEqual([]);
    expect(await erasePersonalMemory("bob", row.id)).toBe(false);
    await expect(correctPersonalMemory("bob", row.id, { revision: 1 })).rejects.toMatchObject({ status: 404 });
  });
  it("does not recall private, pending or expired data", async () => {
    await writePersonalMemories("alice", [{ type: "fact", content: "Private Amman detail" }], "manual");
    await writePersonalMemories("alice", [personal("Inferred Amman fact")], "inferred");
    const row = await create("Expired Amman fact");
    state.db.prepare("UPDATE long_term_memories SET valid_until=? WHERE id=?").run("2000-01-01T00:00:00.000Z", row.id);
    expect(await recallPersonalMemories("alice","Amman",5)).toEqual([]);
  });
  it("allows the same fact to be re-confirmed after its validity expires", async () => {
    const row = await create("Lives in Amman", "location.city");
    state.db.prepare("UPDATE long_term_memories SET valid_until=? WHERE id=?").run("2000-01-01T00:00:00.000Z", row.id);
    const validUntil = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const result = await writePersonalMemories("alice", [{ ...personal("Lives in Amman", "location.city"), validUntil, retentionDays: 90 }], "manual");
    expect(result.stored).toBe(1);
    expect(await recallPersonalMemories("alice", "Amman", 5)).toHaveLength(1);
    expect((await recallPersonalMemories("alice", "Amman", 5))[0].validUntil).toBe(validUntil);
  });
  it("blocks inconsistent claim keys until explicit resolution; no cross-owner deletion", async () => {
    const a = await create("Lives in Amman","location.city");
    await create("Lives in Hebron","location.city");
    await writePersonalMemories("bob", [personal("Lives in Irbid","location.city")], "manual");
    expect(await recallPersonalMemories("alice","Lives",5)).toEqual([]);
    expect((await listPersonalMemories("alice")).every(r => r.status === "conflict")).toBe(true);
    await correctPersonalMemory("alice", a.id, { revision: 1, resolveConflict: true });
    expect((await recallPersonalMemories("alice","Lives",5))[0].content).toBe("Lives in Amman");
    expect(await listPersonalMemories("bob")).toHaveLength(1);
  });
  it("rejects stale correction, clears old content and suppresses automatic resurrection", async () => {
    const row = await create("Old university name");
    await correctPersonalMemory("alice", row.id, { revision: 1, content: "New university name" });
    await expect(correctPersonalMemory("alice", row.id, { revision: 1 })).rejects.toMatchObject({ status: 409 });
    expect((await recallPersonalMemories("alice","New",5))[0].content).toBe("New university name");
    const history = (await listPersonalMemories("alice"))[0].provenance;
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({ revision: 1, sourceKind: "manual" });
    expect(history[1]).toMatchObject({ revision: 2, sourceKind: "correction" });
    expect(await recallPersonalMemories("alice","Old",5)).toEqual([]);
    expect((await writePersonalMemories("alice", [personal("Old university name")], "inferred")).stored).toBe(0);
  });
  it("erases endpoints, suppresses exact duplicates and blocks pre-delete work", async () => {
    const row = await create("User lives in Amman");
    state.db.prepare("INSERT INTO memory_edges(id,source_memory_id,target_memory_id,relation_type,weight) VALUES(?,?,?,?,?)").run("edge",row.id,"other","related",1);
    const before = "2000-01-01T00:00:00.000Z";
    expect(await erasePersonalMemory("alice", row.id)).toBe(true);
    expect(state.db.prepare("SELECT * FROM memory_edges").all()).toEqual([]);
    expect(state.db.prepare("SELECT * FROM memory_provenance").all()).toEqual([]);
    expect((await writePersonalMemories("alice",[personal("User lives in Amman")],"inferred")).stored).toBe(0);
    expect((await writePersonalMemories("alice",[personal("Different old information")],"inferred","queue:old",before)).stored).toBe(0);
    expect(await listPersonalMemories("alice")).toEqual([]);
  });
  it("sweeps retained content independent of recall and blocks after bulk erase", async () => {
    const row = await create("Retained content");
    state.db.prepare("UPDATE long_term_memories SET retain_until=? WHERE id=?").run("2000-01-01T00:00:00.000Z",row.id);
    await sweepExpiredPersonalMemories();
    expect(state.db.prepare("SELECT * FROM long_term_memories").all()).toEqual([]);
    expect(await eraseAllPersonalMemories("alice")).toBe(0);
    expect((await writePersonalMemories("alice",[personal("Different old information")],"inferred","queue:old","2000-01-01T00:00:00.000Z")).stored).toBe(0);
  });
  it("rechecks consent at write time and never falls back when PostgreSQL fails", async () => {
    state.db.exec("UPDATE consent_ledger SET granted=0");
    expect((await writePersonalMemories("alice",[personal("New inferred detail")],"inferred")).stored).toBe(0);
    await create("Existing personal detail");
    state.pg = true;
    await expect(listPersonalMemories("alice")).rejects.toMatchObject({ status: 503 });
  });
  it("uses Arabic normalization and treats SQL wildcard literally", async () => {
    await create("أدرسُ هندسة البرمجيات");
    expect(await recallPersonalMemories("alice","ادرس",5)).toHaveLength(1);
    expect(await recallPersonalMemories("alice","%_",5)).toEqual([]);
  });
  it("rejects credential formats and rolls back whole batches", async () => {
    await expect(writePersonalMemories("alice",[personal("Valid first entry"),personal("password: exampleSecret")],"manual")).rejects.toMatchObject({ status: 400 });
    expect(await listPersonalMemories("alice")).toEqual([]);
  });
});
