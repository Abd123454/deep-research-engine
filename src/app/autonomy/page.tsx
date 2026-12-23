"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowLeft, LoaderCircle, Pause, Play, Plus, Trash2 } from "lucide-react";

type Settings = { enabled: boolean; maxRunsPerDay: number };
type Goal = { id: string; title: string; instruction: string; intervalMinutes: number; status: "active" | "paused" | "completed"; nextRunAt: string };
type Run = { id: string; status: string; goal_title?: string; report?: string | null; error?: string | null; started_at: string; finished_at?: string | null };
type Reminder = { id: string; title: string; starts_at: string; remind_at: string; status: string };

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, headers: { "Content-Type": "application/json", ...init?.headers } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `فشل الطلب (${response.status})`);
  return body as T;
}

function dateLabel(value?: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("ar-JO");
}

export default function AutonomyPage() {
  const [settings, setSettings] = React.useState<Settings | null>(null);
  const [goals, setGoals] = React.useState<Goal[]>([]);
  const [runs, setRuns] = React.useState<Run[]>([]);
  const [reminders, setReminders] = React.useState<Reminder[]>([]);
  const [title, setTitle] = React.useState("");
  const [instruction, setInstruction] = React.useState("");
  const [intervalMinutes, setIntervalMinutes] = React.useState(1440);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const [notice, setNotice] = React.useState("");

  const refresh = React.useCallback(async () => {
    try {
      const [settingsResponse, goalsResponse, runsResponse, remindersResponse] = await Promise.all([
        request<{ settings: Settings }>("/api/autonomy/settings"),
        request<{ goals: Goal[] }>("/api/autonomy/goals"),
        request<{ runs: Run[] }>("/api/autonomy/runs?limit=20"),
        request<{ reminders: Reminder[] }>("/api/autonomy/reminders"),
      ]);
      setSettings(settingsResponse.settings);
      setGoals(goalsResponse.goals);
      setRuns(runsResponse.runs);
      setReminders(remindersResponse.reminders);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "تعذر تحميل بيانات الوكيل.");
    }
  }, []);

  React.useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 30_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  async function changeSettings(values: Partial<Settings>) {
    setBusy(true); setError(""); setNotice("");
    try {
      const response = await request<{ settings: Settings; cancelledRuns?: number }>("/api/autonomy/settings", { method: "PATCH", body: JSON.stringify(values) });
      setSettings(response.settings);
      setNotice(response.settings.enabled ? "تم تفعيل التشغيل الدوري." : `تم إيقاف التشغيل وإلغاء ${response.cancelledRuns || 0} مهمة جارية أو منتظرة.`);
      await refresh();
    } catch (err) { setError(err instanceof Error ? err.message : "تعذر حفظ الإعدادات."); }
    finally { setBusy(false); }
  }

  async function createGoal(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError(""); setNotice("");
    try {
      await request("/api/autonomy/goals", { method: "POST", body: JSON.stringify({ title, instruction, intervalMinutes }) });
      setTitle(""); setInstruction(""); setNotice("أُضيف الهدف. موعد التشغيل الأول بعد الفترة المحددة."); await refresh();
    } catch (err) { setError(err instanceof Error ? err.message : "تعذر إضافة الهدف."); }
    finally { setBusy(false); }
  }

  async function changeGoal(goal: Goal, values: Partial<Goal>) {
    setBusy(true); setError("");
    try {
      await request(`/api/autonomy/goals/${goal.id}`, { method: "PATCH", body: JSON.stringify(values) });
      await refresh();
    } catch (err) { setError(err instanceof Error ? err.message : "تعذر تحديث الهدف."); }
    finally { setBusy(false); }
  }

  async function deleteGoal(goal: Goal) {
    if (!window.confirm(`حذف الهدف «${goal.title}»؟`)) return;
    setBusy(true); setError("");
    try {
      const response = await request<{ cancelledRuns?: number }>(`/api/autonomy/goals/${goal.id}`, { method: "DELETE" });
      setNotice(`حُذف الهدف وأُلغيت ${response.cancelledRuns || 0} مهمة جارية أو منتظرة.`); await refresh();
    } catch (err) { setError(err instanceof Error ? err.message : "تعذر حذف الهدف."); }
    finally { setBusy(false); }
  }

  return (
    <main dir="rtl" className="min-h-screen bg-[#faf8f3] px-4 py-8 text-[#2a2620] dark:bg-[#1c1a17] dark:text-[#e8e3d8] sm:px-8">
      <div className="mx-auto max-w-4xl space-y-7">
        <Link href="/" className="inline-flex items-center gap-2 text-sm text-[#6b6358] hover:text-[#8b4513]"><ArrowLeft className="h-4 w-4" /> العودة للمحادثة</Link>
        <header>
          <p className="text-sm font-semibold text-[#8b4513]">QUAESITOR</p>
          <h1 className="mt-1 text-3xl font-bold">التشغيل الاستباقي</h1>
          <p className="mt-2 max-w-2xl text-sm leading-7 text-[#6b6358] dark:text-[#b9b0a2]">أنشئ أهداف بحث دورية وراجع ما أنجزه العامل. الإعداد مغلق افتراضيًا، وكل تشغيل يستهلك حصة بحث من مزودي الخدمة.</p>
        </header>

        {error && <div role="alert" className="rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:bg-red-950/30 dark:text-red-200">{error}</div>}
        {notice && <div role="status" className="rounded-xl border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-200">{notice}</div>}

        <section className="rounded-2xl border border-[#d9d4c7] bg-white p-5 dark:border-[#3d3830] dark:bg-[#25221d]">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 className="text-lg font-semibold">حالة الوكيل</h2>
              <p className="mt-1 text-sm text-[#6b6358] dark:text-[#b9b0a2]">{settings?.enabled ? "التشغيل الدوري مفعّل" : "متوقف — لا تُنشأ مهام تلقائية"}</p>
            </div>
            <button disabled={!settings || busy} onClick={() => void changeSettings({ enabled: !settings?.enabled })} className="rounded-xl bg-[#8b4513] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
              {busy ? <LoaderCircle className="inline h-4 w-4 animate-spin" /> : settings?.enabled ? "إيقاف التشغيل" : "تفعيل التشغيل"}
            </button>
          </div>
          <label className="mt-5 flex items-center gap-3 text-sm">الحد اليومي
            <select disabled={!settings || busy} value={settings?.maxRunsPerDay ?? 3} onChange={(event) => void changeSettings({ maxRunsPerDay: Number(event.target.value) })} className="rounded-lg border border-[#d9d4c7] bg-transparent px-3 py-2 dark:border-[#514a40]">
              {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(value => <option key={value} value={value}>{value} مهام/يوم</option>)}
            </select>
            <span className="text-xs text-[#6b6358]">حد التشغيل عددي وليس سقفًا ماليًا.</span>
          </label>
        </section>

        <section className="rounded-2xl border border-[#d9d4c7] bg-white p-5 dark:border-[#3d3830] dark:bg-[#25221d]">
          <h2 className="text-lg font-semibold">إضافة هدف بحث</h2>
          <form onSubmit={createGoal} className="mt-4 grid gap-3">
            <label className="grid gap-1 text-sm">اسم الهدف<input required minLength={3} maxLength={120} value={title} onChange={event => setTitle(event.target.value)} className="rounded-lg border border-[#d9d4c7] bg-transparent px-3 py-2 dark:border-[#514a40]" placeholder="مثال: تابع تقدمي في هندسة البرمجيات" /></label>
            <label className="grid gap-1 text-sm">تعليمات البحث<textarea required minLength={10} maxLength={8000} rows={3} value={instruction} onChange={event => setInstruction(event.target.value)} className="rounded-lg border border-[#d9d4c7] bg-transparent px-3 py-2 dark:border-[#514a40]" placeholder="ما الذي تريد من الوكيل أن يبحث عنه ويلخصه؟" /></label>
            <div className="flex flex-wrap items-center gap-3">
              <label className="text-sm">التكرار
                <select value={intervalMinutes} onChange={event => setIntervalMinutes(Number(event.target.value))} className="ms-2 rounded-lg border border-[#d9d4c7] bg-transparent px-3 py-2 dark:border-[#514a40]">
                  <option value={1440}>يومي</option><option value={2880}>كل يومين</option><option value={10080}>أسبوعي</option>
                </select>
              </label>
              <button disabled={busy} className="rounded-xl border border-[#8b4513] px-4 py-2 text-sm font-semibold text-[#8b4513] disabled:opacity-50"><Plus className="ms-1 inline h-4 w-4" /> إضافة الهدف</button>
              <span className="text-xs text-[#6b6358]">لن يبدأ قبل موعده التالي حتى لو كان التشغيل مفعّلًا.</span>
            </div>
          </form>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold">الأهداف</h2>
          {goals.length === 0 && <p className="rounded-xl border border-dashed border-[#d9d4c7] p-5 text-sm text-[#6b6358]">لا توجد أهداف محفوظة.</p>}
          {goals.map(goal => <article key={goal.id} className="rounded-2xl border border-[#d9d4c7] bg-white p-4 dark:border-[#3d3830] dark:bg-[#25221d]">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0"><h3 className="font-semibold">{goal.title}</h3><p className="mt-1 whitespace-pre-wrap text-sm text-[#6b6358] dark:text-[#b9b0a2]">{goal.instruction}</p><p className="mt-2 text-xs text-[#6b6358]">التشغيل القادم: {dateLabel(goal.nextRunAt)} · {goal.status === "active" ? "نشط" : goal.status === "paused" ? "متوقف" : "مكتمل"}</p></div>
              <div className="flex shrink-0 gap-2">
                <button disabled={busy || goal.status === "completed"} onClick={() => void changeGoal(goal, { status: goal.status === "paused" ? "active" : "paused" })} className="rounded-lg border border-[#d9d4c7] p-2 disabled:opacity-40" aria-label={goal.status === "paused" ? "استئناف الهدف" : "إيقاف الهدف مؤقتًا"}>{goal.status === "paused" ? <Play className="h-4 w-4" /> : <Pause className="h-4 w-4" />}</button>
                <button disabled={busy} onClick={() => void deleteGoal(goal)} className="rounded-lg border border-red-200 p-2 text-red-700 disabled:opacity-40" aria-label="حذف الهدف"><Trash2 className="h-4 w-4" /></button>
              </div>
            </div>
          </article>)}
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold">التذكيرات الداخلية</h2>
          <p className="text-sm text-[#6b6358]">تظهر هنا السجلات الداخلية فقط؛ لا يعني ظهورها إرسال إشعار إلى جهازك.</p>
          {reminders.length === 0 && <p className="rounded-xl border border-dashed border-[#d9d4c7] p-5 text-sm text-[#6b6358]">لا توجد تذكيرات محفوظة.</p>}
          {reminders.map(reminder => <article key={reminder.id} className="rounded-2xl border border-[#d9d4c7] bg-white p-4 dark:border-[#3d3830] dark:bg-[#25221d]">
            <div className="flex flex-wrap justify-between gap-2"><strong>{reminder.title}</strong><span className="text-xs">{reminder.status === "scheduled" ? "مجدول" : reminder.status === "cancelled" ? "ملغى" : reminder.status === "expired" ? "انتهى" : "حالة أخرى"}</span></div>
            <p className="mt-1 text-xs text-[#6b6358]">الموعد: {dateLabel(reminder.starts_at)} · وقت التذكير: {dateLabel(reminder.remind_at)}</p>
          </article>)}
        </section>

        <section className="space-y-3 pb-8">
          <h2 className="text-lg font-semibold">سجل التشغيل</h2>
          {runs.length === 0 && <p className="rounded-xl border border-dashed border-[#d9d4c7] p-5 text-sm text-[#6b6358]">لم ينفذ الوكيل أي مهمة بعد.</p>}
          {runs.map(run => <article key={run.id} className="rounded-2xl border border-[#d9d4c7] bg-white p-4 dark:border-[#3d3830] dark:bg-[#25221d]">
            <div className="flex flex-wrap justify-between gap-2"><strong>{run.goal_title || "هدف محذوف"}</strong><span className="text-xs">{run.status === "completed" ? "مكتمل" : run.status === "failed" ? "فشل" : run.status === "cancelled" ? "أُلغي" : run.status === "running" ? "قيد التنفيذ" : "في الانتظار"}</span></div>
            <p className="mt-1 text-xs text-[#6b6358]">بدأ: {dateLabel(run.started_at)}{run.finished_at ? ` · انتهى: ${dateLabel(run.finished_at)}` : ""}</p>
            {run.error && <p className="mt-2 text-sm text-red-700">{run.error}</p>}
            {run.report && <details className="mt-3"><summary className="cursor-pointer text-sm font-semibold text-[#8b4513]">عرض التقرير</summary><pre className="mt-2 whitespace-pre-wrap font-sans text-sm leading-6">{run.report}</pre></details>}
          </article>)}
        </section>
      </div>
    </main>
  );
}
