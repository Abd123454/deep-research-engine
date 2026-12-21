import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const state = vi.hoisted(() => ({ authenticated: true, list: vi.fn(), write: vi.fn(), erase: vi.fn(), audit: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getUserId: () => "user-a", requireAuth: () => state.authenticated ? null : new Response("unauthorized",{status:401}) }));
vi.mock("@/lib/audit", () => ({ logSensitiveAction: state.audit }));
vi.mock("@/lib/memory-lifecycle", () => ({ listPersonalMemories: state.list, writePersonalMemories: state.write, eraseAllPersonalMemories: state.erase }));
import { GET, POST, DELETE } from "../route";
function req(method:string,body?:unknown) { return new NextRequest("http://localhost/api/memories",{method,...(body === undefined ? {} : {headers:{"Content-Type":"application/json"},body:JSON.stringify(body)})}); }
beforeEach(() => { vi.clearAllMocks(); state.authenticated = true; state.list.mockResolvedValue([{id:"m"}]); state.write.mockResolvedValue({stored:1,memories:[{id:"m"}]}); state.erase.mockResolvedValue(1); });
describe("authenticated memory collection", () => {
  it("scopes list and prevents caching", async () => { const r=await GET(req("GET")); expect(r.status).toBe(200); expect(r.headers.get("Cache-Control")).toBe("no-store"); expect(state.list).toHaveBeenCalledWith("user-a"); });
  it("derives owner, source and confidence server-side", async () => {
    const r=await POST(req("POST",{userId:"victim",sourceKind:"inferred",confidence:0,type:"fact",content:"Valid personal fact"}));
    expect(r.status).toBe(201); expect(state.write).toHaveBeenCalledWith("user-a", [expect.objectContaining({type:"fact",content:"Valid personal fact"})], "manual"); expect(state.audit).toHaveBeenCalled();
  });
  it("rejects invalid type and size", async () => {
    expect((await POST(req("POST",{type:"secret",content:"No credentials"}))).status).toBe(400);
    expect((await POST(req("POST",{type:"fact",content:"x".repeat(501)}))).status).toBe(400); expect(state.write).not.toHaveBeenCalled();
  });
  it("requires explicit bulk erase confirmation", async () => {
    expect((await DELETE(req("DELETE",{}))).status).toBe(400);
    expect((await DELETE(req("DELETE",{confirm:"ERASE_PERSONAL_MEMORY"}))).status).toBe(200);
    expect(state.erase).toHaveBeenCalledWith("user-a");
  });
  it("rejects unauthenticated access before storage", async () => {
    state.authenticated=false; expect((await GET(req("GET"))).status).toBe(401); expect((await POST(req("POST",{}))).status).toBe(401); expect((await DELETE(req("DELETE",{}))).status).toBe(401);
    expect(state.list).not.toHaveBeenCalled(); expect(state.write).not.toHaveBeenCalled(); expect(state.erase).not.toHaveBeenCalled();
  });
});
