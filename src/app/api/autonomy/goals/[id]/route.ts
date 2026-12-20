import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireAuth, getUserId } from "@/lib/auth";
import { deleteAutonomyGoalAndCancel, updateAutonomyGoal } from "@/lib/autonomy-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({
  title: z.string().trim().min(3).max(120).optional(),
  instruction: z.string().trim().min(10).max(8000).optional(),
  intervalMinutes: z.number().int().min(60).max(10080).optional(),
  status: z.enum(["active", "paused", "completed"]).optional(),
}).strict();

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const authFail = requireAuth(req);
  if (authFail) return authFail;
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success || Object.keys(parsed.data || {}).length === 0) return NextResponse.json({ ok: false, error: "Provide a valid goal update." }, { status: 400 });
  const { id } = await params;
  const goal = updateAutonomyGoal(getUserId(req), id, parsed.data);
  return goal ? NextResponse.json({ ok: true, goal }) : NextResponse.json({ ok: false, error: "Goal not found." }, { status: 404 });
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const authFail = requireAuth(req);
  if (authFail) return authFail;
  const { id } = await params;
  const userId = getUserId(req);
  const result = deleteAutonomyGoalAndCancel(userId, id);
  return result.deleted
    ? NextResponse.json({ ok: true, id, cancelledRuns: result.cancelledRuns })
    : NextResponse.json({ ok: false, error: "Goal not found." }, { status: 404 });
}
