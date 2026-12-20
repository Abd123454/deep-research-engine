// Worker process entry point — starts all BullMQ workers.
// Run with: bun run worker
// This process runs separately from the Next.js web server.

import { researchWorker } from "./src/workers/research-worker";
import { emailWorker } from "./src/workers/email-worker";
import { memoryWorker } from "./src/workers/memory-worker";
import {
  clearResearchWorkerReady,
  closeQueues,
  markResearchWorkerReady,
} from "./src/lib/queue";
import { logger } from "./src/lib/logger";

logger.info("Starting BullMQ workers...");

if (!researchWorker && !emailWorker && !memoryWorker) {
  logger.error("No workers created — Redis is unavailable or not configured.");
  process.exit(1);
}

const workerId = `${process.env.HOSTNAME || "worker"}:${process.pid}`;
let heartbeat: ReturnType<typeof setInterval> | undefined;
let stopping = false;

try {
  await Promise.all(
    [researchWorker, emailWorker, memoryWorker]
      .filter((worker): worker is NonNullable<typeof worker> => worker !== null)
      .map((worker) => worker.waitUntilReady())
  );
  if (researchWorker) {
    await markResearchWorkerReady(workerId);
    heartbeat = setInterval(() => {
      void markResearchWorkerReady(workerId).catch((err: unknown) => {
        logger.error({ err, workerId }, "Research worker heartbeat failed");
      });
    }, 5_000);
  }
} catch (err) {
  logger.error({ err }, "BullMQ workers failed to become ready");
  process.exit(1);
}

// Graceful shutdown
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, "Shutting down workers...");
  if (heartbeat) clearInterval(heartbeat);
  try {
    if (researchWorker) await clearResearchWorkerReady(workerId);
    await Promise.all([
      researchWorker?.close(),
      emailWorker?.close(),
      memoryWorker?.close(),
    ]);
    await closeQueues();
  } catch (err) {
    logger.error({ err }, "Worker shutdown did not finish cleanly");
    process.exitCode = 1;
  }
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

logger.info("Workers running. Press Ctrl+C to stop.");

