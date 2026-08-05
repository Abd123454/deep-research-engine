// Global search endpoint — `GET /api/search?q=<query>`.
//
// Searches across conversations, memories, documents, and research jobs.
// Returns a unified result set ranked by relevance (substring match +
// recency). Used by the CommandPalette's "Search" mode.
//
// Result types:
//   - "conversation" — chat sessions (title + last message snippet)
//   - "memory" — long-term memories (content + type)
//   - "document" — uploaded documents (filename + first 150 chars)
//   - "research" — research jobs (query + status)
//
// The endpoint is intentionally simple — substring matching with a
// relevance boost for title matches and recent items. For semantic
// search, the memory-recall.ts module already does embedding-based
// cosine similarity; this endpoint is for keyword-based quick lookup.

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { requireAuth } from "@/lib/auth";
import { logger } from "@/lib/logger";

interface SearchResult {
  type: "conversation" | "memory" | "document" | "research";
  id: string;
  title: string;
  snippet: string;
  url: string;
  createdAt?: string;
  score: number;
}

export async function GET(req: NextRequest) {
  const authFail = requireAuth(req);
  if (authFail) return authFail;

  const { searchParams } = new URL(req.url);
  const q = searchParams.get("q")?.trim().toLowerCase();
  if (!q || q.length < 2) {
    return NextResponse.json({ ok: true, results: [] });
  }

  const results: SearchResult[] = [];
  const db = getDb();

  try {
    // 1. Search conversations (chat sessions)
    try {
      const rows = db
        .prepare(
          `SELECT id, type, title, summary, content, status, created_at
           FROM sessions
           WHERE LOWER(title) LIKE ? OR LOWER(summary) LIKE ? OR LOWER(content) LIKE ?
           ORDER BY created_at DESC
           LIMIT 20`
        )
        .all(`%${q}%`, `%${q}%`, `%${q}%`) as Array<{
        id: string; type: string; title: string; summary: string | null;
        content: string | null; status: string; created_at: string;
      }>;
      for (const row of rows) {
        const titleMatch = row.title.toLowerCase().includes(q);
        const snippet = (row.summary || row.content || "").slice(0, 150);
        results.push({
          type: "conversation",
          id: row.id,
          title: row.title || "Untitled",
          snippet,
          url: `/api/chat/conversations/${row.id}`,
          createdAt: row.created_at,
          score: titleMatch ? 100 : 50,
        });
      }
    } catch {
      // sessions table might not exist yet — skip
    }

    // 2. Search memories
    try {
      const rows = db
        .prepare(
          `SELECT id, type, content, created_at
           FROM long_term_memories
           WHERE LOWER(content) LIKE ?
           ORDER BY created_at DESC
           LIMIT 15`
        )
        .all(`%${q}%`) as Array<{
        id: string; type: string; content: string; created_at: string;
      }>;
      for (const row of rows) {
        results.push({
          type: "memory",
          id: row.id,
          title: `${row.type}: ${row.content.slice(0, 60)}`,
          snippet: row.content,
          url: `/api/memories/${row.id}`,
          createdAt: row.created_at,
          score: 80,
        });
      }
    } catch {
      // long_term_memories table might not exist — skip
    }

    // 3. Search documents
    try {
      const rows = db
        .prepare(
          `SELECT id, filename, content, created_at
           FROM documents
           WHERE LOWER(filename) LIKE ? OR LOWER(content) LIKE ?
           ORDER BY created_at DESC
           LIMIT 10`
        )
        .all(`%${q}%`, `%${q}%`) as Array<{
        id: string; filename: string; content: string | null; created_at: string;
      }>;
      for (const row of rows) {
        results.push({
          type: "document",
          id: row.id,
          title: row.filename,
          snippet: (row.content || "").slice(0, 150),
          url: `/api/documents/${row.id}`,
          createdAt: row.created_at,
          score: 70,
        });
      }
    } catch {
      // documents table might not exist — skip
    }

    // 4. Search research jobs
    try {
      const rows = db
        .prepare(
          `SELECT id, query, status, created_at
           FROM research_jobs
           WHERE LOWER(query) LIKE ?
           ORDER BY created_at DESC
           LIMIT 10`
        )
        .all(`%${q}%`) as Array<{
        id: string; query: string; status: string; created_at: string;
      }>;
      for (const row of rows) {
        results.push({
          type: "research",
          id: row.id,
          title: row.query,
          snippet: `Research · ${row.status}`,
          url: `/api/research/result/${row.id}`,
          createdAt: row.created_at,
          score: 60,
        });
      }
    } catch {
      // research_jobs table might not exist — skip
    }
  } catch (err) {
    logger.warn(
      { module: "search", err: err instanceof Error ? err.message : String(err) },
      "Search query failed"
    );
    return NextResponse.json(
      { ok: false, error: "Search failed", results: [] },
      { status: 500 }
    );
  }

  // Sort by score (desc), then by createdAt (desc) for ties.
  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (b.createdAt || "").localeCompare(a.createdAt || "");
  });

  return NextResponse.json({
    ok: true,
    query: q,
    results: results.slice(0, 30),
    total: results.length,
  });
}
