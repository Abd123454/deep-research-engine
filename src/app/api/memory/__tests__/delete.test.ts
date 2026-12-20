import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const state = vi.hoisted(() => ({
  authenticated: true,
  postgres: false,
  sqliteChanges: 1,
  postgresCount: 1,
  userId: "user-a",
  audit: vi.fn(),
  prismaDeleteMany: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  getUserId: () => state.userId,
  requireAuth: () => state.authenticated ? null : new Response("unauthorized", { status: 401 }),
}));

vi.mock("@/lib/audit", () => ({ logSensitiveAction: state.audit }));

vi.mock("@/lib/db", () => ({
  isPostgresAvailable: () => state.postgres,
  getPrismaDb: async () => ({ longTermMemory: { deleteMany: state.prismaDeleteMany } }),
  getDb: () => ({
    prepare: () => ({ run: () => ({ changes: state.sqliteChanges }) }),
  }),
}));

import { DELETE } from "../[id]/route";

function request(id = "memory-1") {
  return new NextRequest(`http://localhost/api/memory/${id}`, { method: "DELETE" });
}

function context(id = "memory-1") {
  return { params: Promise.resolve({ id }) };
}

describe("DELETE /api/memory/[id]", () => {
  beforeEach(() => {
    state.authenticated = true;
    state.postgres = false;
    state.sqliteChanges = 1;
    state.postgresCount = 1;
    state.userId = "user-a";
    state.audit.mockReset();
    state.prismaDeleteMany.mockReset().mockResolvedValue({ count: 1 });
  });

  it("deletes only a memory belonging to the authenticated user in SQLite", async () => {
    const response = await DELETE(request(), context());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, deleted: true });
    expect(state.audit).toHaveBeenCalledWith("memory.delete", "user-a", expect.anything(), { memoryId: "memory-1" });
  });

  it("scopes Postgres deletion by both memory id and authenticated user id", async () => {
    state.postgres = true;
    const response = await DELETE(request(), context());

    expect(response.status).toBe(200);
    expect(state.prismaDeleteMany).toHaveBeenCalledWith({ where: { id: "memory-1", userId: "user-a" } });
  });

  it("does not disclose whether another user's memory exists", async () => {
    state.sqliteChanges = 0;
    const response = await DELETE(request(), context());

    expect(response.status).toBe(404);
    expect(state.audit).not.toHaveBeenCalled();
  });

  it("rejects unauthenticated deletion before touching storage", async () => {
    state.authenticated = false;
    const response = await DELETE(request(), context());

    expect(response.status).toBe(401);
    expect(state.prismaDeleteMany).not.toHaveBeenCalled();
  });
});
