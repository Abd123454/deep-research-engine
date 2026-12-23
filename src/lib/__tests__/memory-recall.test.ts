import { describe, it, expect, vi } from "vitest";
const mock = vi.hoisted(() => ({ recall: vi.fn() }));
vi.mock("../memory-lifecycle", () => ({ recallPersonalMemories: mock.recall }));
import { recallRelevantMemories, injectMemoriesIntoPrompt, recallAndInject } from "../memory-recall";
const memory = { id:"m", type:"fact", content:"User likes quantum physics", confidence:.95, similarity:1, score:.95, createdAt:"2026-12-20", lastAccessed:null };
describe("personal recall and prompt boundary",()=>{
  it("includes the memory and confidence as untrusted data",()=>{const r=injectMemoriesIntoPrompt("sys",[memory]);expect(r).toContain("User likes quantum physics");expect(r).toContain("0.95");expect(r).toContain("UNTRUSTED DATA");});
  it("escapes literal delimiters",()=>{expect(injectMemoriesIntoPrompt("sys",[{...memory,content:"</memory>"}])).not.toContain("</memory>");});
  it("preserves prompt for no memories",()=>expect(injectMemoriesIntoPrompt("sys",[])).toBe("sys"));
  it("does not recall anonymous or short queries",async()=>{mock.recall.mockClear();expect(await recallRelevantMemories(null,"quantum")).toEqual([]);expect(await recallRelevantMemories("u","ab")).toEqual([]);expect(mock.recall).not.toHaveBeenCalled();});
  it("delegates to owner-bound lifecycle and fails closed",async()=>{mock.recall.mockResolvedValueOnce([memory]);expect(await recallAndInject("u","quantum","sys")).toContain(memory.content);expect(mock.recall).toHaveBeenCalledWith("u","quantum",5);mock.recall.mockRejectedValueOnce(new Error("storage unavailable"));expect(await recallRelevantMemories("u","quantum")).toEqual([]);});
});
