import { NextRequest, NextResponse } from "next/server";
import { getDb, getPrismaDb, isPostgresAvailable } from "@/lib/db";
import { getUserId, requireAuth } from "@/lib/auth";
import { logSensitiveAction } from "@/lib/audit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Permanently remove one memory owned by the authenticated user. */
export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const authFailure = requireAuth(req);
  if (authFailure) return authFailure;

  const userId = getUserId(req);
  const { id } = await context.params;
  if (!id || id.length > 128) {
    return NextResponse.json({ ok: false, error: "Invalid memory id." }, { status: 400 });
  }

  let deleted = false;
  if (isPostgresAvailable()) {
    const prisma = await getPrismaDb();
    if (!prisma) {
      return NextResponse.json({ ok: false, error: "Memory storage unavailable." }, { status: 503 });
    }
    const result = await prisma.longTermMemory.deleteMany({ where: { id, userId } });
    deleted = result.count === 1;
  } else {
    const result = getDb()
      .prepare("DELETE FROM long_term_memories WHERE id = ? AND user_id = ?")
      .run(id, userId);
    deleted = result.changes === 1;
  }

  if (!deleted) {
    return NextResponse.json({ ok: false, error: "Memory not found." }, { status: 404 });
  }

  logSensitiveAction("memory.delete", userId, req, { memoryId: id });
  return NextResponse.json({ ok: true, deleted: true }, { headers: { "Cache-Control": "no-store" } });
}
