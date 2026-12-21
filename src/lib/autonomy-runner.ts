import { createJob, getJob, requestJobCancellation } from "./research-store";
import { resolveConfig } from "./research-engine";
import { enqueueResearch, isQueueAvailable } from "./queue";
import { claimDueAutonomyRuns, failAutonomyRun, linkAutonomyResearch } from "./autonomy-store";
import { logger } from "./logger";
import { sanitizeError } from "./sanitize-error";
import { processCalendarReminders } from "./proactive-reminders";
import { pollCalendarReadConnectors } from "./calendar-connectors";

/** Turn due user goals into ordinary, auditable research jobs. */
export async function runAutonomyPulse(): Promise<void> {
  if (!isQueueAvailable()) throw new Error("Autonomy requires Redis and the BullMQ research worker");
  // The first personal action is local and idempotent. It runs in the same
  // background pulse, without opening chat or calling an external provider.
  await pollCalendarReadConnectors();
  processCalendarReminders();
  const due = claimDueAutonomyRuns();
  for (const item of due) {
    let createdJobId: string | undefined;
    try {
      const query = `Goal: ${item.goal.title}\n\nResearch instruction: ${item.goal.instruction}\n\nProduce a concise, source-backed progress update with practical next steps.`;
      const config = resolveConfig(query, { depth: "standard" });
      const job = createJob(query, config, undefined, item.userId);
      createdJobId = job.id;
      if (!linkAutonomyResearch(item.runId, job.id)) {
        requestJobCancellation(job, "Autonomy run was stopped before dispatch");
        continue;
      }
      await enqueueResearch(job.id, query, item.userId);
      logger.info({ userId: item.userId, goalId: item.goal.id, runId: item.runId, jobId: job.id }, "Autonomy goal dispatched to research queue");
    } catch (err) {
      const message = sanitizeError(err);
      if (createdJobId) {
        const job = getJob(createdJobId, item.userId);
        if (job && !job.cancelled) requestJobCancellation(job, "Autonomy dispatch failed");
      }
      failAutonomyRun(item.runId, message);
      logger.error({ userId: item.userId, goalId: item.goal.id, runId: item.runId, err: message }, "Autonomy goal dispatch failed");
    }
  }
}
