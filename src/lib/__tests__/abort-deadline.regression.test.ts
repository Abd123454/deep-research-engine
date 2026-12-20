import { afterEach, describe, expect, it, vi } from "vitest";
import { withDeadline, abortableDelay, withStreamReader } from "../abort-utils";

afterEach(() => vi.useRealTimers());

describe("cooperative deadlines", () => {
  it("does not invoke an already-aborted operation", async () => {
    const parent = new AbortController();
    parent.abort();
    const work = vi.fn(async () => "unexpected");
    await expect(withDeadline(work, 100, "phase", parent.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(work).not.toHaveBeenCalled();
  });

  it("clears timers on success and rejection", async () => {
    vi.useFakeTimers();
    expect(await withDeadline(async () => 42, 100, "phase")).toBe(42);
    expect(vi.getTimerCount()).toBe(0);
    await expect(withDeadline(async () => { throw new Error("ordinary"); }, 100, "phase")).rejects.toThrow("ordinary");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts the work but does not release the slot before cleanup", async () => {
    vi.useFakeTimers();
    let cleaned = false;
    let settled = false;
    let child: AbortSignal | undefined;
    const work = withDeadline(async signal => {
      child = signal;
      try { await abortableDelay(60_000, signal); }
      finally {
        await abortableDelay(10);
        cleaned = true;
      }
    }, 100, "worker");
    const rejection = expect(work).rejects.toMatchObject({ name: "TimeoutError" });
    void work.catch(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(100);
    expect(child?.aborted).toBe(true);
    expect(settled).toBe(false);
    expect(cleaned).toBe(false);
    await vi.advanceTimersByTimeAsync(10);
    await rejection;
    expect(cleaned).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves caller reason, drops a late success and removes parent listener", async () => {
    vi.useFakeTimers();
    const parent = new AbortController();
    const remove = vi.spyOn(parent.signal, "removeEventListener");
    let resolve!: (value: string) => void;
    const pending = withDeadline(() => new Promise<string>(r => { resolve = r; }), 100, "worker", parent.signal);
    const reason = new DOMException("user cancelled", "AbortError");
    const rejection = expect(pending).rejects.toBe(reason);
    parent.abort(reason);
    resolve("late success");
    await rejection;
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels a pending reader and releases its lock", async () => {
    const parent = new AbortController();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const result = withStreamReader(body, parent.signal, reader => reader.read());
    const rejection = expect(result).rejects.toMatchObject({ name: "AbortError" });
    parent.abort();
    await rejection;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });
});
