// Research worker — processes research jobs from the BullMQ queue.
// Runs in a separate process (worker.ts) to avoid blocking the web server.

import { createResearchWorker } from "../lib/queue";
import { runResearch } from "../lib/research-engine";
import { getJob } from "../lib/research-store";
import { logger } from "../lib/logger";
import { trackEvent } from "../lib/analytics";

export const researchWorker = createResearchWorker(async (data) => {
  const { jobId, query, userId } = data;
  logger.info({ jobId, query: query.slice(0, 80) }, "Research worker processing job");

  const job = getJob(jobId, userId);
  if (!job) throw new Error(`Persisted research job not found or owner mismatch: ${jobId}`);
  if (job.cancelled) return;

  try {
    await runResearch(jobId);
    logger.info({ jobId }, "Research worker completed job");
  } catch (err) {
    logger.error({ err, jobId }, "Research worker failed");
    throw err; // BullMQ will retry
  }
});

if (researchWorker) {
  researchWorker.on("completed", (job) => {
    const result = getJob(job.data.jobId, job.data.userId);
    if (result?.status === "completed") {
      logger.info({ jobId: job.data.jobId }, "Research job completed");
      trackEvent(job.data.userId, "research_completed", { jobId: job.data.jobId });
    } else {
      logger.warn({ jobId: job.data.jobId, status: result?.status, error: result?.error }, "Research worker ended without a completed report");
    }
  });
  researchWorker.on("failed", (job, err) => {
    logger.error({ err, jobId: job?.data.jobId }, "Research job failed");
  });
}

