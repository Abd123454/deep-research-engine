// Opt-in against a dedicated disposable PostgreSQL database only.
// Exercises SQL/migration via pg; Prisma-specific integration remains a CI gate.
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, it, expect, vi } from "vitest";
const state = vi.hoisted(() => ({ prisma: null as unknown, sqlite: vi.fn() }));
vi.mock("../db", () => ({ isPostgresAvailable: () => true, getPrismaDb: async () => state.prisma, getDb: state.sqlite }));
import { writePersonalMemories, listPersonalMemories, correctPersonalMemory, erasePersonalMemory, recallPersonalMemories } from "../memory-lifecycle";
const url = process.env.MEMORY_TEST_PG_URL;
describe.skipIf(!url)("memory lifecycle PostgreSQL integration (disposable schema)", () => {
  const schema = "memory_test_" + randomBytes(8).toString("hex");
  let pool: Pool;
  const fixture = (content: string, claimKey?: string) => ({ type: "fact" as const, content, claimKey, sensitivity: "personal" as const });
  beforeAll(async () => {
    process.env.MEMORY_TOMBSTONE_SECRET = "pg-test-fixture-not-production-key-123456";
    pool = new Pool({ connectionString: url });
    const client = await pool.connect();
    try {
      await client.query("CREATE SCHEMA " + schema);
      await client.query("SET search_path TO " + schema);
      await client.query('CREATE TABLE users(id TEXT PRIMARY KEY); INSERT INTO users VALUES (\'alice\'),(\'bob\'); CREATE TABLE long_term_memories(id TEXT PRIMARY KEY,"userId" TEXT REFERENCES users(id),type TEXT,content TEXT,confidence FLOAT DEFAULT .5,"createdAt" TIMESTAMP DEFAULT NOW(),"lastAccessed" TIMESTAMP,"accessCount" INT DEFAULT 0,embedding TEXT); CREATE TABLE consent_ledger(user_id TEXT,key TEXT,granted BOOLEAN); INSERT INTO consent_ledger VALUES (\'alice\',\'memoryExtraction\',true)');
      await client.query(readFileSync("prisma/migrations/20261220000000_personal_memory_lifecycle/migration.sql","utf8"));
    } finally { client.release(); }
    state.prisma = {
      $transaction: async (work: (tx: unknown) => Promise<unknown>) => {
        const c = await pool.connect();
        try {
          await c.query("BEGIN");
          await c.query("SET LOCAL search_path TO " + schema);
          const tx = {
            $queryRaw: async (parts: TemplateStringsArray,...values: unknown[]) =>
              (await c.query(parts.reduce((sql, part, i) => sql + (i ? "$"+i : "") + part, ""), values)).rows,
            $queryRawUnsafe: async (sql: string,...values: unknown[]) => (await c.query(sql,values)).rows,
            $executeRawUnsafe: async (sql: string,...values: unknown[]) => (await c.query(sql,values)).rowCount,
          };
          const result = await work(tx); await c.query("COMMIT"); return result;
        } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
      },
    };
  });
  afterAll(async () => {
    if (pool) { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); await pool.end(); }
    delete process.env.MEMORY_TOMBSTONE_SECRET;
  });
  it("serializes concurrent claims, resolves conflicts, rejects stale revision and clears embedding", async () => {
    await Promise.all([
      writePersonalMemories("alice",[fixture("Lives in Amman","location.city")],"manual"),
      writePersonalMemories("alice",[fixture("Lives in Hebron","location.city")],"manual"),
    ]);
    const rows = await listPersonalMemories("alice");
    expect(rows).toHaveLength(2); expect(rows.every(r=>r.status==="conflict")).toBe(true);
    const winner = rows.find(r=>r.content.includes("Amman"))!;
    await pool.query("UPDATE " + schema + ".long_term_memories SET embedding='old-vector' WHERE id=$1",[winner.id]);
    await correctPersonalMemory("alice",winner.id,{revision:1,resolveConflict:true});
    expect(await recallPersonalMemories("alice","Amman",5)).toHaveLength(1);
    await expect(correctPersonalMemory("alice",winner.id,{revision:1})).rejects.toMatchObject({status:409});
    expect((await pool.query("SELECT embedding FROM " + schema + ".long_term_memories WHERE id=$1",[winner.id])).rows[0].embedding).toBeNull();
    expect(await erasePersonalMemory("bob",winner.id)).toBe(false);
    expect(await erasePersonalMemory("alice",winner.id)).toBe(true);
    expect(await listPersonalMemories("alice")).toEqual([]);
    expect(state.sqlite).not.toHaveBeenCalled();
  });
});
