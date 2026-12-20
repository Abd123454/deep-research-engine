import { NextRequest, NextResponse } from "next/server";
import { getDb, getPrismaDb, isPostgresAvailable } from "@/lib/db";
import { getUserId, requireAuth } from "@/lib/auth";
import { logSensitiveAction } from "@/lib/audit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MEMORY_TYPES = new Set(["fact", "preference", "context"]);

export async function PATCH(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const authFailure = requireAuth(req);
  if (authFailure) return authFailure;
  const userId = getUserId(req);
  const { id } = await context.params;
  if (!id || id.length > 128) return NextResponse.json({ ok: false, error: "Invalid memory id." }, { status: 400 });

  let body: unknown;
  try { body = await req.json(); } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON body." }, { status: 400 });
  }
  const value = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const content = typeof value.content === "string" ? value.content.trim() : "";
  const type = value.type === undefined ? undefined : typeof value.type === "string" ? value.type : "";
  if (content.length < 6 || content.length > 500 || (type !== undefined && !MEMORY_TYPES.has(type))) {
    return NextResponse.json({ ok: false, error: "Memory type or content is invalid." }, { status: 400 });
  }

  try {
    let changed = 0;
    if (isPostgresAvailable()) {
      const prisma = await getPrismaDb();
      if (!prisma) return NextResponse.json({ ok: false, error: "Memory storage unavailable." }, { status: 503 });
      // Invalidate the old vector. Recall falls back to scoped text search for memories without one.
      changed = type === undefined
        ? Number(await prisma.$executeRaw`
            UPDATE long_term_memories SET content=${content}, confidence=1, embedding=NULL
            WHERE id=${id} AND user_id=${userId}
          `)
        : Number(await prisma.$executeRaw`
            UPDATE long_term_memories SET content=${content}, type=${type}, confidence=1, embedding=NULL
            WHERE id=${id} AND user_id=${userId}
          `);
    } else {
      const result = type === undefined
        ? getDb().prepare("UPDATE long_term_memories SET content=?, confidence=1 WHERE id=? AND user_id=?").run(content, id, userId)
        : getDb().prepare("UPDATE long_term_memories SET content=?, type=?, confidence=1 WHERE id=? AND user_id=?").run(content, type, id, userId);
      changed = result.changes;
    }
    if (changed !== 1) return NextResponse.json({ ok: false, error: "Memory not found." }, { status: 404 });
    logSensitiveAction("memory.update", userId, req, { memoryId: id });
    return NextResponse.json({ ok: true, updated: true }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ ok: false, error: "Memory storage unavailable." }, { status: 503 });
  }
}

export async function DELETE(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const authFailure = requireAuth(req);
  if (authFailure) return authFailure;

  const userId = getUserId(req);
  const { id } = await context.params;
  if (!id || id.length > 128) {
    return NextResponse.json({ ok: false, error: "Invalid memory id." }, { status: 400 });
  }

  try {
    let deleted = false;
    if (isPostgresAvailable()) {
      const prisma = await getPrismaDb();
      if (!prisma) return NextResponse.json({ ok: false, error: "Memory storage unavailable." }, { status: 503 });
      const result = await prisma.longTermMemory.deleteMany({ where: { id, userId } });
      deleted = result.count === 1;
    } else {
      const result = getDb()
        .prepare("DELETE FROM long_term_memories WHERE id = ? AND user_id = ?")
        .run(id, userId);
      deleted = result.changes === 1;
    }

    if (!deleted) return NextResponse.json({ ok: false, error: "Memory not found." }, { status: 404 });
    logSensitiveAction("memory.delete", userId, req, { memoryId: id });
    return NextResponse.json({ ok: true, deleted: true }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ ok: false, error: "Memory storage unavailable." }, { status: 503 });
  }
}
