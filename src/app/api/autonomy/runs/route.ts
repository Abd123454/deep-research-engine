import { NextRequest, NextResponse } from "next/server";
import { requireAuth, getUserId } from "@/lib/auth";
import { listAutonomyRuns } from "@/lib/autonomy-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const authFail = requireAuth(req);
  if (authFail) return authFail;
  const requested = Number.parseInt(req.nextUrl.searchParams.get("limit") || "30", 10);
  const limit = Number.isFinite(requested) ? Math.max(1, Math.min(requested, 100)) : 30;
  return NextResponse.json({ ok: true, runs: listAutonomyRuns(getUserId(req), limit) });
}
