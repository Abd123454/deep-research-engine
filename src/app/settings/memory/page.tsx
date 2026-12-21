"use client";

import * as React from "react";
import { Brain, Trash2, Plus, Download, Shield } from "lucide-react";

interface Memory {
  id: string;
  type: string;
  content: string;
  confidence: number;
  createdAt: string;
  lastAccessed: string | null;
  accessCount: number;
  revision: number;
  sourceKind: string;
  sourceRef: string | null;
  observedAt: string | null;
  validUntil: string | null;
  retainUntil: string | null;
  sensitivity: "personal" | "private";
  status: string;
  claimKey: string | null;
}

export default function MemoryPage() {
  const [memories, setMemories] = React.useState<Memory[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [claimKey, setClaimKey] = React.useState("");
  const [sensitivity, setSensitivity] = React.useState<"private" | "personal">("private");
  const [retentionDays, setRetentionDays] = React.useState(90);
  const [validity, setValidity] = React.useState("");
  const [showAdd, setShowAdd] = React.useState(false);
  const [newType, setNewType] = React.useState("fact");
  const [newContent, setNewContent] = React.useState("");
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [editContent, setEditContent] = React.useState("");

  // ---------- Memory extraction consent (Ethical #4) ----------
  // Opt-in toggle. Default state is OFF — Quaesitor will NOT auto-extract
  // memories from conversations until the user explicitly turns this on.
  // Toggling calls POST /api/preferences/memory, which writes to the
  // user_preferences.memory_consent column AND logs to the audit trail
  // (GDPR Art. 7 — demonstrable consent).
  const [memoryEnabled, setMemoryEnabled] = React.useState(false);
  const [memoryLoading, setMemoryLoading] = React.useState(true);
  const [memorySaving, setMemorySaving] = React.useState(false);
  const [memoryError, setMemoryError] = React.useState<string | null>(null);

  React.useEffect(() => {
    fetch("/api/preferences/memory")
      .then((r) => r.json())
      .then((data) => {
        if (typeof data?.enabled === "boolean") {
          setMemoryEnabled(data.enabled);
        }
      })
      .catch(() => {
        // Non-fatal — default to OFF (opt-in).
      })
      .finally(() => setMemoryLoading(false));
  }, []);

  async function toggleMemory(next: boolean) {
    setMemorySaving(true);
    setMemoryError(null);
    try {
      const res = await fetch("/api/preferences/memory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: next }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setMemoryError(data?.error || "Failed to update memory consent.");
        return;
      }
      setMemoryEnabled(next);
    } catch {
      setMemoryError("Failed to update memory consent. Please try again.");
    } finally {
      setMemorySaving(false);
    }
  }

  async function refresh() {
    try {
      const res = await fetch("/api/memories", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setMemories(data.memories || []);
    } catch { setMemoryError("تعذر تحميل الذاكرة."); }
    finally { setLoading(false); }
  }
  React.useEffect(() => { void refresh(); }, []);
  async function mutate(url: string, method: string, body?: unknown) {
    setMemoryError(null);
    try {
      const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Memory operation failed.");
      await refresh();
      return true;
    } catch (err) { setMemoryError(err instanceof Error ? err.message : "Memory operation failed."); return false; }
  }
  async function addMemory() {
    if (!newContent.trim()) return;
    if (await mutate("/api/memories", "POST", { type: newType, content: newContent, claimKey: claimKey || null, sensitivity, retentionDays, validUntil: validity ? new Date(validity).toISOString() : null })) {
      setNewContent(""); setShowAdd(false); setClaimKey(""); setValidity("");
    }
  }
  async function deleteMemory(id: string) {
    if (window.confirm("حذف هذه الذاكرة من التخزين النشط؟")) await mutate(`/api/memories/${id}`, "DELETE");
  }
  async function saveEdit(id: string, resolveConflict = false) {
    const memory = memories.find(m => m.id === id);
    if (!memory) return;
    if (resolveConflict && !window.confirm("اعتماد هذه الحقيقة وحذف الذكريات الأخرى لنفس مفتاح التعارض؟")) return;
    if (await mutate(`/api/memories/${id}`, "PATCH", { content: editingId === id ? editContent : memory.content, revision: memory.revision, claimKey: editingId === id ? claimKey || null : memory.claimKey, sensitivity: editingId === id ? sensitivity : memory.sensitivity, resolveConflict })) setEditingId(null);
  }
  async function eraseAll() {
    if (window.confirm("حذف كل الذكريات النشطة؟ لا يشمل هذا المحادثات والنسخ الاحتياطية.")) await mutate("/api/memories", "DELETE", { confirm: "ERASE_PERSONAL_MEMORY" });
  }
  function exportMemories() { window.location.assign("/api/memory/export"); }

  if (loading) {
    return <div className="flex items-center justify-center min-h-screen font-body text-lg text-[#6b6358]">Loading...</div>;
  }

  return (
    <div className="min-h-screen bg-[#f4f1ea] dark:bg-[#2b2a27]">
      <div className="max-w-3xl mx-auto px-6 py-16">
        <div className="flex items-center justify-between mb-8">
          <div>
            <h1 className="font-body text-3xl font-normal text-[#2a2620] dark:text-[#e8e3d8] mb-1">Memory</h1>
            <p className="font-ui text-sm text-[#6b6358]">What Quaesitor remembers across conversations</p>
          </div>
          <div className="flex items-center gap-2">
            <button onClick={exportMemories} className="flex items-center gap-1.5 border border-[#6b6358] text-[#2a2620] dark:text-[#e8e3d8] rounded-lg px-3 py-2 font-ui text-sm hover:bg-[#e0d9c8] dark:hover:bg-[#322e28] transition-colors">
              <Download className="h-4 w-4" /> Export
            </button>
            <button onClick={() => setShowAdd(!showAdd)} className="flex items-center gap-1.5 bg-[#b5673a] text-[#faf8f3] rounded-lg px-3 py-2 font-ui text-sm font-medium hover:bg-[#8b4513] transition-colors">
              <Plus className="h-4 w-4" /> Add
            </button>
          </div>
        </div>

        {/* ---------- Memory extraction consent toggle (Ethical #4) ----------
            Opt-in. Default OFF. Calls POST /api/preferences/memory to flip
            the user_preferences.memory_consent flag, which the chat /
            agent / extract routes consult via isMemoryExtractionEnabled. */}
        <section
          aria-labelledby="memory-extraction-label"
          className="mb-8 bg-[#faf8f3] dark:bg-[#252220] border border-[#d9d4c7] dark:border-[#3d3830] rounded-3xl p-6"
        >
          <div className="flex items-start justify-between gap-4">
            <div className="flex items-start gap-3 min-w-0">
              <div className="shrink-0 mt-0.5 h-9 w-9 rounded-xl bg-[#e0d9c8] dark:bg-[#322e28] flex items-center justify-center">
                <Shield className="h-4 w-4 text-[#8b4513] dark:text-[#d9d4c7]" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <h2 id="memory-extraction-label" className="font-ui text-base font-medium text-[#2a2620] dark:text-[#e8e3d8]">
                  Memory extraction
                </h2>
                <p className="font-body text-sm text-[#6b6358] mt-1 leading-relaxed">
                  When enabled, Quaesitor will automatically extract and store key facts from your conversations to provide personalized responses. You can delete all memories at any time. See{" "}
                  <a href="/privacy" className="text-[#8b4513] hover:underline" target="_blank" rel="noreferrer">Privacy Policy</a>.
                </p>
                {memoryError && (
                  <p role="alert" className="font-ui text-xs text-[#a33a3a] mt-2">{memoryError}</p>
                )}
                {memorySaving && (
                  <p className="font-ui text-xs text-[#6b6358] mt-2" aria-live="polite">Saving…</p>
                )}
              </div>
            </div>

            {/* Toggle switch — #8b4513 when ON, #d9d4c7 when OFF.
                The whole switch is a button for keyboard accessibility. */}
            <button
              type="button"
              role="switch"
              aria-checked={memoryEnabled}
              aria-labelledby="memory-extraction-label"
              disabled={memoryLoading || memorySaving}
              onClick={() => toggleMemory(!memoryEnabled)}
              className="relative shrink-0 inline-flex h-7 w-12 items-center rounded-full transition-colors duration-200 outline-none focus-visible:ring-2 focus-visible:ring-[#8b4513] focus-visible:ring-offset-2 focus-visible:ring-offset-[#faf8f3] dark:focus-visible:ring-offset-[#252220] disabled:opacity-50 disabled:cursor-not-allowed"
              style={{ backgroundColor: memoryEnabled ? "#8b4513" : "#d9d4c7" }}
            >
              <span
                className={`inline-block h-5 w-5 transform rounded-full bg-[#faf8f3] border border-[#d9d4c7] transition-transform duration-200 ${memoryEnabled ? "translate-x-6" : "translate-x-1"}`}
              />
              <span className="sr-only">{memoryEnabled ? "Memory extraction is ON" : "Memory extraction is OFF"}</span>
            </button>
          </div>
        </section>

        {showAdd && (
          <div className="mb-6 bg-[#faf8f3] dark:bg-[#252220] border border-[#d9d4c7] dark:border-[#3d3830] rounded-3xl p-6">
            <select
              value={newType}
              onChange={(e) => setNewType(e.target.value)}
              className="mb-3 bg-[#f4f1ea] dark:bg-[#2b2a27] border border-[#d9d4c7] dark:border-[#3d3830] rounded-lg px-3 py-2 font-ui text-sm text-[#2a2620] dark:text-[#e8e3d8] outline-none"
              style={{ boxShadow: "none", minHeight: "auto" }}
            >
              <option value="fact">Fact</option>
              <option value="preference">Preference</option>
              <option value="context">Context</option>
              <option value="entity">Entity</option><option value="event">Event</option>
            </select>
            <textarea
              value={newContent}
              onChange={(e) => setNewContent(e.target.value)}
              rows={3}
              placeholder="What should Quaesitor remember?"
              className="w-full bg-transparent border-0 font-body text-base text-[#2a2620] dark:text-[#e8e3d8] placeholder:text-[#6b6358] outline-none resize-none"
              style={{ boxShadow: "none", minHeight: "auto", padding: "0" }}
            />
            <div className="grid gap-2 my-2">
              <label>مفتاح الحقيقة (اختياري)<input value={claimKey} onChange={e => setClaimKey(e.target.value)} placeholder="location.city" /></label>
              <label>الحساسية<select value={sensitivity} onChange={e => setSensitivity(e.target.value as "private" | "personal")}><option value="private">خاصة — لا تستخدم في النموذج</option><option value="personal">مسموح باسترجاعها للنموذج</option></select></label>
              <label>الاحتفاظ بالأيام<input type="number" min={1} max={365} value={retentionDays} onChange={e => setRetentionDays(Number(e.target.value))} /></label>
              <label>انتهاء الصلاحية<input type="datetime-local" value={validity} onChange={e => setValidity(e.target.value)} /></label>
            </div>
            <div className="flex gap-2 mt-3">
              <button onClick={addMemory} className="bg-[#b5673a] text-[#faf8f3] rounded-lg px-4 py-2 font-ui text-sm font-medium hover:bg-[#8b4513] transition-colors">Save</button>
              <button onClick={() => setShowAdd(false)} className="border border-[#6b6358] text-[#2a2620] dark:text-[#e8e3d8] rounded-lg px-4 py-2 font-ui text-sm hover:bg-[#e0d9c8] dark:hover:bg-[#322e28] transition-colors">Cancel</button>
            </div>
          </div>
        )}

        <button onClick={eraseAll} className="text-sm text-red-700 mb-4">محو كل الذكريات</button>
        {memoryError && <p role="alert" className="text-red-700">{memoryError}</p>}
        {memories.length === 0 ? (
          <div className="text-center py-16">
            <Brain className="h-12 w-12 text-[#d9d4c7] mx-auto mb-4" />
            <p className="font-body text-lg text-[#6b6358] mb-2">No memories yet</p>
            <p className="font-ui text-sm text-[#6b6358]">Memories are extracted from conversations. Start chatting to build your memory.</p>
          </div>
        ) : (
          <div className="space-y-3">
            {memories.map((memory) => (
              <div key={memory.id} className="bg-[#faf8f3] dark:bg-[#252220] border border-[#d9d4c7] dark:border-[#3d3830] rounded-2xl p-4 group">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex-1 min-w-0">
                    <span className="inline-block text-xs font-ui text-[#6b6358] bg-[#e0d9c8] dark:bg-[#322e28] rounded-full px-2 py-0.5 mb-2">{memory.type}</span>
                    {editingId === memory.id ? (
                      <textarea
                        value={editContent}
                        onChange={(e) => setEditContent(e.target.value)}
                        rows={2}
                        className="w-full bg-transparent border-0 font-body text-base text-[#2a2620] dark:text-[#e8e3d8] outline-none resize-none"
                        style={{ boxShadow: "none", minHeight: "auto", padding: "0" }}
                      />
                    ) : (
                      <p className="font-body text-base text-[#2a2620] dark:text-[#e8e3d8]">{memory.content}</p>
                    )}
                    <p className="font-ui text-xs text-[#6b6358] mt-2">الحالة: {memory.status} · المصدر: {memory.sourceKind} · الثقة: {memory.confidence} · الإصدار: {memory.revision}</p>
                    <p className="font-ui text-xs text-[#6b6358] break-all">المرجع: {memory.sourceRef ?? "غير متوفر"} · الرصد: {memory.observedAt ?? "غير معروف"}</p>
                    <p className="font-ui text-xs text-[#6b6358]">الصلاحية: {memory.validUntil ?? "حتى الاحتفاظ"} · المحو: {memory.retainUntil} · {memory.sensitivity} · {memory.claimKey}</p>
                    {editingId === memory.id && <div className="grid gap-2"><label>مفتاح الحقيقة<input value={claimKey} onChange={e => setClaimKey(e.target.value)} /></label><label>الحساسية<select value={sensitivity} onChange={e => setSensitivity(e.target.value as "private" | "personal")}><option value="private">خاصة</option><option value="personal">متاحة للنموذج</option></select></label></div>}
                    {memory.status === "conflict" && <button onClick={() => saveEdit(memory.id, true)} className="text-sm underline">اعتماد هذا العنصر وحذف المنافسة</button>}
                  </div>
                  <div className="flex items-center gap-1 ">
                    {editingId === memory.id ? (
                      <button onClick={() => saveEdit(memory.id)} className="p-1.5 text-[#6b6358] hover:text-[#b5673a]">
                        <Plus className="h-4 w-4" />
                      </button>
                    ) : (
                      <button
                        onClick={() => { setEditingId(memory.id); setEditContent(memory.content); setClaimKey(memory.claimKey ?? ""); setSensitivity(memory.sensitivity); }}
                        className="p-1.5 text-[#6b6358] hover:text-[#2a2620] dark:hover:text-[#e8e3d8]"
                      >
                        <Brain className="h-4 w-4" />
                      </button>
                    )}
                    <button onClick={() => deleteMemory(memory.id)} className="p-1.5 text-[#6b6358] hover:text-[#a33a3a]">
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
