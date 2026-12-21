import { describe, it, expect, vi } from "vitest";
const mocks = vi.hoisted(()=>({ sqlite:vi.fn(),pg:vi.fn(async()=>null) }));
vi.mock("../db",()=>({isPostgresAvailable:()=>true,getPrismaDb:mocks.pg,getDb:mocks.sqlite}));
import {recallRelevantMemories} from "../memory-recall";
describe("Postgres recall failure isolation",()=>{
  it("does not consult SQLite if authoritative Postgres is unavailable",async()=>{
    expect(await recallRelevantMemories("owner","software engineering")).toEqual([]);
    expect(mocks.pg).toHaveBeenCalled();
    expect(mocks.sqlite).not.toHaveBeenCalled();
  });
});
