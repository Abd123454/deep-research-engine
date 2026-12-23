import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  settings: new Map<string, Record<string, unknown>>(),
  goals: new Map<string, Record<string, unknown>>(),
  runs: new Map<string, Record<string, unknown>>(),
  researchJobs: new Map<string, Record<string, unknown>>(),
}));

vi.mock("../db", () => ({
  getDb: () => ({
    prepare(sql: string) {
      return {
        run(...args: unknown[]) {
          if (sql.includes("INSERT OR IGNORE INTO autonomy_settings")) {
            const userId = String(args[0]);
            if (!state.settings.has(userId)) state.settings.set(userId, { user_id: userId, enabled: 0, max_runs_per_day: 3 });
          } else if (sql.includes("UPDATE autonomy_settings")) {
            const [enabled, maxRuns, updatedAt, userId] = args;
            const row = state.settings.get(String(userId));
            if (row) Object.assign(row, { enabled, max_runs_per_day: maxRuns, updated_at: updatedAt });
          } else if (sql.includes("INSERT INTO autonomy_goals")) {
            const value = args[0] as Record<string, unknown>;
            state.goals.set(String(value.id), {
              id: value.id, user_id: value.userId, title: value.title, instruction: value.instruction,
              interval_minutes: value.intervalMinutes, status: "active", next_run_at: value.nextRunAt,
              created_at: value.now, updated_at: value.now,
            });
          } else if (sql.includes("UPDATE autonomy_goals SET title")) {
            const [title, instruction, interval, status, updated, id, userId] = args;
            const row = state.goals.get(String(id));
            if (row && row.user_id === userId) Object.assign(row, { title, instruction, interval_minutes: interval, status, updated_at: updated });
          } else if (sql.includes("DELETE FROM autonomy_goals")) {
            const [id, userId] = args;
            const row = state.goals.get(String(id));
            if (row?.user_id === userId) state.goals.delete(String(id));
            return { changes: row?.user_id === userId ? 1 : 0 };
          } else if (sql.includes("INSERT INTO autonomy_runs")) {
            const [id, userId, goalId, startedAt] = args;
            state.runs.set(String(id), { id, user_id: userId, goal_id: goalId, status: "queued", started_at: startedAt });
          } else if (sql.includes("UPDATE autonomy_goals SET next_run_at")) {
            const [nextRunAt, updatedAt, id] = args;
            const row = state.goals.get(String(id));
            if (row) Object.assign(row, { next_run_at: nextRunAt, updated_at: updatedAt });
          } else if (sql.includes("UPDATE autonomy_runs SET research_job_id")) {
            const [jobId, id] = args; const row = state.runs.get(String(id));
            if (row?.status === "queued") Object.assign(row, { research_job_id: jobId, status: "running" });
            return { changes: row?.status === "running" && row.research_job_id === jobId ? 1 : 0 };
          } else if (sql.includes("UPDATE autonomy_runs SET status='failed'")) {
            const [error, finishedAt, id] = args; const row = state.runs.get(String(id));
            if (row && (row.status === "queued" || row.status === "running")) Object.assign(row, { error, finished_at: finishedAt, status: "failed" });
          } else if (sql.includes("UPDATE autonomy_runs SET status='cancelled'")) {
            const [error, finishedAt, userId, goalId] = args;
            let changes = 0;
            for (const row of state.runs.values()) {
              const job = state.researchJobs.get(String(row.research_job_id));
              const matches = row.user_id === userId && (!goalId || row.goal_id === goalId) && (row.status === "queued" || row.status === "running") && (!job || (job.status !== "completed" && job.status !== "failed"));
              if (matches) { Object.assign(row, { error, finished_at: finishedAt, status: "cancelled" }); changes += 1; }
            }
            return { changes };
          }
          return { changes: 1 };
        },
        get(...args: unknown[]) {
          if (sql.includes("SELECT * FROM autonomy_settings")) return state.settings.get(String(args[0]));
          if (sql.includes("SELECT max_runs_per_day")) return state.settings.get(String(args[0]));
          if (sql.includes("SELECT COUNT(*) AS count FROM autonomy_runs")) {
            const [userId, day] = args;
            const count = [...state.runs.values()].filter(r => r.user_id === userId && String(r.started_at).slice(0, 10) === String(day).slice(0, 10)).length;
            return { count };
          }
          if (sql.includes("SELECT id FROM autonomy_goals WHERE id")) {
            const row = state.goals.get(String(args[0]));
            if (!row || row.user_id !== args[1]) return undefined;
            return { id: row.id };
          }
          if (sql.includes("SELECT * FROM autonomy_goals WHERE id")) {
            const row = state.goals.get(String(args[0]));
            return row?.user_id === args[1] ? row : undefined;
          }
          return undefined;
        },
        all(...args: unknown[]) {
          if (sql.includes("SELECT g.* FROM autonomy_goals")) {
            const timestamp = String(args[0]);
            return [...state.goals.values()].filter(g => g.status === "active" && String(g.next_run_at) <= timestamp && state.settings.get(String(g.user_id))?.enabled === 1);
          }
          if (sql.includes("SELECT * FROM autonomy_goals WHERE user_id")) return [...state.goals.values()].filter(g => g.user_id === args[0]);
          if (sql.includes("SELECT r.research_job_id FROM autonomy_runs r")) {
            const [userId, goalId] = args;
            return [...state.runs.values()].filter(r => {
              const job = state.researchJobs.get(String(r.research_job_id));
              return r.user_id === userId && (!goalId || r.goal_id === goalId) && (r.status === "queued" || r.status === "running") && (!job || (job.status !== "completed" && job.status !== "failed"));
            }).map(r => ({ research_job_id: r.research_job_id }));
          }
          if (sql.includes("FROM autonomy_runs r LEFT JOIN")) {
            const [userId] = args;
            return [...state.runs.values()].filter(r => r.user_id === userId).map(r => {
              const job = state.researchJobs.get(String(r.research_job_id));
              const researchStatus = job?.status;
              return {
                ...r,
                research_status: researchStatus,
                report: job?.report,
                status: r.status === "cancelled" ? "cancelled" : r.status === "failed" || researchStatus === "failed" ? "failed" : researchStatus === "completed" ? "completed" : r.status,
                finished_at: researchStatus === "completed" || researchStatus === "failed" ? job?.updated_at : r.finished_at,
              };
            });
          }
          return [];
        },
      };
    },
    transaction(fn: () => unknown) {
      const execute = () => fn();
      return Object.assign(execute, { immediate: execute });
    },
  }),
}));

import { cancelAutonomyRuns, claimDueAutonomyRuns, createAutonomyGoal, deleteAutonomyGoalAndCancel, failAutonomyRun, getAutonomySettings, listAutonomyRuns, linkAutonomyResearch, updateAutonomySettings } from "../autonomy-store";

describe("autonomous goal scheduler safeguards", () => {
  beforeEach(() => { state.settings.clear(); state.goals.clear(); state.runs.clear(); state.researchJobs.clear(); });

  it("does not schedule a user's goals until autonomy is explicitly enabled", () => {
    const goal = createAutonomyGoal("user-a", "Study systems", "Research weekly topics and summarize progress", 60);
    expect(getAutonomySettings("user-a").enabled).toBe(false);
    expect(claimDueAutonomyRuns(new Date("2099-01-01T00:00:00.000Z"))).toEqual([]);
    expect(state.goals.has(goal.id)).toBe(true);
  });

  it("claims due goals once and enforces the per-user daily run limit", () => {
    updateAutonomySettings("user-a", { enabled: true, maxRunsPerDay: 1 });
    const first = createAutonomyGoal("user-a", "Learn Linux", "Study one Linux administration topic daily", 60);
    const second = createAutonomyGoal("user-a", "Improve English", "Research one beginner English lesson daily", 60);
    const claimed = claimDueAutonomyRuns(new Date("2099-01-01T00:00:00.000Z"));
    expect(claimed).toHaveLength(1);
    expect([first.id, second.id]).toContain(claimed[0]?.goal.id);
    expect(state.runs.size).toBe(1);
  });

  it("reflects the linked research job's final state in the autonomy run history", () => {
    updateAutonomySettings("user-a", { enabled: true });
    const goal = createAutonomyGoal("user-a", "Daily research", "Summarize one topic", 60);
    const [claimed] = claimDueAutonomyRuns(new Date("2099-01-01T00:00:00.000Z"));
    expect(claimed?.goal.id).toBe(goal.id);
    if (!claimed) throw new Error("Expected a due autonomy goal to be claimed");
    linkAutonomyResearch(claimed.runId, "job-1");
    state.researchJobs.set("job-1", { status: "completed", report: "Done", updated_at: "2099-01-01T01:00:00.000Z" });

    expect(listAutonomyRuns("user-a")[0]).toMatchObject({
      status: "completed",
      report: "Done",
      finished_at: "2099-01-01T01:00:00.000Z",
    });
  });

  it("cancels a queued run before dispatch and prevents a late research link", () => {
    updateAutonomySettings("user-a", { enabled: true });
    const goal = createAutonomyGoal("user-a", "Daily research", "Summarize one topic", 60);
    const [claimed] = claimDueAutonomyRuns(new Date("2099-01-01T00:00:00.000Z"));
    if (!claimed) throw new Error("Expected a due autonomy goal to be claimed");

    expect(cancelAutonomyRuns("user-a", goal.id)).toMatchObject({ cancelledRuns: 1, jobIds: [] });
    expect(linkAutonomyResearch(claimed.runId, "late-job")).toBe(false);
    expect(listAutonomyRuns("user-a")[0]?.status).toBe("cancelled");
  });

  it("deletes a goal and cancels its queued run atomically", () => {
    updateAutonomySettings("user-a", { enabled: true });
    const goal = createAutonomyGoal("user-a", "Daily research", "Summarize one topic", 60);
    const [claimed] = claimDueAutonomyRuns(new Date("2099-01-01T00:00:00.000Z"));
    if (!claimed) throw new Error("Expected a due autonomy goal to be claimed");

    expect(deleteAutonomyGoalAndCancel("user-a", goal.id)).toEqual({ deleted: true, cancelledRuns: 1 });
    expect(linkAutonomyResearch(claimed.runId, "late-job")).toBe(false);
    expect(state.goals.has(goal.id)).toBe(false);
    expect(listAutonomyRuns("user-a")[0]?.status).toBe("cancelled");
  });

  it("cancels active linked work while preserving a completed research result", () => {
    updateAutonomySettings("user-a", { enabled: true });
    const first = createAutonomyGoal("user-a", "Goal one", "Summarize one topic", 60);
    const second = createAutonomyGoal("user-a", "Goal two", "Summarize another topic", 60);
    const claimed = claimDueAutonomyRuns(new Date("2099-01-01T00:00:00.000Z"));
    expect(claimed).toHaveLength(2);
    const byGoal = new Map(claimed.map(item => [item.goal.id, item]));
    const active = byGoal.get(first.id);
    const completed = byGoal.get(second.id);
    if (!active || !completed) throw new Error("Expected both goals to be claimed");
    expect(linkAutonomyResearch(active.runId, "active-job")).toBe(true);
    expect(linkAutonomyResearch(completed.runId, "completed-job")).toBe(true);
    state.researchJobs.set("active-job", { status: "running" });
    state.researchJobs.set("completed-job", { status: "completed", report: "Done", updated_at: "2099-01-01T01:00:00.000Z" });

    expect(cancelAutonomyRuns("user-a")).toMatchObject({ cancelledRuns: 1, jobIds: ["active-job"] });
    const runs = listAutonomyRuns("user-a");
    expect(runs.find(run => run.id === active.runId)?.status).toBe("cancelled");
    expect(runs.find(run => run.id === completed.runId)?.status).toBe("completed");
  });

  it("redacts provider secrets from persisted dispatch errors", () => {
    updateAutonomySettings("user-a", { enabled: true });
    createAutonomyGoal("user-a", "Daily research", "Summarize one topic", 60);
    const [claimed] = claimDueAutonomyRuns(new Date("2099-01-01T00:00:00.000Z"));
    if (!claimed) throw new Error("Expected a due autonomy goal to be claimed");
    failAutonomyRun(claimed.runId, "provider rejected nvapi-abcdefghijklmnopqrstuvwxyz1234567890");
    expect(state.runs.get(claimed.runId)?.error).toBe("provider rejected [REDACTED]");
  });

  it("keeps settings isolated by user", () => {
    updateAutonomySettings("user-a", { enabled: true });
    expect(getAutonomySettings("user-a").enabled).toBe(true);
    expect(getAutonomySettings("user-b").enabled).toBe(false);
  });
});
