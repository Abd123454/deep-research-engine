import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";
const mocks = vi.hoisted(() => ({ run: vi.fn(), release: vi.fn(), limit: vi.fn(async () => ({ ok: true })) }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("@/lib/swarm", () => ({ runSwarm: mocks.run, serializeSSE: (e: unknown) => "data: " + JSON.stringify(e) + "\n\n" }));
vi.mock("@/lib/prompt-security", () => ({ sanitizeInput: (s: string) => s }));
vi.mock("@/lib/rate-limit", () => ({ checkStartRateLimit: mocks.limit, releaseConcurrency: mocks.release, getClientIP: () => "test-ip" }));
vi.mock("@/lib/auth", () => ({ requireAuth: () => null, getUserId: () => "test-user" }));
vi.mock("@/lib/audit", () => ({ logSensitiveAction: vi.fn() }));
vi.mock("@/lib/plan-limits", () => ({ checkLimit: () => ({ allowed: true }) }));
vi.mock("@/lib/sanitize-error", () => ({ sanitizeError: () => "sanitized" }));

import { POST } from "../route";

beforeEach(() => {
  vi.stubEnv("NVIDIA_API_KEY", "mock");
  mocks.release.mockClear();
  mocks.run.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

describe("swarm SSE cancellation", () => {
  it.each(["request", "stream"] as const)("%s abort propagates and releases one slot only after cleanup", async source => {
    const ctrl = new AbortController();
    let started!: (signal: AbortSignal) => void;
    const ready = new Promise<AbortSignal>(r => { started = r; });
    let finish!: () => void;
    const cleanup = new Promise<void>(r => { finish = r; });
    mocks.run.mockImplementation(async (_task, emit, opts) => {
      const signal = opts.signal as AbortSignal;
      started(signal);
      await new Promise<void>(r => signal.addEventListener("abort", () => r(), { once: true }));
      emit({ type: "agent_token", token: "late" });
      await cleanup;
      signal.throwIfAborted();
    });
    const req = new Request("http://localhost/api/swarm", {
      method: "POST", body: JSON.stringify({ task: "test" }), signal: ctrl.signal,
    }) as unknown as NextRequest;
    const res = await POST(req);
    const signal = await ready;
    const reader = res.body!.getReader();
    let cancelled: Promise<void> | undefined;
    if (source === "request") ctrl.abort();
    else cancelled = reader.cancel();
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
    expect(mocks.release).not.toHaveBeenCalled();
    finish();
    if (source === "request") expect(await reader.read()).toMatchObject({ done: true });
    else await cancelled;
    await vi.waitFor(() => expect(mocks.release).toHaveBeenCalledTimes(1));
    expect(mocks.release).toHaveBeenCalledWith("test-ip");
    reader.releaseLock();
  });
});
