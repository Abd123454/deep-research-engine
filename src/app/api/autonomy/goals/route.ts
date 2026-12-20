import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireAuth, getUserId } from "@/lib/auth";
import { createAutonomyGoal, listAutonomyGoals } from "@/lib/autonomy-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({
  title: z.string().trim().min(3).max(120),
  instruction: z.string().trim().min(10).max(8000),
  intervalMinutes: z.number().int().min(60).max(10080).default(1440),
}).strict();

export async function GET(req: NextRequest) {
  const authFail = requireAuth(req);
  if (authFail) return authFail;
  return NextResponse.json({ ok: true, goals: listAutonomyGoals(getUserId(req)) });
}

export async function POST(req: NextRequest) {
  const authFail = requireAuth(req);
  if (authFail) return authFail;
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ ok: false, error: parsed.error.issues[0]?.message || "Invalid goal." }, { status: 400 });
  const userId = getUserId(req);
  const goal = createAutonomyGoal(userId, parsed.data.title, parsed.data.instruction, parsed.data.intervalMinutes);
  return NextResponse.json({ ok: true, goal }, { status: 201 });
}
