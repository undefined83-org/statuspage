# Statuspage

Self-host a public status page with scheduled maintenance, incident history,
uptime charts, RSS and Atom feeds, and a REST API. A separate service runs
health checks and delivers notifications.

- Health checks that confirm an outage with several attempts before they report it
- Incidents by hand, from the admin screen or through the REST API
- One-off and recurring maintenance windows
- Updates by email, RSS, Atom, webhook, Slack, Discord and Telegram
- A status badge for your README or website
- Sign-in through any OpenID Connect provider

<table>
  <tr>
    <td width="68%"><img src="docs/images/page.webp" alt="A status page during an incident: the affected service, planned maintenance and 90 days of uptime for four services"></td>
    <td><img src="docs/images/phone.webp" alt="The same page on a phone"></td>
  </tr>
</table>

[Documentation](docs/src/content/docs/) · [Public source](https://github.com/undefined83-org/statuspage)

## Self-host

One machine with Docker is enough. This starts the page with its checks, a sign-in and HTTPS:

```sh
cd self-host
sh setup.sh status.example.com you@example.com   # without arguments: try it on https://status.localhost
docker compose up -d
```

See [Self-host](docs/src/content/docs/getting-started/self-host.md) for updates, backups, mail
and other sign-in providers.

## Run the demo

Install Docker with Compose. From a fresh checkout, copy `.env.example` to
`.env`. Set STATUS_PAGE_ADMIN_TOKEN and LOCAL_SUBSCRIBER_TOKEN_KEY separately
using two runs of `openssl rand -hex 32`. Keep these values private.

```sh
docker compose up --build
```

Open [the local demo](http://localhost:8080/demo). The demo uses a local
PostgreSQL database and test mail settings. Do not use its defaults in production.

## Build from source

Use Node 22.13 or later and PostgreSQL 16. No private npm registry is needed.

```sh
npm ci --ignore-scripts
npm run build -w web
npm run build -w admin
```

See [local development](docs/src/content/docs/developer/local-development.md)
for migrations, seed data and tests. The SvelteKit web server serves the
public site, API, event streams and admin interface. The web and background
processes share database and domain logic in core. See the [OpenAPI specification](openapi.json).

## TypeScript admin CLI

```sh
status-admin token create --name agent-reader --scope read --page <page-id-or-slug> \
  [--expires YYYY-MM-DD] [--actor <operator>]
status-admin token create --name sre-isolated --scope incident:write --page <page-id-or-slug> \
  --reporter-agent-id <agent-id> --reporter-name SRE [--expires YYYY-MM-DD] [--actor <operator>]
```

`DATABASE_URL` is required. The page must already exist; `incident:write` requires
`--page` and grants incident API v1 access only on that page, with no admin access.
Reporter binding is optional; when supplied, both nonempty fields are required and
stored as `{agentId, name}`. Requests inherit this attribution and cannot change it.
A page-bound `read` token grants only GET access to `/api/nextao/v1` on its page,
selected by the matching `X-Status-Page-Id` UUID. It cannot write incidents, assert a
reporter, or access admin routes. Unbound `read` tokens retain their existing
behavior and cannot access this API. Reporter flags remain `incident:write` only;
`admin` accepts neither `--page` nor reporter flags.
The secret is printed once; retain it privately.


## Scheduled and recurring maintenance

A maintenance is a ONE-OFF window (the operator moves it scheduled → in
progress → verifying → completed) or a SERIES: the same create/update calls
with an `rrule`, where `scheduled_start`..`scheduled_end` is the first window.

- **Rules:** `FREQ=DAILY` or `FREQ=WEEKLY;BYDAY=MO,…` (any subset of MO..SU),
  each with optional `INTERVAL=1..99`. Anything else is a 400 whose body starts
  with a stable code (`rrule_unsupported_freq`, `rrule_unsupported_part`,
  `rrule_weekly_needs_byday`, `rrule_start_not_on_byday`,
  `rrule_window_overlaps`, …). Stored in canonical form.
- **Occurrences** are computed in UTC from the first window — never stored ahead
  of time. A series is `scheduled` (active) or `completed` (ended:
  `PATCH /api/v1/maintenances/{id}` with `status: completed`); its occurrences
  are in progress by the clock.
- **Public page:** per active series, the occurrence in progress and the next
  one starting within 7 days. Each api instance runs a maintenance clock
  (15 s) that pushes the SSE `maintenances` frame when an occurrence starts or
  ends.
- **History:** `maintenance_occurrences` records windows that happened (the
  Kener import fills it; `GET /api/v1/maintenances/{id}/occurrences`). The
  90-day series carries `maintenance_seconds` per day from one-off windows that
  started, recorded occurrences and the occurrence in progress; it never changes
  a day's status. `DELETE` on a series with recorded history is a 409 — end it
  instead.
- **Mail:** a series is mailed when announced, when its schedule changes, when
  re-activated and when it ends — never per occurrence.
- **Kener cutover:** `status-admin import-kener-maintenance` — see
  [docs/KENER-MAINTENANCE-IMPORT.md](docs/KENER-MAINTENANCE-IMPORT.md).
  Decision record: [ADR-0003](docs/adr/0003-recurring-maintenance.md).

## Email notifications

Subscribers sign up per page with double opt-in and choose components (or the
whole page); verified subscribers are emailed when an incident is created,
updated or resolved and when a maintenance is scheduled, started or completed —
if any affected component is one they chose, or the event is page-wide. A
recurring series is mailed on announce / schedule change / end only, never per
occurrence (above).

- **Public API** (no credential; tokens are the capability):
  `POST /api/v1/subscribe` `{page: <slug>, email, component_ids?}` → 202 for every
  outcome; `GET|POST /api/v1/subscribe/confirm/{token}` and
  `GET|POST /api/v1/subscribe/unsubscribe/{token}` — the GET shows a button and
  changes nothing, the POST acts (and is the RFC 8058 one-click target).
- **Delivery** is handled by the separate Node service. It drains the
  `notification_outbox` table the api fills in the same transaction as each
  event: one row per subscriber × event × kind, retried with backoff, then
  `failed`.
- **Operators**: `GET /api/v1/pages/{id}/notifications` (counts + rows needing
  attention, no addresses), `POST /api/v1/notifications/{id}/retry|cancel`,
  `POST /api/v1/pages/{id}/notifications/retry-failed`; the admin UI shows the
  same under "Subscriber notifications".
- **Worker configuration** (environment; secrets are references, never values —
  a literal `STATUS_PAGE_SMTP_PASSWORD` or `STATUS_PAGE_SUBSCRIBER_TOKEN_KEY` is
  refused):

  | Variable | Required | Meaning |
  |---|---|---|
  | `DATABASE_URL` | yes | the primary |
  | `STATUS_PAGE_PUBLIC_URL` | yes | `https://` origin the links point at |
  | `STATUS_PAGE_MAIL_FROM` | yes | sender, `Name <addr>` |
  | `STATUS_PAGE_SMTP_HOST` | yes | relay host |
  | `STATUS_PAGE_SMTP_PORT` | no | default 587 / 465 / 25 by TLS mode |
  | `STATUS_PAGE_SMTP_TLS` | no | `starttls` (default), `tls`, `none` (loopback relay only) |
  | `STATUS_PAGE_SMTP_USERNAME` | no | relay login (needs the password reference) |
  | `STATUS_PAGE_SMTP_PASSWORD_FILE` or `_ENV` | with a username | path to, or name of the variable holding, the relay password |
  | `STATUS_PAGE_SUBSCRIBER_TOKEN_KEY_FILE` or `_ENV` | yes | ≥ 32-byte key that signs confirm/unsubscribe links; keep it stable (rotating it breaks the unsubscribe links in mail already sent) |
  | `STATUS_PAGE_MAIL_RECIPIENT_DOMAINS` | no | comma list; when set, mail only to these domains |
  | `STATUS_PAGE_MAIL_TEST_MODE` | no | `1` = loopback SMTP sink only and reserved test domains (`*.test`, `example.com`, …) only |
  | `STATUS_PAGE_MAIL_MAX_ATTEMPTS` | no | default 5 (backoff 1 min doubling, capped at 1 h) |
  | `STATUS_PAGE_MAIL_POLL_SECONDS` | no | default 5 |

  The worker logs outbox ids, never addresses; stored errors are redacted of
  addresses and secrets. Restore implications: `docs/MIGRATION-RECOVERY.md`.

## Health-check contract

- `GET /healthz` is process liveness only. It returns `200 OK` while the API
  process can serve requests and must not be used to decide whether traffic can
  reach the service.
- `GET /readyz` is the traffic-readiness signal. It executes `SELECT 1` against
  the required PostgreSQL primary with a two-second total timeout. It returns
  `200 ready` only on success and `503 not ready` on timeout or database error;
  recovery is reflected by the next request without restarting the API.

Deployment routing and readiness probes must use `/readyz`. Process supervisors
may use `/healthz` for liveness/restart decisions.


## Source and licensing

Statuspage and the included [authentication SDK](vendor/auth/README.md)
are available under [AGPL-3.0-only](LICENSE). The Hanken Grotesk fonts use
the [SIL Open Font License](public/static/fonts/HankenGrotesk-OFL.txt).
Dependencies retain their own licenses.
