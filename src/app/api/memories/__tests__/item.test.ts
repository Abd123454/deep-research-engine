import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { MemoryError } from "@/lib/memory-lifecycle-core";
const state = vi.hoisted(() => ({ authenticated:true, correct:vi.fn(), erase:vi.fn(), audit:vi.fn() }));
vi.mock("@/lib/auth",()=>({getUserId:()=>"user-a",requireAuth:()=>state.authenticated?null:new Response("unauthorized",{status:401})}));
vi.mock("@/lib/audit",()=>({logSensitiveAction:state.audit}));
vi.mock("@/lib/memory-lifecycle",()=>({correctPersonalMemory:state.correct,erasePersonalMemory:state.erase}));
import {PATCH,DELETE} from "../[id]/route";
const ctx={params:Promise.resolve({id:"m"})};
function req(method:string,body?:unknown){return new NextRequest("http://localhost/api/memories/m",{method,...(body===undefined?{}:{headers:{"Content-Type":"application/json"},body:JSON.stringify(body)})});}
beforeEach(()=>{vi.clearAllMocks();state.authenticated=true;state.correct.mockResolvedValue({updated:true,revision:2});state.erase.mockResolvedValue(true);});
describe("authenticated memory item",()=>{
  it("corrects and deletes only with authenticated owner",async()=>{
    expect((await PATCH(req("PATCH",{content:"Corrected fact",revision:1}),ctx)).status).toBe(200);
    expect(state.correct).toHaveBeenCalledWith("user-a","m",{content:"Corrected fact",revision:1});
    expect((await DELETE(req("DELETE"),ctx)).status).toBe(200);expect(state.erase).toHaveBeenCalledWith("user-a","m");expect(state.audit).toHaveBeenCalledTimes(2);
  });
  it("returns 404 for unowned memory and 409 for stale revision", async()=>{
    state.correct.mockRejectedValueOnce(new MemoryError(404,"Memory not found.")).mockRejectedValueOnce(new MemoryError(409,"Memory changed; reload."));state.erase.mockResolvedValue(false);
    expect((await PATCH(req("PATCH",{revision:1}),ctx)).status).toBe(404);
    expect((await PATCH(req("PATCH",{revision:1}),ctx)).status).toBe(409);
    expect((await DELETE(req("DELETE"),ctx)).status).toBe(404);
  });
  it("rejects unauthenticated changes before storage",async()=>{state.authenticated=false;expect((await PATCH(req("PATCH",{}),ctx)).status).toBe(401);expect((await DELETE(req("DELETE"),ctx)).status).toBe(401);expect(state.correct).not.toHaveBeenCalled();expect(state.erase).not.toHaveBeenCalled();});
});
