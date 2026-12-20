import { createAutonomyWorker } from "../lib/queue";
import { runAutonomyPulse } from "../lib/autonomy-runner";
import { logger } from "../lib/logger";
import { sanitizeError } from "../lib/sanitize-error";

export const autonomyWorker = createAutonomyWorker(async () => {
  await runAutonomyPulse();
});

if (autonomyWorker) {
  autonomyWorker.on("completed", (job) => logger.info({ jobId: job.id }, "Autonomy pulse completed"));
  autonomyWorker.on("failed", (job, err) => logger.error({ jobId: job?.id, err: sanitizeError(err) }, "Autonomy pulse failed"));
}
