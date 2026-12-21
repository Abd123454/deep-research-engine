// Memory worker — processes memory extraction jobs from the BullMQ queue.
//
// Ethical #4 — respects the user's opt-in consent gate. Jobs that arrive
// for users who haven't enabled memory extraction are silently dropped
// (the queue is fired from /api/chat before the consent check completes
// in some code paths; the worker is the final gate). The dropped job is
// logged so ops can spot misconfigured callers.

import { createMemoryWorker } from "../lib/queue";
import { extractAndStoreMemories, isMemoryExtractionEnabled } from "../lib/memory-extractor";
import { logger } from "../lib/logger";

export const memoryWorker = createMemoryWorker(async ({ userId, conversation, observedAt, sourceRef }) => {
  // Old queue entries cannot be verified against a deletion barrier.
  if (!observedAt || !sourceRef || !(await isMemoryExtractionEnabled(userId))) return;
  // Aggregate queued text is never interpreted as an explicit memory command.
  await extractAndStoreMemories(userId, conversation, sourceRef, observedAt);
});
memoryWorker?.on("failed", () => logger.warn("Memory job failed"));
