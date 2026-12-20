import { randomUUID } from "node:crypto";
import { getDb } from "./db";

export type AutonomyGoalStatus = "active" | "paused" | "completed";
export interface AutonomySettings { userId: string; enabled: boolean; maxRunsPerDay: number; }
export interface AutonomyGoal {
  id: string; userId: string; title: string; instruction: string;
  intervalMinutes: number; status: AutonomyGoalStatus;
  nextRunAt: string; createdAt: string; updatedAt: string;
}
export interface DueAutonomyRun { runId: string; userId: string; goal: AutonomyGoal; }

const mapGoal = (r: Record<string, unknown>): AutonomyGoal => ({
  id: String(r.id), userId: String(r.user_id), title: String(r.title), instruction: String(r.instruction),
  intervalMinutes: Number(r.interval_minutes), status: String(r.status) as AutonomyGoalStatus,
  nextRunAt: String(r.next_run_at), createdAt: String(r.created_at), updatedAt: String(r.updated_at),
});

export function getAutonomySettings(userId: string): AutonomySettings {
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO autonomy_settings(user_id) VALUES (?)").run(userId);
  const row = db.prepare("SELECT * FROM autonomy_settings WHERE user_id = ?").get(userId) as Record<string, unknown>;
  return { userId, enabled: Number(row.enabled) === 1, maxRunsPerDay: Number(row.max_runs_per_day) };
}

export function updateAutonomySettings(userId: string, values: { enabled?: boolean; maxRunsPerDay?: number }): AutonomySettings {
  const current = getAutonomySettings(userId);
  const enabled = values.enabled ?? current.enabled;
  const maxRunsPerDay = values.maxRunsPerDay ?? current.maxRunsPerDay;
  getDb().prepare("UPDATE autonomy_settings SET enabled = ?, max_runs_per_day = ?, updated_at = ? WHERE user_id = ?")
    .run(enabled ? 1 : 0, maxRunsPerDay, new Date().toISOString(), userId);
  return { userId, enabled, maxRunsPerDay };
}

export function createAutonomyGoal(userId: string, title: string, instruction: string, intervalMinutes: number): AutonomyGoal {
  const db = getDb();
  const now = new Date();
  const id = randomUUID();
  const nextRunAt = new Date(now.getTime() + intervalMinutes * 60_000).toISOString();
  db.prepare(`INSERT INTO autonomy_goals(id,user_id,title,instruction,interval_minutes,status,next_run_at,created_at,updated_at)
    VALUES(@id,@userId,@title,@instruction,@intervalMinutes,'active',@nextRunAt,@now,@now)`)
    .run({ id, userId, title, instruction, intervalMinutes, nextRunAt, now: now.toISOString() });
  return { id, userId, title, instruction, intervalMinutes, status: "active", nextRunAt, createdAt: now.toISOString(), updatedAt: now.toISOString() };
}

export function listAutonomyGoals(userId: string): AutonomyGoal[] {
  return (getDb().prepare("SELECT * FROM autonomy_goals WHERE user_id = ? ORDER BY created_at DESC").all(userId) as Record<string, unknown>[]).map(mapGoal);
}

export function updateAutonomyGoal(userId: string, id: string, values: { title?: string; instruction?: string; intervalMinutes?: number; status?: AutonomyGoalStatus }): AutonomyGoal | undefined {
  const db = getDb();
  const current = db.prepare("SELECT * FROM autonomy_goals WHERE id = ? AND user_id = ?").get(id, userId) as Record<string, unknown> | undefined;
  if (!current) return undefined;
  const next = {
    title: values.title ?? String(current.title),
    instruction: values.instruction ?? String(current.instruction),
    intervalMinutes: values.intervalMinutes ?? Number(current.interval_minutes),
    status: values.status ?? String(current.status) as AutonomyGoalStatus,
  };
  const now = new Date().toISOString();
  db.prepare(`UPDATE autonomy_goals SET title=?,instruction=?,interval_minutes=?,status=?,updated_at=?
    WHERE id=? AND user_id=?`).run(next.title, next.instruction, next.intervalMinutes, next.status, now, id, userId);
  return mapGoal({ ...current, ...next, interval_minutes: next.intervalMinutes, updated_at: now });
}

export function deleteAutonomyGoal(userId: string, id: string): boolean {
  return getDb().prepare("DELETE FROM autonomy_goals WHERE id = ? AND user_id = ?").run(id, userId).changes > 0;
}

/** Atomically claim due goals and reserve a per-user daily run slot. */
export function claimDueAutonomyRuns(now = new Date()): DueAutonomyRun[] {
  const db = getDb();
  return db.transaction(() => {
    const timestamp = now.toISOString();
    const due = db.prepare(`SELECT g.* FROM autonomy_goals g
      JOIN autonomy_settings s ON s.user_id=g.user_id
      WHERE s.enabled=1 AND g.status='active' AND g.next_run_at <= ?
      ORDER BY g.next_run_at ASC LIMIT 50`).all(timestamp) as Record<string, unknown>[];
    const claimed: DueAutonomyRun[] = [];
    for (const row of due) {
      const userId = String(row.user_id);
      const settings = db.prepare("SELECT max_runs_per_day FROM autonomy_settings WHERE user_id=?").get(userId) as { max_runs_per_day: number };
      const count = db.prepare("SELECT COUNT(*) AS count FROM autonomy_runs WHERE user_id=? AND date(started_at)=date(?)")
        .get(userId, timestamp) as { count: number };
      const interval = Math.max(60, Number(row.interval_minutes));
      const nextRunAt = new Date(now.getTime() + interval * 60_000).toISOString();
      if (Number(count.count) >= Number(settings.max_runs_per_day)) {
        db.prepare("UPDATE autonomy_goals SET next_run_at=?,updated_at=? WHERE id=?").run(nextRunAt, timestamp, row.id);
        continue;
      }
      const runId = randomUUID();
      db.prepare("INSERT INTO autonomy_runs(id,user_id,goal_id,status,started_at) VALUES(?,?,?,'queued',?)")
        .run(runId, userId, row.id, timestamp);
      db.prepare("UPDATE autonomy_goals SET next_run_at=?,updated_at=? WHERE id=?").run(nextRunAt, timestamp, row.id);
      claimed.push({ runId, userId, goal: mapGoal({ ...row, next_run_at: nextRunAt, updated_at: timestamp }) });
    }
    return claimed;
  }).immediate();
}

export function linkAutonomyResearch(runId: string, researchJobId: string): void {
  getDb().prepare("UPDATE autonomy_runs SET research_job_id=?,status='running' WHERE id=?").run(researchJobId, runId);
}

export function failAutonomyRun(runId: string, error: string): void {
  getDb().prepare("UPDATE autonomy_runs SET status='failed',error=?,finished_at=? WHERE id=?")
    .run(error.slice(0, 1000), new Date().toISOString(), runId);
}

export function listAutonomyRuns(userId: string, limit = 50): Record<string, unknown>[] {
  return getDb().prepare(`SELECT r.id,r.user_id,r.goal_id,r.research_job_id,r.error,r.started_at,
      CASE
        WHEN r.status = 'failed' OR j.status = 'failed' THEN 'failed'
        WHEN j.status = 'completed' THEN 'completed'
        ELSE r.status
      END AS status,
      CASE WHEN j.status IN ('completed','failed') THEN j.updated_at ELSE r.finished_at END AS finished_at,
      g.title AS goal_title,j.status AS research_status,j.report AS report
    FROM autonomy_runs r LEFT JOIN autonomy_goals g ON g.id=r.goal_id
    LEFT JOIN research_jobs j ON j.id=r.research_job_id AND j.user_id=r.user_id
    WHERE r.user_id=? ORDER BY r.started_at DESC LIMIT ?`).all(userId, Math.max(1, Math.min(100, limit))) as Record<string, unknown>[];
}
