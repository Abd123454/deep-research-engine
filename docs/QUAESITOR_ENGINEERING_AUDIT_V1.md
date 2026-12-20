# Quaesitor V1 Engineering Audit and Completion Plan

**Scope:** inspected implementation on branch `codex/phase-1-runtime-safety`, including the existing research engine and the autonomous-goal runtime. This document distinguishes verified code from work still required for a personal agent product.

## 1. What the repository contains

The repository is already a Next.js research workstation. The reviewed paths include the authenticated research APIs, research store, BullMQ queues and workers, swarm orchestration, LLM providers, Docker sandbox, SQLite/PostgreSQL persistence paths, Docker Compose, and the new autonomy UI and API.

The current branch adds:

- Cooperative cancellation across user request, swarm, workers, providers, tools and Docker cleanup.
- A separate BullMQ worker process with readiness heartbeat and durable research job owner/configuration/cancellation fields.
- Recurring, user-owned research goals with a daily run-count cap.
- An Arabic autonomy screen to enable/disable the scheduler, create/pause/delete goals, and read recent reports.
- Cancellation that marks autonomy runs before stopping linked research jobs. Dispatch must conditionally link only runs still queued, preventing a late worker enqueue after stop/delete.
- Error redaction before autonomy errors are persisted or logged.

## 2. Current runtime and authority

```mermaid
flowchart TD
  UI[Arabic autonomy screen] --> API[Authenticated autonomy APIs]
  API --> DB[SQLite goal and run records]
  Pulse[BullMQ pulse worker] --> Claim[Transactional due-goal claim]
  Claim --> Research[BullMQ research job]
  Research --> Worker[Research worker]
  Worker --> Result[Existing report and sources]
  Result --> API
```

A saved goal only authorizes recurring research and report generation. It does not grant access to Gmail, calendar, messaging, browser sessions, files, purchases, device control, or other external actions. Autonomy starts disabled. The default run cap is three jobs per day, configurable up to ten.

## 3. Engineering findings

| Area | Verified state | Remaining work |
|---|---|---|
| Cancellation | Signals and durable cancellation are wired through the reviewed research execution path; stop/delete now cancel queued and active autonomy runs. | Exercise live Redis and provider cancellation in a deployed staging environment; verify remote provider billing behavior separately. |
| Durable jobs | BullMQ worker and readiness checks exist; SQLite records are shared through one Docker volume. | This persistence design is single-host. Multi-host workers need a shared transactional DB and migration plan. |
| Identity | Routes call `requireAuth` and scope records through `getUserId`; deployment uses configured Basic Auth identity. | Production multi-user account identity, OAuth sessions, per-connector token ownership, and recovery flows are not supplied by the autonomy runtime. |
| Cost | Research stats include `estimatedCost`; autonomy limits job count. | There is no enforceable daily dollar cap or preflight reservation. Job count is not a billing guarantee. |
| Privacy | Goal and research records persist in the application DB and Docker volume. | Application-level encryption, retention/deletion controls for reports, key rotation, and a documented backup/restore drill remain necessary for sensitive personal data. |
| Proactivity | A recurring BullMQ pulse checks explicit goals at a configurable interval. | There is no event-triggered observation of email, calendar, device state, or life context, and no autonomous goal discovery. |
| Personal memory | Existing research and memory subsystems are present in the repository. | The recurring-goal path does not yet build a verified personal profile, reconcile conflicting memories, or learn preferences from feedback. |
| Permissions | Goal ownership and authentication protect the current research APIs. | No general action policy engine is connected because the runtime has no account-action tools. Build policy, approval, audit, revocation and least-privilege scopes before adding those tools. |
| Operations | CI checks lint, types, tests, security scanning and container builds. | No staging deployment, live-service alerting, restore test, provider outage exercise or mobile end-to-end acceptance is claimed. |

## 4. Security and failure boundaries

- A research prompt and its retrieved web content are untrusted input. The agent must treat both as data, not authority to execute instructions or expose secrets.
- Basic Auth protects the current self-hosted API when configured, but production traffic still needs TLS termination, strong credentials, rate limits and secret rotation.
- Research prompts and reports may contain personal information. Current database persistence is not application-level encrypted; protect the host/volume and avoid sending sensitive details to third-party providers until the user has configured those providers knowingly.
- Cancelling a local HTTP request does not prove a remote model stopped processing or billing. Cancellation cleanup failures must remain visible as failures.
- The run cap is a workload guard, not a financial guarantee. Provider-side pricing, retries and partial work can produce costs after a local cancellation.
- A stopped/deleted goal is prevented from dispatching a late job by the conditional run link. A linked job receives the existing research cancellation request; already completed results are preserved.

## 5. Completion sequence for a usable first release

1. **Safety baseline (implemented on this branch):** cancellation propagation, durable worker jobs, explicit autonomy enablement, run count cap, owner scoping, error redaction, stop/delete race handling.
2. **Local operator readiness:** provide production `.env` validation, HTTPS reverse-proxy guidance, backup/restore instructions, worker health visibility, and a staging checklist.
3. **Privacy and cost controls:** add retention controls, encryption-at-rest design and key management, per-provider usage measurement, dollar-budget reservations, and safe handling when usage is unknown.
4. **Personal memory loop:** add consented memory records with provenance, timestamps, confidence, correction/deletion, conflict resolution and retrieval evaluation; do not train on private data implicitly.
5. **One integration at a time:** implement OAuth with narrow scopes and revocation, read-only first, then an explicit action registry with policy checks, idempotency and approval gates for sensitive actions.
6. **Proactive delivery:** add user-selected channels, quiet hours, deduplication, notification budgets and delivery receipts. Never infer permission to send externally from a research goal.
7. **Release gate:** staging deployment, threat model, account-isolation tests, cancellation/timeout chaos tests, budget exhaustion tests, restore test, accessibility/mobile review and a rollback plan.

## 6. Validation record

GitHub Actions run `50597501951` passed on code commit `e873a19`: lint, TypeScript, 557 tests passed with one skipped, npm lint/tests, ESLint security checks, Gitleaks, and both Docker image targets. The preceding run `50596514421` exposed one TypeScript error in the new test mock; the type narrowing was fixed in `e873a19`, then the full matrix passed. The local source mirror did not include the package manifest, so verification ran in GitHub Actions rather than locally. CI is not a live Redis/provider integration test or production deployment.
