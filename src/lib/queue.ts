// BullMQ job queues — background processing for research, email, memory.
//
// Requires Redis (REDIS_URL env var). If Redis is not configured,
// the system falls back to synchronous processing.

import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";
import { logger } from "./logger";

const RESEARCH_WORKER_HEARTBEAT_PREFIX = "quaesitor:worker:research";
const RESEARCH_WORKER_HEARTBEAT_TTL_SECONDS = 15;
const AUTONOMY_QUEUE_NAME = "autonomy";

let connection: IORedis | null = null;

function getConnection(): IORedis | null {
  if (connection) return connection;
  if (!process.env.REDIS_URL) return null;
  try {
    connection = new IORedis(process.env.REDIS_URL, {
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
    });
    logger.info("Redis connected for BullMQ");
    return connection;
  } catch (err) {
    logger.error({ err }, "Failed to connect to Redis for BullMQ");
    return null;
  }
}

export function isQueueAvailable(): boolean {
  return getConnection() !== null;
}

/** Worker heartbeats let the API reject a queued job when no consumer exists. */
export async function markResearchWorkerReady(workerId: string): Promise<void> {
  const conn = getConnection();
  if (!conn) throw new Error("Redis is not configured for worker heartbeat");
  await conn.set(
    `${RESEARCH_WORKER_HEARTBEAT_PREFIX}:${workerId}`,
    "ready",
    "EX",
    RESEARCH_WORKER_HEARTBEAT_TTL_SECONDS
  );
}

export async function clearResearchWorkerReady(workerId: string): Promise<void> {
  const conn = getConnection();
  if (!conn) return;
  await conn.del(`${RESEARCH_WORKER_HEARTBEAT_PREFIX}:${workerId}`);
}

export async function isResearchWorkerReady(): Promise<boolean> {
  const conn = getConnection();
  if (!conn) return false;
  try {
    let cursor = "0";
    do {
      const [next, keys] = await conn.scan(
        cursor,
        "MATCH",
        `${RESEARCH_WORKER_HEARTBEAT_PREFIX}:*`,
        "COUNT",
        "20"
      );
      if (keys.length > 0) return true;
      cursor = next;
    } while (cursor !== "0");
    return false;
  } catch (err) {
    logger.warn(
      { module: "queue", err: err instanceof Error ? err.message : String(err) },
      "Worker readiness check failed"
    );
    return false;
  }
}

// ---------- Queues ----------

let researchQueue: Queue | null = null;
let emailQueue: Queue | null = null;
let memoryQueue: Queue | null = null;
let autonomyQueue: Queue | null = null;

function getResearchQueue(): Queue | null {
  if (!researchQueue) {
    const conn = getConnection();
    if (!conn) return null;
    // A-5: defaultJobOptions caps Redis growth — completed jobs are GC'd
    // after 100, failed jobs after 50. Per-job options in enqueueResearch()
    // match these defaults; the queue-level setting is defense-in-depth so
    // future enqueue helpers can't accidentally leave jobs hanging forever.
    researchQueue = new Queue("research", {
      connection: conn,
      defaultJobOptions: {
        removeOnComplete: 100,
        removeOnFail: 50,
      },
    });
  }
  return researchQueue;
}

function getEmailQueue(): Queue | null {
  if (!emailQueue) {
    const conn = getConnection();
    if (!conn) return null;
    emailQueue = new Queue("email", {
      connection: conn,
      defaultJobOptions: {
        removeOnComplete: 100,
        removeOnFail: 50,
      },
    });
  }
  return emailQueue;
}

function getMemoryQueue(): Queue | null {
  if (!memoryQueue) {
    const conn = getConnection();
    if (!conn) return null;
    memoryQueue = new Queue("memory", {
      connection: conn,
      defaultJobOptions: {
        removeOnComplete: 100,
        removeOnFail: 50,
      },
    });
  }
  return memoryQueue;
}

function getAutonomyQueue(): Queue | null {
  if (!autonomyQueue) {
    const conn = getConnection();
    if (!conn) return null;
    autonomyQueue = new Queue(AUTONOMY_QUEUE_NAME, {
      connection: conn,
      defaultJobOptions: { removeOnComplete: 100, removeOnFail: 50 },
    });
  }
  return autonomyQueue;
}

/** Register one repeatable pulse; BullMQ deduplicates its repeat key. */
export async function scheduleAutonomyPulses(): Promise<void> {
  const queue = getAutonomyQueue();
  if (!queue) throw new Error("Redis is required to schedule autonomy pulses");
  const configured = Number.parseInt(process.env.AUTONOMY_PULSE_INTERVAL_MS || "300000", 10);
  const every = Number.isFinite(configured) ? Math.max(60_000, Math.min(configured, 3_600_000)) : 300_000;
  await queue.add("pulse", {}, {
    jobId: "autonomy-pulse",
    repeat: { every },
    removeOnComplete: 100,
    removeOnFail: 50,
  });
}

// ---------- Enqueue helpers ----------

export async function enqueueResearch(
  jobId: string,
  query: string,
  userId: string
): Promise<void> {
  const queue = getResearchQueue();
  if (!queue) {
    logger.warn({ jobId }, "Redis not configured, research will run synchronously");
    return;
  }
  await queue.add(
    "research",
    { jobId, query, userId },
    {
      jobId,
      attempts: 3,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: 100,
      removeOnFail: 50,
    }
  );
  logger.info({ jobId, query: query.slice(0, 60) }, "Research job enqueued");
}

export async function enqueueEmail(
  to: string,
  template: string,
  props: Record<string, unknown>
): Promise<void> {
  const queue = getEmailQueue();
  if (!queue) return;
  await queue.add(
    "email",
    { to, template, props },
    {
      attempts: 3,
      backoff: { type: "exponential", delay: 10000 },
    }
  );
}

export async function enqueueMemoryExtraction(
  userId: string,
  conversation: string
): Promise<void> {
  const queue = getMemoryQueue();
  if (!queue) return;
  await queue.add("memory", { userId, conversation, observedAt: new Date().toISOString(), sourceRef: "queue:" + crypto.randomUUID() }, { attempts: 2, removeOnComplete: true, removeOnFail: true });
}

// ---------- Workers (for the worker process) ----------

export function createResearchWorker(
  processor: (job: { jobId: string; query: string; userId: string }) => Promise<void>
): Worker | null {
  const conn = getConnection();
  if (!conn) return null;
  // A-4: cap concurrency so a single worker process can't fan out unbounded
  // parallel LLM calls (which would burn through NVIDIA's per-key rate limit
  // and trigger 429s across all in-flight jobs). RESEARCH_CONCURRENCY lets
  // operators tune per deployment; default 3 matches the page-read concurrency.
  //
  // The limiter (5 jobs / 60s) is the NVIDIA rate-limit safety net — even if
  // concurrency is raised, the limiter keeps us under the provider's per-minute
  // request ceiling.
  return new Worker(
    "research",
    async (job) => {
      logger.info({ jobId: job.data.jobId, attempt: job.attemptsMade + 1 }, "Processing research job");
      await processor(job.data);
    },
    {
      connection: conn,
      concurrency: parseInt(process.env.RESEARCH_CONCURRENCY || "3", 10),
      limiter: {
        max: 5,
        duration: 60_000, // 5 jobs per minute (NVIDIA rate limit)
      },
    }
  );
}

export function createEmailWorker(
  processor: (job: { to: string; template: string; props: Record<string, unknown> }) => Promise<void>
): Worker | null {
  const conn = getConnection();
  if (!conn) return null;
  return new Worker("email", async (job) => processor(job.data), { connection: conn });
}

export function createMemoryWorker(
  processor: (job: { userId: string; conversation: string; observedAt?: string; sourceRef?: string }) => Promise<void>
): Worker | null {
  const conn = getConnection();
  if (!conn) return null;
  return new Worker("memory", async (job) => processor(job.data), { connection: conn });
}

export function createAutonomyWorker(processor: () => Promise<void>): Worker | null {
  const conn = getConnection();
  if (!conn) return null;
  return new Worker(AUTONOMY_QUEUE_NAME, async () => processor(), {
    connection: conn,
    concurrency: 1,
  });
}

// ---------- Cleanup ----------

export async function closeQueues(): Promise<void> {
  await researchQueue?.close();
  await emailQueue?.close();
  await memoryQueue?.close();
  await autonomyQueue?.close();
  await connection?.quit();
}

