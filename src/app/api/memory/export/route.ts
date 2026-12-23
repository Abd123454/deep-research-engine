import { NextRequest, NextResponse } from "next/server";
import { getUserId, requireAuth } from "@/lib/auth";
import { logSensitiveAction } from "@/lib/audit";
import { listPersonalMemories } from "@/lib/memory-lifecycle";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(req: NextRequest) {
  const auth = requireAuth(req); if (auth) return auth;
  const owner = getUserId(req);
  logSensitiveAction("memory.export", owner, req, { phase: "initiated" });
  try {
    const memories = await listPersonalMemories(owner);
    logSensitiveAction("memory.export", owner, req, { phase: "completed", count: memories.length });
    return new NextResponse(JSON.stringify({ format: "quaesitor-memory-export", version: 2, exportedAt: new Date().toISOString(), userId: owner, memoryCount: memories.length, memories }, null, 2), { headers: { "Content-Type": "application/json; charset=utf-8", "Content-Disposition": 'attachment; filename="quaesitor-memory.json"', "Cache-Control": "no-store" } });
  } catch { return NextResponse.json({ ok: false, error: "Failed to export memory data." }, { status: 503 }); }
}
