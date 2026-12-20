import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const state = vi.hoisted(() => ({
  authenticated: true,
  postgres: false,
  sqliteChanges: 1,
  userId: "user-a",
  audit: vi.fn(),
  deleteMany: vi.fn(),
  executeRaw: vi.fn(),
  run: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  getUserId: () => state.userId,
  requireAuth: () => state.authenticated ? null : new Response("unauthorized", { status: 401 }),
}));
vi.mock("@/lib/audit", () => ({ logSensitiveAction: state.audit }));
vi.mock("@/lib/db", () => ({
  isPostgresAvailable: () => state.postgres,
  getPrismaDb: async () => ({ longTermMemory: { deleteMany: state.deleteMany }, $executeRaw: state.executeRaw }),
  getDb: () => ({ prepare: () => ({ run: state.run }) }),
}));

import { DELETE, PATCH } from "../[id]/route";

function request(method: string, body?: unknown) {
  return new NextRequest("http://localhost/api/memories/memory-1", {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
}

function context(id = "memory-1") { return { params: Promise.resolve({ id }) }; }

describe("/api/memories/[id]", () => {
  beforeEach(() => {
    state.authenticated = true;
    state.postgres = false;
    state.sqliteChanges = 1;
    state.userId = "user-a";
    state.audit.mockReset();
    state.run.mockReset().mockImplementation(() => ({ changes: state.sqliteChanges }));
    state.deleteMany.mockReset().mockResolvedValue({ count: 1 });
    state.executeRaw.mockReset().mockResolvedValue(1);
  });

  it("updates only the current owner's memory", async () => {
    const response = await PATCH(request("PATCH", { content: "Corrected personal fact" }), context());
    expect(response.status).toBe(200);
    expect(state.run).toHaveBeenCalledWith("Corrected personal fact", "memory-1", "user-a");
    expect(state.audit).toHaveBeenCalledWith("memory.update", "user-a", expect.anything(), { memoryId: "memory-1" });
  });

  it("returns the same not-found response for an unowned memory", async () => {
    state.sqliteChanges = 0;
    expect((await PATCH(request("PATCH", { content: "Corrected personal fact" }), context())).status).toBe(404);
    expect((await DELETE(request("DELETE"), context())).status).toBe(404);
  });

  it("scopes Postgres deletion by memory and authenticated user", async () => {
    state.postgres = true;
    const response = await DELETE(request("DELETE"), context());
    expect(response.status).toBe(200);
    expect(state.deleteMany).toHaveBeenCalledWith({ where: { id: "memory-1", userId: "user-a" } });
  });

  it("rejects unauthenticated changes before storage access", async () => {
    state.authenticated = false;
    expect((await DELETE(request("DELETE"), context())).status).toBe(401);
    expect((await PATCH(request("PATCH", { content: "Corrected personal fact" }), context())).status).toBe(401);
    expect(state.run).not.toHaveBeenCalled();
    expect(state.deleteMany).not.toHaveBeenCalled();
  });
});
