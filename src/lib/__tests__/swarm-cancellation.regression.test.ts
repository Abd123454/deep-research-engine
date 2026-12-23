import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LLMCompletionOptions } from "../llm-provider";
import type { SwarmEvent } from "../swarm";
const mocks = vi.hoisted(() => ({
  fast: vi.fn(),
  smart: vi.fn(),
  tool: vi.fn(),
}));
vi.mock("../llm-provider", () => ({
  getLLM: async () => ({ fast: mocks.fast, smart: mocks.smart }),
}));
vi.mock("../agent-tools", () => ({
  executeToolCall: mocks.tool,
  detectToolCall: () => null,
  getToolsDescription: () => "web_search, run_code",
}));

import { runSwarm, runWorker, planSwarm, synthesizeSwarm, assignTask, createSubagent, clearSubagents, WORKER_TIMEOUT_MS } from "../swarm";
import { abortableDelay, CleanupUncertainError } from "../abort-utils";
import { PLAN_TIMEOUT_MS, SYNTH_TIMEOUT_MS } from "../swarm/orchestrator";

const reply = (content: string) => ({ content, model: "mock", provider: "nvidia" });
const plan = (count: number) => reply(JSON.stringify({
  subtasks: Array.from({ length: count }, (_, i) => ({ description: "task " + i, role: "researcher" })),
}));
const task = { id: "s1", description: "research", role: "researcher" } as const;
const toolCalls = (n: number) => Array.from({ length: n }, (_, i) =>
  "\x60\x60\x60tool\n" + JSON.stringify({ tool: "web_search", params: { query: "q" + i } }) + "\n\x60\x60\x60").join("\n");

beforeEach(() => {
  mocks.fast.mockReset();
  mocks.smart.mockReset();
  mocks.tool.mockReset();
});
afterEach(() => { vi.useRealTimers(); clearSubagents(); });

describe("swarm cancellation", () => {
  it("pre-abort prevents even planning", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const emit = vi.fn();
    await expect(runSwarm("task", emit, { signal: ctrl.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(mocks.fast).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it("cancels planning in flight and starts no workers", async () => {
    const ctrl = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>(r => { started = r; });
    mocks.fast.mockImplementation(async (opts: LLMCompletionOptions) => {
      started(); await abortableDelay(60_000, opts.signal); return plan(4);
    });
    const emit = vi.fn();
    const pending = runSwarm("task", emit, { signal: ctrl.signal });
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await ready;
    ctrl.abort();
    await rejected;
    expect(mocks.smart).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it("aborts all three active workers, skips the fourth, and fences late tokens", async () => {
    const ctrl = new AbortController();
    const seen: LLMCompletionOptions[] = [];
    let active = 0;
    let started!: () => void;
    const ready = new Promise<void>(r => { started = r; });
    mocks.fast.mockResolvedValue(plan(4));
    mocks.smart.mockImplementation(async (opts: LLMCompletionOptions) => {
      seen.push(opts);
      active++;
      if (active === 3) started();
      try { await abortableDelay(60_000, opts.signal); return reply("late"); }
      finally { active--; }
    });
    const events: SwarmEvent[] = [];
    const pending = runSwarm("task", e => events.push(e), { signal: ctrl.signal });
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await ready;
    const snapshot = events.length;
    ctrl.abort();
    await rejected;
    for (const opts of seen) opts.onToken?.("late");
    expect(active).toBe(0);
    expect(seen).toHaveLength(3);
    expect(seen.every(x => x.signal?.aborted)).toBe(true);
    expect(events.length).toBe(snapshot);
    expect(events.some(e => e.type === "synth_start" || e.type === "swarm_done")).toBe(false);
  });

  it("worker deadline stays local, sibling succeeds and synthesis continues", async () => {
    vi.useFakeTimers();
    const seen: LLMCompletionOptions[] = [];
    mocks.fast.mockResolvedValue(plan(2));
    mocks.smart.mockImplementation(async (opts: LLMCompletionOptions) => {
      seen.push(opts);
      if (seen.length === 1) { await abortableDelay(WORKER_TIMEOUT_MS + 1000, opts.signal); }
      opts.onToken?.("ok");
      return reply("ok");
    });
    const events: SwarmEvent[] = [];
    const pending = runSwarm("task", e => events.push(e));
    await vi.advanceTimersByTimeAsync(WORKER_TIMEOUT_MS);
    await expect(pending).resolves.toMatchObject({ finalReport: "ok" });
    expect(seen).toHaveLength(3);
    expect(seen[0].signal?.aborted).toBe(true);
    expect(seen[1].signal?.aborted).toBe(false);
    const count = events.length;
    seen[0].onToken?.("late");
    expect(events).toHaveLength(count);
    expect(events.filter(e => e.type === "agent_done" && e.error)).toHaveLength(1);
    expect(events.filter(e => e.type === "swarm_done")).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts tool batch, drains it, and never starts another batch or LLM turn", async () => {
    const ctrl = new AbortController();
    mocks.smart.mockResolvedValue(reply(toolCalls(5)));
    let started!: () => void;
    const ready = new Promise<void>(r => { started = r; });
    let active = 0;
    mocks.tool.mockImplementation(async (_call, signal: AbortSignal) => {
      active++;
      if (active === 4) started();
      try { await abortableDelay(60_000, signal); return { success: true, output: "late" }; }
      finally { active--; }
    });
    const emit = vi.fn();
    const pending = runWorker(task, "context", emit, ctrl.signal);
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await ready;
    const count = emit.mock.calls.length;
    ctrl.abort();
    await rejected;
    expect(active).toBe(0);
    expect(mocks.tool).toHaveBeenCalledTimes(4);
    expect(mocks.smart).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls.length).toBe(count);
  });

  it("synthesis suppresses tokens after abort and rejects partial completion", async () => {
    const ctrl = new AbortController();
    let started!: (o: LLMCompletionOptions) => void;
    const ready = new Promise<LLMCompletionOptions>(r => { started = r; });
    mocks.smart.mockImplementation(async opts => {
      started(opts); await abortableDelay(60_000, opts.signal); return reply("late");
    });
    const emit = vi.fn();
    const pending = synthesizeSwarm("task", [], emit, ctrl.signal);
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    const opts = await ready;
    opts.onToken?.("before");
    const count = emit.mock.calls.length;
    ctrl.abort();
    opts.onToken?.("after");
    await rejected;
    expect(emit.mock.calls).toHaveLength(count);
  });

  it("planner deadline stops the plan without starting any worker", async () => {
    vi.useFakeTimers();
    mocks.fast.mockImplementation(async (opts: LLMCompletionOptions) => {
      await abortableDelay(PLAN_TIMEOUT_MS + 1000, opts.signal); return plan(2);
    });
    const emit = vi.fn();
    const pending = runSwarm("task", emit);
    const rejected = expect(pending).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(PLAN_TIMEOUT_MS);
    await rejected;
    expect(mocks.smart).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("synthesis deadline never returns a partial success", async () => {
    vi.useFakeTimers();
    mocks.fast.mockResolvedValue(plan(1));
    mocks.smart.mockResolvedValueOnce(reply("worker output")).mockImplementation(async (opts: LLMCompletionOptions) => {
      opts.onToken?.("partial");
      await abortableDelay(SYNTH_TIMEOUT_MS + 1000, opts.signal);
      return reply("late");
    });
    const events: SwarmEvent[] = [];
    const pending = runSwarm("task", e => events.push(e));
    const rejected = expect(pending).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(SYNTH_TIMEOUT_MS);
    await rejected;
    expect(events.some(e => e.type === "synth_start")).toBe(true);
    expect(events.some(e => e.type === "swarm_done")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uncertain tool cleanup aborts siblings and prevents synthesis", async () => {
    mocks.fast.mockResolvedValue(plan(2));
    let active = 0;
    mocks.smart.mockResolvedValueOnce(reply(toolCalls(1))).mockImplementation(async (opts: LLMCompletionOptions) => {
      active++;
      try { await abortableDelay(60_000, opts.signal); return reply("late"); }
      finally { active--; }
    });
    mocks.tool.mockRejectedValue(new CleanupUncertainError("cleanup unknown"));
    const emit = vi.fn();
    await expect(runSwarm("task", emit)).rejects.toBeInstanceOf(CleanupUncertainError);
    expect(active).toBe(0);
    expect(mocks.smart.mock.calls.length).toBeLessThanOrEqual(2);
    expect(emit.mock.calls.some(([event]) => event.type === "swarm_done")).toBe(false);
  });

  it("dynamic subagent assignment honors cancellation", async () => {
    const ctrl = new AbortController();
    const agent = createSubagent("subagent", "prompt");
    ctrl.abort();
    await expect(assignTask(agent.id, "task", vi.fn(), ctrl.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(mocks.smart).not.toHaveBeenCalled();
  });

  it("keeps ordinary planning fallback behavior", async () => {
    mocks.fast.mockResolvedValue(reply("invalid JSON"));
    await expect(planSwarm("task")).resolves.toEqual([{ id: "s1", description: "task", role: "generalist" }]);
  });
});
