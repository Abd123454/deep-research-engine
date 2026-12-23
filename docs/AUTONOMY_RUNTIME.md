> **Review note:** this describes recurring research, not a complete personal agent or confirmed notification delivery. See [current status](review_2026_12_23/01_STATUS_AND_GAPS_AR.md).

# Quaesitor Autonomy Runtime v1

## Scope

This runtime turns explicit user goals into recurring, source-backed research jobs. It is the first always-on personal-agent loop built on the existing research engine; it does not silently obtain account access or perform irreversible actions.

## Runtime flow

1. The authenticated user creates a goal with a title, instruction and interval.
2. Autonomy stays disabled until the user enables it through `PATCH /api/autonomy/settings`.
3. The BullMQ worker schedules one pulse every five minutes (configurable with `AUTONOMY_PULSE_INTERVAL_MS`).
4. A transaction claims due goals, reserves the daily run slot and advances `next_run_at` before dispatch. This prevents duplicate claims across worker restarts.
5. Each claimed goal becomes a normal research job. Existing ownership checks, cancellation, status, report and source verification remain in use.
6. `GET /api/autonomy/runs` joins the run to its research job so the user can inspect its progress and report.

## API

- `GET /api/autonomy/settings` — read per-user autonomy state.
- `PATCH /api/autonomy/settings` — explicitly enable/disable autonomy and set `maxRunsPerDay` (1–10; default 3). Disabling cancels queued and in-flight autonomy research jobs through the existing research cancellation path.
- `GET /api/autonomy/goals` and `POST /api/autonomy/goals` — list or create goals.
- `PATCH /api/autonomy/goals/:id` and `DELETE /api/autonomy/goals/:id` — update or remove an owned goal. Deleting a goal cancels its queued and in-flight run; pausing it prevents future runs while an already-running job can finish.
- `GET /api/autonomy/runs?limit=30` — inspect recent queued research runs and linked results.

All routes require the repository's configured authentication and scope reads/writes by the resolved user ID.

## Cost and safety boundary

- New settings default to disabled, so adding a goal alone does not consume model/search quota.
- Once enabled, the worker dispatches at most three runs per user per day by default; the setting is capped at ten.
- The run cap limits volume, but it is not a strict dollar budget because model pricing and provider-side billing vary. Per-run research cost remains visible in the linked research job.
- Goals currently authorize research and reports only. Device control, sending messages, purchases, account changes and other external side effects remain outside this runtime.
- SQLite goal/run data uses the same shared single-host volume as research jobs. Multi-host deployment requires migrating these tables and claim transactions to a shared transactional database.

## Operations

The `research-worker` Compose service also runs the autonomy pulse worker. Redis must be healthy. A stale or missing worker means no pulse is processed; BullMQ retains scheduled work for the next available worker. To pause all automatic work for a user, disable autonomy through the settings API. To pause one goal, set its status to `paused`.
