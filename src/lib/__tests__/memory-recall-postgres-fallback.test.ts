import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  postgres: true,
  vectorResults: [] as Array<Record<string, unknown>>,
  textResults: [{
    id: "memory-no-vector", type: "fact", content: "User studies software engineering",
    confidence: 1, createdAt: new Date("2026-12-01T00:00:00.000Z"), lastAccessed: null, accessCount: 0,
  }],
  findMany: vi.fn(),
  updateMany: vi.fn(),
  queryRaw: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("../embeddings", () => ({ embed: vi.fn(async () => ({ vector: [0.1, 0.2], provider: "openai", dimensions: 2 })) }));
vi.mock("../db", () => ({
  getDb: () => ({ prepare: () => ({ all: () => [] }) }),
  isPostgresAvailable: () => mocks.postgres,
  getPrismaDb: async () => ({
    $queryRaw: mocks.queryRaw,
    $transaction: mocks.transaction,
    longTermMemory: { findMany: mocks.findMany, updateMany: mocks.updateMany },
  }),
}));
vi.mock("../pgvector-migration", () => ({ ensurePgvector: vi.fn() }));

import { recallRelevantMemories } from "../memory-recall";

describe("Postgres memory text fallback", () => {
  beforeEach(() => {
    mocks.postgres = true;
    mocks.queryRaw.mockReset().mockResolvedValue([]);
    mocks.findMany.mockReset().mockResolvedValue(mocks.textResults);
    mocks.updateMany.mockReset().mockResolvedValue({ count: 1 });
    mocks.transaction.mockReset().mockResolvedValue([]);
  });

  it("recalls an updated memory after its stale vector was cleared", async () => {
    const results = await recallRelevantMemories("user-a", "software engineering study");

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ id: "memory-no-vector", content: "User studies software engineering" });
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ userId: "user-a" }),
    }));
  });
});
