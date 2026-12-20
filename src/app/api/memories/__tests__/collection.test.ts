import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const state = vi.hoisted(() => ({
  authenticated: true,
  userId: "user-a",
  stored: 1,
  memories: [] as Array<Record<string, unknown>>,
  audit: vi.fn(),
  getMemories: vi.fn(),
  storeMemories: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  getUserId: () => state.userId,
  requireAuth: () => state.authenticated ? null : new Response("unauthorized", { status: 401 }),
}));
vi.mock("@/lib/audit", () => ({ logSensitiveAction: state.audit }));
vi.mock("@/lib/memory-extractor", () => ({
  getMemories: state.getMemories,
  storeMemories: state.storeMemories,
}));

import { GET, POST } from "../route";

function req(method: string, body?: unknown) {
  return new NextRequest("http://localhost/api/memories", {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
}

describe("/api/memories", () => {
  beforeEach(() => {
    state.authenticated = true;
    state.userId = "user-a";
    state.stored = 1;
    state.memories = [{ id: "memory-1", type: "fact", content: "User studies software engineering", confidence: 1 }];
    state.audit.mockReset();
    state.getMemories.mockReset().mockImplementation(async (userId: string) => {
      expect(userId).toBe("user-a");
      return state.memories;
    });
    state.storeMemories.mockReset().mockImplementation(async (_userId, values) => {
      expect(values[0]).toMatchObject({ type: "fact", content: "User studies software engineering", confidence: 1 });
      return state.stored;
    });
  });

  it("lists only the authenticated user's memories", async () => {
    const response = await GET(req("GET"));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ memories: [{ id: "memory-1" }] });
  });

  it("stores an explicit user memory and audits the write", async () => {
    const response = await POST(req("POST", { type: "fact", content: " User studies software engineering " }));
    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({ ok: true, memory: { id: "memory-1" } });
    expect(state.audit).toHaveBeenCalledWith("memory.create", "user-a", expect.anything(), { memoryId: "memory-1", type: "fact" });
  });

  it("rejects invalid memory type and oversized content", async () => {
    expect((await POST(req("POST", { type: "secret", content: "Do not store this" }))).status).toBe(400);
    expect((await POST(req("POST", { type: "fact", content: "x".repeat(501) }))).status).toBe(400);
    expect(state.storeMemories).not.toHaveBeenCalled();
  });

  it("refuses access before listing or writing when unauthenticated", async () => {
    state.authenticated = false;
    expect((await GET(req("GET"))).status).toBe(401);
    expect((await POST(req("POST", { type: "fact", content: "User studies software engineering" }))).status).toBe(401);
    expect(state.getMemories).not.toHaveBeenCalled();
    expect(state.storeMemories).not.toHaveBeenCalled();
  });
});
