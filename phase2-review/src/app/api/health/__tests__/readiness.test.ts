import { beforeEach, describe, expect, it, vi } from "vitest";

const dependencies = vi.hoisted(() => ({
  databaseAvailable: true,
  workerReady: true,
}));

vi.mock("@/lib/db", () => ({
  getDb: () => ({
    prepare: () => ({
      get: () => {
        if (!dependencies.databaseAvailable) throw new Error("database unavailable");
        return { ok: 1 };
      },
    }),
  }),
}));

vi.mock("@/lib/queue", () => ({
  isResearchWorkerReady: async () => dependencies.workerReady,
}));

import { GET as live } from "../live/route";
import { GET as ready } from "../ready/route";

describe("health endpoints", () => {
  beforeEach(() => {
    dependencies.databaseAvailable = true;
    dependencies.workerReady = true;
    delete process.env.REDIS_URL;
  });

  it("keeps liveness independent of the database and worker", async () => {
    dependencies.databaseAvailable = false;
    process.env.REDIS_URL = "redis://configured";
    dependencies.workerReady = false;

    const response = live();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ status: "alive" });
  });

  it("reports ready for database-backed synchronous mode when Redis is absent", async () => {
    const response = await ready();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: "ready",
      checks: { database: "ready", backgroundWorker: "not_configured" },
    });
  });

  it("refuses readiness when Redis is configured but no research worker is alive", async () => {
    process.env.REDIS_URL = "redis://configured";
    dependencies.workerReady = false;

    const response = await ready();

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      status: "not_ready",
      checks: { database: "ready", backgroundWorker: "not_ready" },
    });
  });

  it("refuses readiness when the database probe fails", async () => {
    dependencies.databaseAvailable = false;

    const response = await ready();

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      status: "not_ready",
      checks: { database: "not_ready" },
    });
  });
});
