import Database from "better-sqlite3";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database, queueAvailable: true, events: [] as unknown[] }));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../queue", () => ({ isQueueAvailable: () => state.queueAvailable, enqueueResearch: vi.fn(async () => undefined) }));
vi.mock("../autonomy-store", () => ({ claimDueAutonomyRuns: () => [], failAutonomyRun: vi.fn(), linkAutonomyResearch: vi.fn(() => false) }));
vi.mock("../research-store", () => ({ createJob: vi.fn(), getJob: vi.fn(), requestJobCancellation: vi.fn() }));
vi.mock("../research-engine", () => ({ resolveConfig: vi.fn(() => ({})) }));
vi.mock("../logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));
vi.mock("../sanitize-error", () => ({ sanitizeError: (e: unknown) => String(e) }));

import { ingestCalendarEvent, listInternalReminders, processCalendarReminders, setCalendarSourceAuthorization } from "../proactive-reminders";
import { runAutonomyPulse } from "../autonomy-runner";
import { registerCalendarReadConnector, resetCalendarReadConnectorsForTest } from "../calendar-connectors";
import { logger } from "../logger";
import type { SyntheticCalendarEvent } from "../proactive-reminders";

const now = new Date("2026-12-21T12:00:00.000Z");
const event = (version: number, patch: Partial<{ startsAt: string; status: "confirmed" | "cancelled"; title: string; eventId: string }> = {}) => ({
  userId: "alice", sourceId: "campus-test", eventId: patch.eventId ?? "lecture-1", version,
  title: patch.title ?? "Software engineering lecture",
  startsAt: patch.startsAt ?? "2026-12-23T09:00:00.000Z",
  status: patch.status ?? "confirmed" as const,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  state.queueAvailable = true;
  state.events = [];
  resetCalendarReadConnectorsForTest();
  registerCalendarReadConnector({ sourceId: "campus-test", listChangedEvents: async userId =>
    (state.events as SyntheticCalendarEvent[]).filter(item => item.userId === userId) });
  state.db = new Database(":memory:");
  state.db.exec("CREATE TABLE autonomy_settings(user_id TEXT PRIMARY KEY,enabled INTEGER NOT NULL DEFAULT 0);");
  state.db.exec("CREATE TABLE autonomy_event_sources(user_id TEXT NOT NULL,source_id TEXT NOT NULL,enabled INTEGER NOT NULL,created_at TEXT,updated_at TEXT,PRIMARY KEY(user_id,source_id));");
  state.db.exec("CREATE TABLE calendar_event_inbox(user_id TEXT NOT NULL,source_id TEXT NOT NULL,event_id TEXT NOT NULL,event_version INTEGER NOT NULL,title TEXT NOT NULL,starts_at TEXT NOT NULL,event_status TEXT NOT NULL,observed_at TEXT NOT NULL,processed_version INTEGER NOT NULL DEFAULT 0,decision_reason TEXT,PRIMARY KEY(user_id,source_id,event_id));");
  state.db.exec("CREATE TABLE internal_reminders(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,source_id TEXT NOT NULL,event_id TEXT NOT NULL,event_version INTEGER NOT NULL,title TEXT NOT NULL,starts_at TEXT NOT NULL,remind_at TEXT NOT NULL,status TEXT NOT NULL,decision_reason TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(user_id,source_id,event_id));");
  state.db.prepare("INSERT INTO autonomy_settings(user_id,enabled) VALUES('alice',1)").run();
  setCalendarSourceAuthorization("alice", "campus-test", true);
});
afterEach(() => { state.db.close(); vi.useRealTimers(); });

describe("proactive synthetic calendar to internal reminder path", () => {
  it("detects an important change in a background pulse and writes one internal reminder", async () => {
    state.events = [event(1)];
    await runAutonomyPulse();
    expect(listInternalReminders("alice")).toHaveLength(1);
    expect(listInternalReminders("alice")[0]).toMatchObject({ event_version: 1, status: "scheduled", decision_reason: "important_event_changed" });
  });

  it("is idempotent across repeated deliveries and ignores stale versions", async () => {
    state.events = Array.from({ length: 10 }, () => event(2));
    await runAutonomyPulse();
    const reminderId = listInternalReminders("alice")[0]?.id;
    state.events = [event(1, { title: "Old lecture title" })];
    await runAutonomyPulse();
    expect(listInternalReminders("alice")).toHaveLength(1);
    expect(listInternalReminders("alice")[0]).toMatchObject({ id: reminderId, event_version: 2 });
  });

  it("updates the existing reminder when event time changes", () => {
    ingestCalendarEvent(event(1), now.toISOString());
    processCalendarReminders(now);
    const first = listInternalReminders("alice")[0];
    ingestCalendarEvent(event(2, { startsAt: "2026-12-24T10:30:00.000Z" }), "2026-12-21T12:05:00.000Z");
    expect(processCalendarReminders(new Date("2026-12-21T12:05:00.000Z"))).toMatchObject({ updated: 1, created: 0 });
    expect(listInternalReminders("alice")).toHaveLength(1);
    expect(listInternalReminders("alice")[0]).toMatchObject({ id: first?.id, event_version: 2, starts_at: "2026-12-24T10:30:00.000Z", decision_reason: "event_time_or_details_changed" });
  });

  it("stays quiet for out-of-window events and records the reason", async () => {
    state.events = [event(1, { startsAt: "2027-02-01T10:00:00.000Z" })];
    // Exercise the background read connector, not a direct event injection.
    await runAutonomyPulse();
    expect(processCalendarReminders(now)).toMatchObject({ created: 0, quiet: 0 });
    expect(listInternalReminders("alice")).toEqual([]);
    expect((state.db.prepare("SELECT decision_reason FROM calendar_event_inbox").get() as { decision_reason: string }).decision_reason).toBe("outside_seven_day_window");
  });

  it("cancels a previously scheduled reminder when a change moves the event beyond the decision window", () => {
    ingestCalendarEvent(event(1), now.toISOString());
    processCalendarReminders(now);
    ingestCalendarEvent(event(2, { startsAt: "2027-02-01T10:00:00.000Z" }), "2026-12-21T12:05:00.000Z");
    expect(processCalendarReminders(new Date("2026-12-21T12:05:00.000Z"))).toMatchObject({ cancelled: 1 });
    expect(listInternalReminders("alice")[0]).toMatchObject({ status: "cancelled", event_version: 2, decision_reason: "outside_seven_day_window" });
  });

  it("revisits a distant event when it enters the window without a new source version", () => {
    ingestCalendarEvent(event(1, { startsAt: "2027-01-01T12:00:00.000Z" }), now.toISOString());
    processCalendarReminders(now);
    expect(listInternalReminders("alice")).toHaveLength(0);
    expect(processCalendarReminders(new Date("2026-12-25T12:00:00.000Z"))).toMatchObject({ created: 1 });
    expect(processCalendarReminders(new Date("2026-12-25T12:01:00.000Z"))).toMatchObject({ created: 0, updated: 0 });
    expect(listInternalReminders("alice")).toHaveLength(1);
  });

  it("reuses the reminder when a postponed event becomes eligible again", () => {
    ingestCalendarEvent(event(1), now.toISOString());
    processCalendarReminders(now);
    const id = listInternalReminders("alice")[0].id;
    ingestCalendarEvent(event(2, { startsAt: "2027-01-01T12:00:00.000Z" }), now.toISOString());
    processCalendarReminders(now);
    expect(processCalendarReminders(new Date("2026-12-25T12:00:00.000Z"))).toMatchObject({ updated: 1 });
    expect(listInternalReminders("alice")).toMatchObject([{ id, status: "scheduled", event_version: 2 }]);
  });

  it("expires scheduled reminders when their event starts, without another delivery", () => {
    ingestCalendarEvent(event(1), now.toISOString());
    processCalendarReminders(now);
    processCalendarReminders(new Date("2026-12-23T09:00:00.000Z"));
    expect(listInternalReminders("alice")[0]).toMatchObject({ status: "expired", decision_reason: "event_already_started" });
  });

  it("restores an eligible reminder after source authorization is reenabled", () => {
    ingestCalendarEvent(event(1), now.toISOString());
    processCalendarReminders(now);
    setCalendarSourceAuthorization("alice", "campus-test", false);
    processCalendarReminders(now);
    setCalendarSourceAuthorization("alice", "campus-test", true);
    expect(processCalendarReminders(now)).toMatchObject({ updated: 1 });
    expect(listInternalReminders("alice")).toMatchObject([{ status: "scheduled", event_version: 1 }]);
  });

  it("cancels the reminder after event cancellation or source revocation", () => {
    ingestCalendarEvent(event(1), now.toISOString());
    processCalendarReminders(now);
    ingestCalendarEvent(event(2, { status: "cancelled" }), "2026-12-21T12:05:00.000Z");
    expect(processCalendarReminders(new Date("2026-12-21T12:05:00.000Z"))).toMatchObject({ cancelled: 1 });
    expect(listInternalReminders("alice")[0]?.status).toBe("cancelled");

    ingestCalendarEvent(event(1, { eventId: "exam-2" }), "2026-12-21T12:10:00.000Z");
    processCalendarReminders(new Date("2026-12-21T12:10:00.000Z"));
    setCalendarSourceAuthorization("alice", "campus-test", false);
    expect(processCalendarReminders(new Date("2026-12-21T12:15:00.000Z"))).toMatchObject({ cancelled: 1 });
    expect(listInternalReminders("alice")).toHaveLength(2);
    expect(listInternalReminders("alice").every(reminder => reminder.status === "cancelled")).toBe(true);
  });

  it("rejects timestamps without a timezone and ignores an event when autonomy is disabled", () => {
    expect(() => ingestCalendarEvent(event(1, { startsAt: "2026-12-23T09:00:00" }), now.toISOString())).toThrow("explicit timezone");
    state.db.prepare("UPDATE autonomy_settings SET enabled=0 WHERE user_id='alice'").run();
    expect(ingestCalendarEvent(event(1), now.toISOString())).toBe(true);
    expect(processCalendarReminders(now)).toMatchObject({ created: 0, quiet: 1 });
    expect(listInternalReminders("alice")).toEqual([]);
  });

  it("keeps an event pending through Redis outage and handles it once after recovery", async () => {
    state.events = [event(1)];
    state.queueAvailable = false;
    await expect(runAutonomyPulse()).rejects.toThrow("Redis");
    expect(listInternalReminders("alice")).toEqual([]);
    state.queueAvailable = true;
    await runAutonomyPulse();
    expect(listInternalReminders("alice")).toHaveLength(1);
  });

  it("continues processing other owners and pending reminders when a connector fails", async () => {
    state.db.prepare("INSERT INTO autonomy_settings(user_id,enabled) VALUES('bob',1)").run();
    setCalendarSourceAuthorization("bob", "campus-test", true);
    resetCalendarReadConnectorsForTest();
    registerCalendarReadConnector({ sourceId: "campus-test", listChangedEvents: async userId => {
      if (userId === "alice") throw new Error("private token must not be logged");
      return [{ ...event(1), userId: "bob" }];
    } });
    ingestCalendarEvent(event(1), now.toISOString());
    await runAutonomyPulse();
    expect(listInternalReminders("alice")).toHaveLength(1);
    expect(listInternalReminders("bob")).toHaveLength(1);
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      { sourceId: "campus-test", userId: "alice" }, "Calendar connector poll failed",
    );
  });

  it("lists reminders only for their owner", () => {
    state.db.prepare("INSERT INTO autonomy_settings(user_id,enabled) VALUES('bob',1)").run();
    setCalendarSourceAuthorization("bob", "campus-test", true);
    ingestCalendarEvent(event(1), now.toISOString());
    ingestCalendarEvent({ ...event(1), userId: "bob", title: "Private exam" }, now.toISOString());
    processCalendarReminders(now);
    expect(listInternalReminders("alice")).toMatchObject([{ user_id: "alice", title: "Software engineering lecture" }]);
    expect(listInternalReminders("bob")).toMatchObject([{ user_id: "bob", title: "Private exam" }]);
  });
});
