import { NextRequest, NextResponse } from "next/server";
import { getUserId, requireAuth } from "@/lib/auth";
import { listInternalReminders } from "@/lib/proactive-reminders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const authFail = requireAuth(req);
  if (authFail) return authFail;
  const reminders = listInternalReminders(getUserId(req)).map(row => ({
    id: row.id, title: row.title, starts_at: row.starts_at,
    remind_at: row.remind_at, status: row.status,
  }));
  return NextResponse.json({ ok: true, reminders }, { headers: { "Cache-Control": "private, no-store" } });
}
