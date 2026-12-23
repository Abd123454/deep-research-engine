// Worker process entry point — starts all BullMQ workers.
// Run with: bun run worker
// This process runs separately from the Next.js web server.

import { researchWorker } from "./src/workers/research-worker";
import { emailWorker } from "./src/workers/email-worker";
import { memoryWorker } from "./src/workers/memory-worker";
import { autonomyWorker } from "./src/workers/autonomy-worker";
import {
  clearResearchWorkerReady,
  closeQueues,
  markResearchWorkerReady,
  scheduleAutonomyPulses,
} from "./src/lib/queue";
import { sweepExpiredPersonalMemories } from "./src/lib/memory-lifecycle";
import { logger } from "./src/lib/logger";

logger.info("Starting BullMQ workers...");

if (!researchWorker && !emailWorker && !memoryWorker && !autonomyWorker) {
  logger.error("No workers created — Redis is unavailable or not configured.");
  process.exit(1);
}

const workerId = `${process.env.HOSTNAME || "worker"}:${process.pid}`;
let heartbeat: ReturnType<typeof setInterval> | undefined;
let stopping = false;
let memorySweep: Promise<void> | undefined;
const sweep = () => {
  if (!memorySweep) memorySweep = sweepExpiredPersonalMemories().catch(() => {
    logger.warn("Personal memory retention sweep failed");
  }).finally(() => { memorySweep = undefined; });
};
const retentionTimer = setInterval(sweep, 60_000);
sweep();

try {
  await Promise.all(
    [researchWorker, emailWorker, memoryWorker, autonomyWorker]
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
  if (autonomyWorker) await scheduleAutonomyPulses();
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
  clearInterval(retentionTimer);
  await memorySweep;
  try {
    if (researchWorker) await clearResearchWorkerReady(workerId);
    await Promise.all([
      researchWorker?.close(),
      emailWorker?.close(),
      memoryWorker?.close(),
      autonomyWorker?.close(),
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

