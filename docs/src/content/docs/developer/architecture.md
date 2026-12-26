---
title: Architecture
description: "Responsibilities, data model, key flows and the decisions behind them."
sidebar:
  order: 1
---

## Components and responsibilities

| Package | Path | Responsibility |
|---|---|---|
| `@status-page/core` | `core/` | Shared domain, used by web, service and the CLI: the database pool and transactions (`db.ts`), the migration runner (`migrate.ts`), reconciliation (`reconcile.ts`), freshness, daily rollups and uptime, maintenance recurrence (`maintenance.ts`), HTTP assertion parsing (`http_assertion.ts`, and `contabo_status.ts` with #39), API tokens, admin identities, subscriptions and notifications (`notify.ts`), Kener imports, and the `status-admin` CLI (`src/bin/status-admin.ts`) |
| `@status-page/service` | `service/` | The background process: scheduler (`scheduler.ts`), check queue (`claim.ts`), probes (`src/probe/http.ts`, `tcp.ts`, `tls.ts`, `dns.ts`), mail dispatch (`dispatch.ts`, `mail.ts`), background jobs on pg-boss (`jobs.ts`: the once-a-minute maintenance sweep in `core/src/maintenance_auto.ts`), configuration and secrets, the image entrypoint (`entrypoint.ts`) and process supervisor |
| `status-page-web` | `web/` | SvelteKit (adapter-node) behind an outer Node listener (`src/node-server.ts`) that applies security headers and rate limits to every response. Routing is in `src/hooks.server.ts`; server modules in `src/lib/server/` (`public-status.ts`, `admin.ts`, `incident-api.ts`, `oidc.ts`, `subscribe.ts`, `realtime.ts`, `history.ts`, `uptime.ts`) |
| `status-page-admin` | `admin/` | The admin single-page app, built static and served by web at `/admin` |
| Schema | `db/migrations/` | Reversible SQL migrations (0006 on); `db/seed.sql` is the local demo |

The image runs one command per container through `service/src/entrypoint.ts`: `web`,
`service`, `migrate`, `status-admin` or `import-monitors`. `web` and `service` migrate first,
then run their target under a supervisor that forwards signals and bounds shutdown.

## Data model

```mermaid
erDiagram
    pages ||--o{ component_groups : has
    pages ||--o{ components : has
    component_groups ||--o{ components : groups
    components ||--o{ status_sources : "checked by"
    status_sources ||--o{ component_checks : "queued as"
    status_sources ||--o{ component_checks_history : records
    components ||--o{ component_observation_days : "rolled up daily"
    pages ||--o{ incidents : has
    incidents ||--o{ incident_updates : timeline
    incidents }o--o{ components : "incident_components"
    pages ||--o{ maintenances : has
    maintenances }o--o{ components : "maintenance_components"
    maintenances ||--o{ maintenance_occurrences : "recorded history"
    pages ||--o{ subscribers : has
    subscribers ||--o{ subscriptions : prefers
    subscribers ||--o{ notification_outbox : "mail to"
    pages ||--o{ api_tokens : "scoped to (optional)"
    api_tokens ||--o{ incident_api_idempotency : "replays"
    pages ||--o{ audit_log : records
```

Every child row carries `page_id`, and links use composite `(id, page_id)` foreign keys, so a
row can never point across pages. `admin_users` holds OIDC identities, their admin flag
and a session epoch used to revoke sessions. `component_observation_days` is maintained by
statement triggers on `component_checks_history`.

## Key flows

### A check changes a component's status

```mermaid
sequenceDiagram
    participant Sch as service scheduler
    participant Q as component_checks
    participant Pr as service probe
    participant H as component_checks_history
    participant C as components
    participant Web as web (LISTEN page_events)
    participant B as Browser (EventSource)
    Sch->>Q: every 5 s, enqueue due sources (advisory lock)
    Pr->>Q: every 1 s, claim up to 16 (FOR UPDATE SKIP LOCKED)
    Pr->>Pr: probe, one retry on down
    Pr->>H: delete claim, insert result (one statement)
    Pr->>C: lock row, override or worst latest result
    C-->>Web: pg_notify page_events (if changed)
    Web-->>B: event component-<id>, overall
```

### An agent writes an incident

```mermaid
sequenceDiagram
    actor Agent
    participant Web as web /api/nextao/v1
    participant DB as PostgreSQL
    Agent->>Web: POST /incidents (Bearer, X-Status-Page-Id, Idempotency-Key)
    Web->>DB: verify token hash, scope and page
    Web->>DB: BEGIN, advisory lock on token/page/key
    Web->>DB: re-check token under row lock, look up stored key
    alt key seen with same digest
        Web-->>Agent: stored response, idempotency-replayed: true
    else new
        Web->>DB: insert incident, first update, links, audit, idempotency row
        Web->>DB: queue mail only if deliver_notifications
        Web->>DB: pg_notify page_events
        Web-->>Agent: 201 incident with freshness
    end
```

### Mail delivery

The admin API, the incident API (on request) and maintenance changes insert rows into
`notification_outbox` in the same transaction as the change. The service claims up to 20
due rows with a 120 s lease, sends them one by one with a stable `Message-ID`, and marks
them `sent`, or schedules a retry with exponential backoff until `failed`.

## Decisions

| Decision | Why | Alternatives rejected |
|---|---|---|
| Port the Rust backend to TypeScript on Node 22, one image, two processes (status-page#26, `docs/TS-PORT.md`) | One language with the SvelteKit front end; the operator's decision | Keep Rust Axum API plus a separate renderer |
| Keep the SQL migrations and SQLx's `_sqlx_migrations` table and lock id | The production database is adopted without a rewrite; old and new runners cannot race | A new migration tool and table |
| PostgreSQL as queue and event bus (`SKIP LOCKED`, `LISTEN/NOTIFY`) | No Redis or broker to run; transactions cover the change and its event | A message broker |
| Status = override, else worst latest result (ADR 0002) | Predictable, explainable from one row per source | Weighted or majority rules |
| Recurring maintenance computed in UTC, history recorded, never inferred (ADR 0003) | No unbounded tables, no daylight-saving surprises, no invented past | Materialising future occurrences |
| Statuspage-compatible public API | Existing clients and widgets keep working | A bespoke JSON shape |
| Mail through an outbox, at least once | A request never waits on SMTP; crashes do not lose mail | Sending inside the request |
| Secrets only by `_FILE` or `_ENV` reference | Literal secrets in manifests are refused at start | Plain environment values |

ADRs live in `docs/adr/` in the repository.
