import { NextRequest, NextResponse } from "next/server";
import { getUserId, requireAuth } from "@/lib/auth";
import { logSensitiveAction } from "@/lib/audit";
import { correctPersonalMemory, erasePersonalMemory } from "@/lib/memory-lifecycle";
import { MemoryError } from "@/lib/memory-lifecycle-core";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };
type Context = { params: Promise<{ id: string }> };
function fail(err: unknown) {
  return NextResponse.json({ ok: false, error: err instanceof MemoryError ? err.message : "Memory storage unavailable." }, { status: err instanceof MemoryError ? err.status : 503, headers });
}
export async function PATCH(req: NextRequest, context: Context) {
  const auth = requireAuth(req); if (auth) return auth;
  try {
    const { id } = await context.params;
    if (!id || id.length > 128) throw new MemoryError(400, "Invalid id.");
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new MemoryError(400, "Invalid JSON.");
    const owner = getUserId(req);
    const result = await correctPersonalMemory(owner, id, body);
    logSensitiveAction("memory.update", owner, req, { memoryId: id, revision: result.revision });
    return NextResponse.json({ ok: true, ...result }, { headers });
  } catch (err) { return fail(err); }
}
export async function DELETE(req: NextRequest, context: Context) {
  const auth = requireAuth(req); if (auth) return auth;
  try {
    const { id } = await context.params;
    if (!id || id.length > 128) throw new MemoryError(400, "Invalid id.");
    const owner = getUserId(req);
    if (!(await erasePersonalMemory(owner, id))) throw new MemoryError(404, "Memory not found.");
    logSensitiveAction("memory.delete", owner, req, { memoryId: id });
    return NextResponse.json({ ok: true, deleted: true, scope: "active memory storage" }, { headers });
  } catch (err) { return fail(err); }
}
