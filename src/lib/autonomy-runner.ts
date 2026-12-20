import { createJob } from "./research-store";
import { resolveConfig } from "./research-engine";
import { enqueueResearch, isQueueAvailable } from "./queue";
import { claimDueAutonomyRuns, failAutonomyRun, linkAutonomyResearch } from "./autonomy-store";
import { logger } from "./logger";

/** Turn due user goals into ordinary, auditable research jobs. */
export async function runAutonomyPulse(): Promise<void> {
  if (!isQueueAvailable()) throw new Error("Autonomy requires Redis and the BullMQ research worker");
  const due = claimDueAutonomyRuns();
  for (const item of due) {
    try {
      const query = `Goal: ${item.goal.title}\n\nResearch instruction: ${item.goal.instruction}\n\nProduce a concise, source-backed progress update with practical next steps.`;
      const config = resolveConfig(query, { depth: "standard" });
      const job = createJob(query, config, undefined, item.userId);
      linkAutonomyResearch(item.runId, job.id);
      await enqueueResearch(job.id, query, item.userId);
      logger.info({ userId: item.userId, goalId: item.goal.id, runId: item.runId, jobId: job.id }, "Autonomy goal dispatched to research queue");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failAutonomyRun(item.runId, message);
      logger.error({ userId: item.userId, goalId: item.goal.id, runId: item.runId, err: message }, "Autonomy goal dispatch failed");
    }
  }
}
