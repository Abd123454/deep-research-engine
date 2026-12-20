import { beforeEach, describe, expect, it, vi } from "vitest";

const rows = vi.hoisted(() => new Map<string, Record<string, unknown>>());

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../db", () => ({
  getDb: () => ({
    prepare(sql: string) {
      return {
        run(...args: unknown[]) {
          if (sql.includes("INSERT INTO research_jobs")) {
            const value = args[0] as Record<string, unknown>;
            rows.set(String(value.id), {
              id: value.id,
              user_id: value.userId,
              query: value.query,
              plan: value.plan,
              report: value.report,
              sources: value.sources,
              stats: value.stats,
              config: value.config,
              cancelled: value.cancelled,
              error: value.error,
              status: value.status,
              created_at: value.createdAt,
              updated_at: value.updatedAt,
            });
          } else if (sql.includes("UPDATE research_jobs SET cancelled")) {
            const [error, updatedAt, id, userId] = args;
            const row = rows.get(String(id));
            if (row && row.user_id === userId) Object.assign(row, { cancelled: 1, error, status: "failed", updated_at: updatedAt });
          }
          return { changes: 1 };
        },
        get(...args: unknown[]) {
          const id = String(args[0]);
          const row = rows.get(id);
          if (!row) return undefined;
          if (sql.includes("user_id = ?") && row.user_id !== args[1]) return undefined;
          return { ...row };
        },
      };
    },
  }),
}));

import { createJob, getJob, requestJobCancellation } from "../research-store";
import type { ResearchConfig } from "../research/types";

const config: ResearchConfig = {
  query: "Cross-process runtime test",
  depth: "quick",
  numSubQueries: 1,
  maxLinksPerQuery: 3,
  pageReadConcurrency: 1,
  reportMaxTokens: 1000,
  retriever: "duckduckgo",
  llmProvider: "nvidia",
  enableMultiRound: false,
  numGapQueries: 0,
};

describe("research job persistence across web and worker processes", () => {
  beforeEach(() => rows.clear());

  it("persists the real owner and configuration for worker reconstruction", () => {
    const job = createJob(config.query, config, undefined, "owner-42");
    const restored = getJob(job.id, "owner-42");

    expect(restored?.userId).toBe("owner-42");
    expect(restored?.config).toMatchObject({ query: config.query, depth: "quick", numSubQueries: 1 });
    expect(getJob(job.id, "someone-else")).toBeUndefined();
  });

  it("persists cancellation and aborts the worker process signal", () => {
    const job = createJob(config.query, config, undefined, "owner-42");
    requestJobCancellation(job);

    expect(job.cancelled).toBe(true);
    expect(job.abortController?.signal.aborted).toBe(true);
    expect(getJob(job.id, "owner-42")).toMatchObject({ status: "failed", cancelled: true, error: "Cancelled by user" });
  });
});
