// abort-utils — shared cancellation helper.
//
// Combines an optional user-provided abort signal (e.g. from a research job
// or HTTP request) with a timeout signal. If either fires, the fetch is
// aborted. Extracted here so that page-reader and retriever do not duplicate
// the same logic.

/**
 * Combine a user-provided AbortSignal with a timeout.
 *
 * - If no user signal is given, returns a fresh timeout-only signal.
 * - If the user signal is already aborted, returns it as-is (fast-fail).
 * - If `AbortSignal.any` is available (Node 20+), returns a combined signal
 *   that fires when either the user signal or the timeout fires.
 * - For runtimes without AbortSignal.any, forward either signal manually.
 */
export function withAbortSignal(
  userSignal: AbortSignal | undefined,
  timeoutMs: number
): AbortSignal | undefined {
  if (!userSignal) return AbortSignal.timeout(timeoutMs);
  if (userSignal.aborted) return userSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([userSignal, AbortSignal.timeout(timeoutMs)]);
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const controller = new AbortController();
  const cleanup = () => {
    userSignal.removeEventListener("abort", fromUser);
    timeout.removeEventListener("abort", fromTimeout);
  };
  const fromUser = () => { cleanup(); controller.abort(userSignal.reason); };
  const fromTimeout = () => { cleanup(); controller.abort(timeout.reason); };
  userSignal.addEventListener("abort", fromUser, { once: true });
  timeout.addEventListener("abort", fromTimeout, { once: true });
  return controller.signal;
}

/** A cancellation scope owns its timer and the parent listener. */
export function createAbortScope(parent?: AbortSignal, ms?: number, label = "Operation") {
  const controller = new AbortController();
  const forward = () => controller.abort(parent?.reason);
  if (parent?.aborted) forward();
  else parent?.addEventListener("abort", forward, { once: true });
  const timer = ms === undefined ? undefined : setTimeout(() => {
    controller.abort(new DOMException(`${label} timed out after ${ms / 1000}s`, "TimeoutError"));
  }, ms);
  const clearDeadline = () => { if (timer !== undefined) clearTimeout(timer); };
  return {
    signal: controller.signal,
    abort: (reason?: unknown) => controller.abort(reason),
    clearDeadline,
    dispose() {
      clearDeadline();
      parent?.removeEventListener("abort", forward);
    },
  };
}

/** Do not release the caller's concurrency slot until cleanup has settled. */
export async function withDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  ms: number,
  label: string,
  parent?: AbortSignal,
): Promise<T> {
  const scope = createAbortScope(parent, ms, label);
  try {
    scope.signal.throwIfAborted();
    const result = await work(scope.signal);
    scope.signal.throwIfAborted();
    return result;
  } catch (err) {
    // A failed cleanup must never be masked by ordinary cancellation.
    if (err instanceof CleanupUncertainError) throw err;
    scope.signal.throwIfAborted();
    throw err;
  } finally {
    scope.dispose();
  }
}

export class CleanupUncertainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CleanupUncertainError";
  }
}

export async function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
  signal?.throwIfAborted();
}

/** Cancel a pending read as well as the HTTP request; always unlock the body. */
export async function withStreamReader<T>(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  consume: (reader: ReadableStreamDefaultReader<Uint8Array>) => Promise<T>,
): Promise<T> {
  const reader = body.getReader();
  let cancelled: Promise<void> | undefined;
  const cancel = () => (cancelled ??= reader.cancel(signal?.reason));
  const abort = () => { void cancel().catch(() => {}); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    const result = await consume(reader);
    signal?.throwIfAborted();
    return result;
  } finally {
    signal?.removeEventListener("abort", abort);
    try { await cancel(); } catch { /* fetch may already be aborted */ }
    finally { reader.releaseLock(); }
  }
}

