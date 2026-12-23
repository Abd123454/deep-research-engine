import { randomUUID } from "node:crypto";
import { getDb } from "./db";

export type SyntheticCalendarEvent = {
  userId: string;
  sourceId: string;
  eventId: string;
  version: number;
  title: string;
  startsAt: string;
  status: "confirmed" | "cancelled";
};

const MAX_LOOKAHEAD_MS = 7 * 24 * 60 * 60_000;
const REMINDER_LEAD_MS = 24 * 60 * 60_000;

export function listAuthorizedCalendarSourceOwners(sourceId: string): string[] {
  const rows = getDb().prepare(`SELECT s.user_id FROM autonomy_event_sources s
    JOIN autonomy_settings a ON a.user_id=s.user_id
    WHERE s.source_id=? AND s.enabled=1 AND a.enabled=1 ORDER BY s.user_id`).all(sourceId) as Array<{ user_id: string }>;
  return rows.map(row => String(row.user_id));
}

/** Enable or revoke one source for one owner. Test connector only; this is not OAuth. */
export function setCalendarSourceAuthorization(userId: string, sourceId: string, enabled: boolean): void {
  if (!userId.trim() || !sourceId.trim()) throw new Error("Owner and source are required");
  const now = new Date().toISOString();
  getDb().prepare(`INSERT INTO autonomy_event_sources(user_id,source_id,enabled,created_at,updated_at)
    VALUES(?,?,?,?,?) ON CONFLICT(user_id,source_id) DO UPDATE SET enabled=excluded.enabled,updated_at=excluded.updated_at`)
    .run(userId, sourceId, enabled ? 1 : 0, now, now);
}

/** Persist only a strictly newer, validated source version. A stale delivery is ignored. */
export function ingestCalendarEvent(event: SyntheticCalendarEvent, observedAt = new Date().toISOString()): boolean {
  if (!event.userId.trim() || !event.sourceId.trim() || !event.eventId.trim()) throw new Error("Event identity is required");
  if (!Number.isSafeInteger(event.version) || event.version < 1) throw new Error("Event version must be a positive integer");
  if (event.title.length > 200 || event.title.trim().length === 0) throw new Error("Event title is invalid");
  const hasExplicitTimezone = (value: string) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/i.test(value);
  const startsAt = new Date(event.startsAt);
  const observed = new Date(observedAt);
  if (!hasExplicitTimezone(event.startsAt) || !hasExplicitTimezone(observedAt) ||
      !Number.isFinite(startsAt.getTime()) || !Number.isFinite(observed.getTime())) {
    throw new Error("Event timestamps must be ISO-8601 dates with an explicit timezone");
  }
  if (event.status !== "confirmed" && event.status !== "cancelled") throw new Error("Unsupported event status");

  const db = getDb();
  return db.transaction(() => {
    const source = db.prepare("SELECT enabled FROM autonomy_event_sources WHERE user_id=? AND source_id=?")
      .get(event.userId, event.sourceId) as { enabled?: number } | undefined;
    if (!source || Number(source.enabled) !== 1) return false;
    const existing = db.prepare("SELECT event_version FROM calendar_event_inbox WHERE user_id=? AND source_id=? AND event_id=?")
      .get(event.userId, event.sourceId, event.eventId) as { event_version: number } | undefined;
    if (existing && Number(existing.event_version) >= event.version) return false;
    db.prepare(`INSERT INTO calendar_event_inbox(user_id,source_id,event_id,event_version,title,starts_at,event_status,observed_at,processed_version,decision_reason)
      VALUES(?,?,?,?,?,?,?,?,0,NULL) ON CONFLICT(user_id,source_id,event_id) DO UPDATE SET
      event_version=excluded.event_version,title=excluded.title,starts_at=excluded.starts_at,
      event_status=excluded.event_status,observed_at=excluded.observed_at`)
      .run(event.userId, event.sourceId, event.eventId, event.version, event.title.trim(), startsAt.toISOString(), event.status, observed.toISOString());
    return true;
  }).immediate();
}

/**
 * Background-only decision pass. It writes an internal reminder row, never calls
 * a messaging provider. Autonomy setting + source grant are checked at execution.
 */
export function processCalendarReminders(now = new Date()): { created: number; updated: number; cancelled: number; quiet: number } {
  const db = getDb();
  return db.transaction(() => {
    const timestamp = now.toISOString();
    const pending = db.prepare(`SELECT e.*,s.enabled AS source_enabled,a.enabled AS autonomy_enabled FROM calendar_event_inbox e
      JOIN autonomy_event_sources s ON s.user_id=e.user_id AND s.source_id=e.source_id
      JOIN autonomy_settings a ON a.user_id=e.user_id
      WHERE e.event_version>e.processed_version
        OR (s.enabled=1 AND a.enabled=1 AND e.event_status='confirmed'
          AND e.decision_reason='outside_seven_day_window' AND e.starts_at<=?)
        OR (s.enabled=1 AND a.enabled=1 AND e.event_status='confirmed'
          AND e.decision_reason IN ('source_authorization_revoked','autonomy_disabled')
          AND e.starts_at>?)
        OR EXISTS (SELECT 1 FROM internal_reminders r WHERE r.user_id=e.user_id
          AND r.source_id=e.source_id AND r.event_id=e.event_id
          AND r.status='scheduled' AND r.starts_at<=?)
        OR ((s.enabled=0 OR a.enabled=0) AND EXISTS (
          SELECT 1 FROM internal_reminders r WHERE r.user_id=e.user_id AND r.source_id=e.source_id
            AND r.event_id=e.event_id AND r.status='scheduled'
        ))
      ORDER BY e.observed_at ASC,e.event_version ASC`).all(
        new Date(now.getTime() + MAX_LOOKAHEAD_MS).toISOString(), timestamp, timestamp,
      ) as Array<Record<string, unknown>>;
    const stats = { created: 0, updated: 0, cancelled: 0, quiet: 0 };

    for (const row of pending) {
      const owner = String(row.user_id), sourceId = String(row.source_id), eventId = String(row.event_id);
      const version = Number(row.event_version), startsAt = new Date(String(row.starts_at));
      const status = String(row.event_status);
      const sourceEnabled = Number(row.source_enabled) === 1;
      const autonomyEnabled = Number(row.autonomy_enabled) === 1;
      const existing = db.prepare(`SELECT id,event_version,status,decision_reason FROM internal_reminders
        WHERE user_id=? AND source_id=? AND event_id=?`).get(owner, sourceId, eventId) as
        { id: string; event_version: number; status: string; decision_reason?: string } | undefined;
      let reason: string;

      if (!sourceEnabled || !autonomyEnabled) {
        reason = !sourceEnabled ? "source_authorization_revoked" : "autonomy_disabled";
        if (existing?.status === "scheduled") {
          db.prepare("UPDATE internal_reminders SET status='cancelled',decision_reason=?,updated_at=? WHERE id=?")
            .run(reason, timestamp, existing.id);
          stats.cancelled++;
        } else stats.quiet++;
      } else if (status === "cancelled") {
        if (existing && existing.status === "scheduled") {
          db.prepare("UPDATE internal_reminders SET event_version=?,status='cancelled',decision_reason=?,updated_at=? WHERE id=?")
            .run(version, "source_event_cancelled", timestamp, existing.id);
          stats.cancelled++;
        } else stats.quiet++;
        reason = "source_event_cancelled";
      } else if (!Number.isFinite(startsAt.getTime()) || startsAt.getTime() <= now.getTime()) {
        if (existing?.status === "scheduled") {
          db.prepare("UPDATE internal_reminders SET event_version=?,status='expired',decision_reason=?,updated_at=? WHERE id=?")
            .run(version, "event_already_started", timestamp, existing.id);
        }
        reason = "event_already_started";
        stats.quiet++;
      } else if (startsAt.getTime() - now.getTime() > MAX_LOOKAHEAD_MS) {
        if (existing?.status === "scheduled") {
          db.prepare("UPDATE internal_reminders SET event_version=?,status='cancelled',decision_reason=?,updated_at=? WHERE id=?")
            .run(version, "outside_seven_day_window", timestamp, existing.id);
          stats.cancelled++;
        } else stats.quiet++;
        reason = "outside_seven_day_window";
      } else {
        const remindAt = new Date(Math.max(now.getTime(), startsAt.getTime() - REMINDER_LEAD_MS)).toISOString();
        if (existing) {
          if (existing.status === "scheduled" && Number(existing.event_version) < version) {
            db.prepare(`UPDATE internal_reminders SET event_version=?,title=?,starts_at=?,remind_at=?,
              decision_reason='event_time_or_details_changed',updated_at=? WHERE id=?`)
              .run(version, String(row.title), startsAt.toISOString(), remindAt, timestamp, existing.id);
            stats.updated++;
            reason = "updated_existing_reminder";
          } else if ((existing.status === "cancelled" &&
            ["outside_seven_day_window", "source_authorization_revoked", "autonomy_disabled", "source_event_cancelled"].includes(existing.decision_reason ?? "") &&
            (existing.decision_reason !== "source_event_cancelled" || Number(existing.event_version) < version)) ||
            (existing.status === "expired" && existing.decision_reason === "event_already_started" && Number(existing.event_version) < version)) {
            db.prepare(`UPDATE internal_reminders SET event_version=?,title=?,starts_at=?,remind_at=?,
              status='scheduled',decision_reason='event_became_eligible',updated_at=? WHERE id=?`)
              .run(version, String(row.title), startsAt.toISOString(), remindAt, timestamp, existing.id);
            stats.updated++;
            reason = "event_became_eligible";
          } else {
            reason = "duplicate_or_non_reactivating_version";
            stats.quiet++;
          }
        } else {
          db.prepare(`INSERT INTO internal_reminders(id,user_id,source_id,event_id,event_version,title,starts_at,remind_at,status,decision_reason,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,?, 'scheduled','important_event_changed',?,?)`)
            .run(randomUUID(), owner, sourceId, eventId, version, String(row.title), startsAt.toISOString(), remindAt, timestamp, timestamp);
          stats.created++;
          reason = "important_event_changed";
        }
      }
      db.prepare(`UPDATE calendar_event_inbox SET processed_version=?,decision_reason=?
        WHERE user_id=? AND source_id=? AND event_id=? AND event_version=?`)
        .run(version, reason, owner, sourceId, eventId, version);
    }
    return stats;
  }).immediate();
}

export function listInternalReminders(userId: string, limit = 100): Array<Record<string, unknown>> {
  const safeLimit = Number.isSafeInteger(limit) ? Math.max(1, Math.min(limit, 100)) : 100;
  return getDb().prepare(`SELECT id,user_id,source_id,event_id,event_version,title,starts_at,remind_at,status,decision_reason,created_at,updated_at
    FROM internal_reminders WHERE user_id=?
    ORDER BY CASE WHEN status='scheduled' THEN 0 ELSE 1 END, starts_at ASC LIMIT ?`).all(userId, safeLimit) as Array<Record<string, unknown>>;
}
