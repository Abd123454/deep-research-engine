// Exercises the generated Prisma client and production db.ts construction against
// a disposable PostgreSQL service. Domain SQL/migration behavior is covered by
// memory-lifecycle-postgres.integration.test.ts.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPrismaDb } from "../db";

const url = process.env.MEMORY_TEST_PG_URL;
describe.skipIf(!url)("generated Prisma PostgreSQL client integration", () => {
  const originalUrl = process.env.DATABASE_URL;
  let prisma: Awaited<ReturnType<typeof getPrismaDb>>;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    prisma = await getPrismaDb();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    if (originalUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalUrl;
  });

  it("constructs the generated client with PrismaPg and executes a PostgreSQL query", async () => {
    const client = prisma;
    if (!client) throw new Error("getPrismaDb did not create a PostgreSQL client");
    const rows = await client.$queryRaw<Array<{ value: number }>>`SELECT 1 AS value`;
    expect(Number(rows[0]?.value)).toBe(1);
  });
});
