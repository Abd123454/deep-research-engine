import { NextRequest, NextResponse } from "next/server";
import { getUserId, requireAuth } from "@/lib/auth";
import { logSensitiveAction } from "@/lib/audit";
import { getMemories, storeMemories } from "@/lib/memory-extractor";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MEMORY_TYPES = new Set(["fact", "preference", "context"]);

export async function GET(req: NextRequest) {
  const authFailure = requireAuth(req);
  if (authFailure) return authFailure;

  const memories = await getMemories(getUserId(req));
  return NextResponse.json({ ok: true, memories }, { headers: { "Cache-Control": "no-store" } });
}

/** Explicit user action is one-memory consent; extraction stays independently opt-in. */
export async function POST(req: NextRequest) {
  const authFailure = requireAuth(req);
  if (authFailure) return authFailure;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON body." }, { status: 400 });
  }
  if (!body || typeof body !== "object") {
    return NextResponse.json({ ok: false, error: "Invalid memory." }, { status: 400 });
  }

  const value = body as Record<string, unknown>;
  const manualSingle = !Array.isArray(value.memories);
  const rawItems = manualSingle ? [value] : value.memories as unknown[];
  if (rawItems.length === 0 || rawItems.length > 20) {
    return NextResponse.json({ ok: false, error: "Provide between 1 and 20 memories." }, { status: 400 });
  }
  const items = rawItems.map((raw) => {
    const item = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    return {
      type: typeof item.type === "string" ? item.type : "",
      content: typeof item.content === "string" ? item.content.trim() : "",
    };
  });
  if (items.some(({ type, content }) => !MEMORY_TYPES.has(type) || content.length < 6 || content.length > 500)) {
    return NextResponse.json(
      { ok: false, error: "Memory type or content is invalid." },
      { status: 400 },
    );
  }

  const userId = getUserId(req);
  try {
    const stored = await storeMemories(userId, items.map((item) => ({
      type: item.type as "fact" | "preference" | "context",
      content: item.content,
      confidence: 1,
    })));
    const allMemories = await getMemories(userId);
    const memory = manualSingle
      ? allMemories.find((item) => item.content === items[0]?.content && item.type === items[0]?.type)
      : undefined;
    if (manualSingle && !memory) {
      return NextResponse.json({ ok: false, error: "Memory storage unavailable." }, { status: 503 });
    }
    if (stored > 0) logSensitiveAction("memory.create", userId, req, { count: stored });
    return NextResponse.json(
      manualSingle ? { ok: true, memory } : { ok: true, stored },
      { status: manualSingle && stored > 0 ? 201 : 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return NextResponse.json({ ok: false, error: "Memory storage unavailable." }, { status: 503 });
  }
}
