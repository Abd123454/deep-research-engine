import { NextRequest, NextResponse } from "next/server";
import { getUserId, requireAuth } from "@/lib/auth";
import { logSensitiveAction } from "@/lib/audit";
import { eraseAllPersonalMemories, listPersonalMemories, writePersonalMemories } from "@/lib/memory-lifecycle";
import { MemoryError, validateInput, nowIso } from "@/lib/memory-lifecycle-core";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };
function failure(err: unknown) {
  return NextResponse.json({ ok: false, error: err instanceof MemoryError ? err.message : "Memory storage unavailable." }, { status: err instanceof MemoryError ? err.status : 503, headers });
}
export async function GET(req: NextRequest) {
  const auth = requireAuth(req); if (auth) return auth;
  try { return NextResponse.json({ ok: true, memories: await listPersonalMemories(getUserId(req)) }, { headers }); }
  catch (err) { return failure(err); }
}
export async function POST(req: NextRequest) {
  const auth = requireAuth(req); if (auth) return auth;
  try {
    const body = await req.json().catch(() => { throw new MemoryError(400, "Invalid JSON."); });
    const batch = Array.isArray(body?.memories);
    const raw = batch ? body.memories : [body];
    if (!raw.length || raw.length > 20) throw new MemoryError(400, "Provide 1–20 memories.");
    const items = raw.map((item: unknown) => validateInput(item, nowIso()));
    const userId = getUserId(req);
    const result = await writePersonalMemories(userId, items, "manual");
    if (result.stored) logSensitiveAction("memory.create", userId, req, { count: result.stored });
    return NextResponse.json(batch ? { ok: true, stored: result.stored, memories: result.memories } : { ok: true, memory: result.memories[0] }, { status: result.stored ? 201 : 200, headers });
  } catch (err) { return failure(err); }
}
export async function DELETE(req: NextRequest) {
  const auth = requireAuth(req); if (auth) return auth;
  try {
    const body = await req.json().catch(() => null);
    if (body?.confirm !== "ERASE_PERSONAL_MEMORY") throw new MemoryError(400, "Explicit confirmation required.");
    const userId = getUserId(req), count = await eraseAllPersonalMemories(userId);
    logSensitiveAction("memory.delete", userId, req, { count });
    return NextResponse.json({ ok: true, deleted: count, scope: "active memory storage" }, { headers });
  } catch (err) { return failure(err); }
}
