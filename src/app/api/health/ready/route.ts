import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { env } from "@/lib/env";
import { isResearchWorkerReady } from "@/lib/queue";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Check = "ready" | "not_ready" | "not_configured";

/**
 * Readiness for accepting requests that may create durable background work.
 * Redis is optional for the synchronous research mode. When Redis is configured,
 * a live worker heartbeat is required before this endpoint reports ready.
 */
export async function GET() {
  let database: Check = "ready";
  try {
    getDb().prepare("SELECT 1").get();
  } catch {
    database = "not_ready";
  }

  let worker: Check = "not_configured";
  if (env("REDIS_URL")) {
    try {
      worker = (await isResearchWorkerReady()) ? "ready" : "not_ready";
    } catch {
      worker = "not_ready";
    }
  }

  const ready = database === "ready" && worker !== "not_ready";
  return NextResponse.json(
    {
      status: ready ? "ready" : "not_ready",
      checks: { database, backgroundWorker: worker },
      timestamp: new Date().toISOString(),
    },
    {
      status: ready ? 200 : 503,
      headers: { "Cache-Control": "no-store" },
    },
  );
}
