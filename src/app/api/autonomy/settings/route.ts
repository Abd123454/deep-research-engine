import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireAuth, getUserId } from "@/lib/auth";
import { cancelAutonomyRuns, getAutonomySettings, updateAutonomySettings } from "@/lib/autonomy-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({ enabled: z.boolean().optional(), maxRunsPerDay: z.number().int().min(1).max(10).optional() }).strict();

export async function GET(req: NextRequest) {
  const authFail = requireAuth(req);
  if (authFail) return authFail;
  return NextResponse.json({ ok: true, settings: getAutonomySettings(getUserId(req)) });
}

export async function PATCH(req: NextRequest) {
  const authFail = requireAuth(req);
  if (authFail) return authFail;
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success || Object.keys(parsed.data || {}).length === 0) {
    return NextResponse.json({ ok: false, error: "Provide enabled and/or maxRunsPerDay." }, { status: 400 });
  }
  const userId = getUserId(req);
  const settings = updateAutonomySettings(userId, parsed.data);
  const cancellation = parsed.data.enabled === false ? cancelAutonomyRuns(userId) : { cancelledRuns: 0, jobIds: [] };
  return NextResponse.json({ ok: true, settings, cancelledRuns: cancellation.cancelledRuns });
}
