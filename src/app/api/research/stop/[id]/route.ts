// POST /api/research/stop/[id]
// Cancel a running job — real cancellation via AbortController.
//
// Two things happen:
//   1. job.abortController.abort() — cancels all in-flight fetch() calls
//      (search, page reads) immediately. They throw AbortError.
//   2. Persist cancellation in shared SQLite so a separate BullMQ worker
//      observes it and aborts its active fetches through the job controller.

import { NextRequest, NextResponse } from "next/server";
import { getJob, requestJobCancellation } from "@/lib/research-store";
import { requireAuth, getUserId } from "@/lib/auth";
import { logSensitiveAction } from "@/lib/audit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authFail = requireAuth(req);
  if (authFail) return authFail;

  const userId = getUserId(req);
  const { id } = await params;
  // SENSITIVE ACTION: research stop cancels a running pipeline.
  logSensitiveAction("research.stop", userId, req, { jobId: id });

  const job = getJob(id, userId);

  if (!job) {
    return NextResponse.json(
      { ok: false, error: "Job not found." },
      { status: 404 }
    );
  }

  // Ownership check: only the user who STARTED the job may cancel it.
  // Without this, any authenticated user could cancel any other user's
  // research job (denial-of-service) by guessing/enumerating job IDs.
  // `job.userId` defaults to "default" for legacy/basic-auth deployments
  // (see research-store.ts: createJob + recordToJob) — in single-tenant
  // mode every user resolves to "default", so this check is a no-op there.
  // In multi-tenant NextAuth deployments, the userId is the NextAuth user
  // id and the check correctly isolates per-user jobs.
  if (job.userId && job.userId !== userId) return NextResponse.json({ ok: false, error: "Not authorized to cancel this job." }, { status: 403 });

  // 1. Abort all in-flight HTTP requests (real cancellation).
  requestJobCancellation(job);
  job.status = "failed";
  job.finishedAt = Date.now();
  job.updatedAt = Date.now();

  // Persist the cancellation so it survives server restarts.
  return NextResponse.json({ ok: true, id, status: "failed" });
}

