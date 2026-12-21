import { createHmac, randomUUID } from "node:crypto";

export const memoryTypes = ["fact", "preference", "context", "entity", "event"] as const;
export type MemoryType = typeof memoryTypes[number];
export type SourceKind = "manual" | "explicit" | "inferred" | "correction" | "legacy";
export type Sensitivity = "personal" | "private";
export interface MemoryInput {
  type: MemoryType;
  content: string;
  confidence?: number;
  claimKey?: string | null;
  validUntil?: string | null;
  retentionDays?: number;
  sensitivity?: Sensitivity;
}
export interface MemoryRow {
  id: string; type: MemoryType; content: string; confidence: number;
  createdAt: string | Date; lastAccessed: string | Date | null; accessCount: number;
  sourceKind: SourceKind; sourceRef: string | null;
  observedAt: string | null; validUntil: string | null; retainUntil: string | null;
  sensitivity: Sensitivity; memoryStatus: "active" | "pending";
  claimKey: string | null; revision: number; updatedAt: string | null;
}
export class MemoryError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
export const normalize = (value: string) => value.normalize("NFKC").toLowerCase()
  .replace(/[\u064b-\u065f\u0670\u0640]/gu, "").replace(/[أإآ]/gu, "ا")
  .replace(/\s+/gu, " ").trim();
export const tokens = (value: string) => [...new Set(normalize(value).split(/[^\p{L}\p{N}]+/u).filter(t => t.length >= 2))].slice(0, 12);
export function requireOwner(owner: string | null): asserts owner is string {
  if (!owner || owner.startsWith("anon:")) throw new MemoryError(401, "Owner required.");
}
export const nowIso = () => new Date().toISOString();
export function fingerprint(owner: string, text: string) {
  const secret = process.env.MEMORY_TOMBSTONE_SECRET;
  if (!secret || secret.length < 32) throw new MemoryError(503, "Memory suppression key not configured.");
  return createHmac("sha256", secret).update(JSON.stringify([owner, normalize(text)])).digest("hex");
}
export function validateInput(input: unknown, now: string): MemoryInput {
  if (!input || typeof input !== "object") throw new MemoryError(400, "Invalid memory.");
  const i = input as Record<string, unknown>;
  const content = typeof i.content === "string" ? i.content.trim() : "";
  if (!memoryTypes.includes(i.type as MemoryType) || content.length < 6 || content.length > 500) throw new MemoryError(400, "Invalid memory type/content.");
  // Reject common credential formats. Not a comprehensive DLP detector.
  if (/(?:-----BEGIN .*PRIVATE KEY-----|\b(?:sk-[a-z0-9_-]{16,}|bearer\s+[a-z0-9._-]{12,}|(?:password|api[_ -]?key|access[_ -]?token)\s*[:=]|كلمة\s*المرور\s*[:=]))/iu.test(content)) throw new MemoryError(400, "Credentials cannot be stored.");
  const key = i.claimKey === null || i.claimKey === undefined ? null : typeof i.claimKey === "string" ? normalize(i.claimKey) : "";
  if (key !== null && (!key || key.length > 100 || !/^[\p{L}\p{N}_.:-]+$/u.test(key))) throw new MemoryError(400, "Invalid claim key.");
  let validUntil: string | null = null;
  if (i.validUntil !== null && i.validUntil !== undefined) {
    if (typeof i.validUntil !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(i.validUntil) || !Number.isFinite(Date.parse(i.validUntil))) throw new MemoryError(400, "Use UTC ISO validity.");
    validUntil = new Date(i.validUntil).toISOString();
    if (validUntil <= now) throw new MemoryError(400, "Validity must be in the future.");
  }
  if (i.retentionDays !== undefined && (typeof i.retentionDays !== "number" || !Number.isInteger(i.retentionDays) || i.retentionDays < 1 || i.retentionDays > 365)) throw new MemoryError(400, "Retention must be 1–365 days.");
  if (i.sensitivity !== undefined && i.sensitivity !== "personal" && i.sensitivity !== "private") throw new MemoryError(400, "Invalid sensitivity.");
  return { type: i.type as MemoryType, content, claimKey: key, validUntil, retentionDays: i.retentionDays as number | undefined, sensitivity: (i.sensitivity as Sensitivity | undefined) ?? "private" };
}
export function materialize(input: MemoryInput, sourceKind: SourceKind, now: string, sourceRef: string = randomUUID()) {
  const pending = sourceKind === "inferred" || sourceKind === "legacy";
  const defaultDays = pending ? 30 : input.type === "event" ? 30 : input.type === "context" ? 90 : 365;
  const retainUntil = new Date(Date.parse(now) + (input.retentionDays ?? defaultDays) * 86_400_000).toISOString();
  const validUntil = input.validUntil ?? (input.type === "event" || input.type === "context" ? retainUntil : null);
  if (validUntil && validUntil > retainUntil) throw new MemoryError(400, "Validity cannot exceed retention.");
  return {
    id: randomUUID(), ...input, confidence: pending ? Math.min(0.99, Math.max(0.7, input.confidence ?? 0.7)) : 1,
    sourceKind, sourceRef, observedAt: now, updatedAt: now, retainUntil, validUntil,
    memoryStatus: pending ? "pending" as const : "active" as const,
    revision: 1, createdAt: now, lastAccessed: null, accessCount: 0,
    claimKey: input.claimKey ?? null, sensitivity: input.sensitivity ?? "private" as const,
  };
}
export function current(row: MemoryRow, now: string) {
  return row.memoryStatus === "active" && !!row.retainUntil && row.retainUntil > now
    && (!row.validUntil || row.validUntil > now);
}
export function conflicted(rows: MemoryRow[], now: string) {
  const groups = new Map<string, Set<string>>();
  for (const row of rows) if (current(row, now) && row.claimKey) {
    if (!groups.has(row.claimKey)) groups.set(row.claimKey, new Set());
    groups.get(row.claimKey)!.add(normalize(row.content));
  }
  return new Set([...groups].filter(([, values]) => values.size > 1).map(([key]) => key));
}
export function available(rows: MemoryRow[], now: string) {
  const conflicts = conflicted(rows, now);
  return rows.filter(r => current(r, now) && (!r.claimKey || !conflicts.has(r.claimKey)));
}
