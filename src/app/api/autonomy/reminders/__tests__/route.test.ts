import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const state = vi.hoisted(() => ({ authenticated: true, list: vi.fn() }));
vi.mock("@/lib/auth", () => ({
  requireAuth: () => state.authenticated ? null : new Response("Unauthorized", { status: 401 }),
  getUserId: () => "alice",
}));
vi.mock("@/lib/proactive-reminders", () => ({ listInternalReminders: state.list }));
import { GET } from "../route";

beforeEach(() => { state.authenticated = true; state.list.mockReset(); });
describe("reminders endpoint", () => {
  it("rejects unauthenticated requests before reading reminders", async () => {
    state.authenticated = false;
    const response = await GET(new NextRequest("http://localhost/api/autonomy/reminders"));
    expect(response.status).toBe(401);
    expect(state.list).not.toHaveBeenCalled();
  });
  it("uses the authenticated owner, disables caching and exposes only display fields", async () => {
    state.list.mockReturnValue([{ id: "1", title: "Exam", starts_at: "2026-12-23T09:00:00Z", remind_at: "2026-12-22T09:00:00Z", status: "scheduled", user_id: "alice", source_id: "private" }]);
    const response = await GET(new NextRequest("http://localhost/api/autonomy/reminders?userId=bob"));
    expect(state.list).toHaveBeenCalledWith("alice");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ ok: true, reminders: [{ id: "1", title: "Exam", starts_at: "2026-12-23T09:00:00Z", remind_at: "2026-12-22T09:00:00Z", status: "scheduled" }] });
  });
});
