---
title: API
description: "Every HTTP endpoint: public, admin, subscriptions, sign-in and the incident API for agents."
sidebar:
  order: 1
---

All endpoints are served by the `web` process. Paths for the public page below assume the
page served at the bare host; prefix `/<slug>` for any other page. The `status-admin` CLI is
on its own page: [CLI](/reference/cli/).

Every response carries security headers (CSP, HSTS, `X-Frame-Options: DENY`, `nosniff`).
Rate limits are per client IP, in fixed windows: 60 requests per 30 seconds
(counted by each server instance), and a separate budget of 60 per 10 seconds for `/api/v1` and
`/api/nextao/v1`. Subscribing is limited to 5 per minute as well. The last two are counted once
across all instances.
The page's own scripts and styles (`/_pub/immutable/`) do not count.
Over the limit: `429` with `retry-after`, the seconds until the window ends.

## Health

| Endpoint | Response |
|---|---|
| `GET /healthz` | `200 ok` |
| `GET /readyz` | `200 ready`, or `503 not ready` if a database query does not answer within 2 s |
| `GET /healthz/auth` | `200` JSON sign-in counters and the build revision |

```sh
curl https://status.example.org/readyz
# ready
```

## Public pages

| Path | Shows |
|---|---|
| `/` | The root page: overall status, components with 90-day bars, open incidents, maintenance |
| `/history` | Resolved incidents and completed maintenance by month |
| `/uptime` | Monthly uptime per component against SLA targets |
| `/incidents/<id>`, `/maintenances/<id>` | One incident or maintenance window |
| `/subscribe` | Subscription screen (only when `STATUS_PAGE_PUBLIC_SUBSCRIBE=1`, or with `?manage`) |
| `/<slug>`, `/<slug>/history`, `/<slug>/uptime`, … | The same for another page. `/<root-slug>/…` redirects `301` to the slug-less path |

## Public JSON API (`/api/v2`)

Statuspage-compatible, anonymous, `GET` and `HEAD` only (`405` otherwise),
`access-control-allow-origin: *`, `cache-control: public, max-age=15`.

| Endpoint | Body keys |
|---|---|
| `GET /api/v2/summary.json` | `page`, `components`, `status`, `incidents`, `scheduled_maintenances` |
| `GET /api/v2/status.json` | `page`, `status` (`indicator`: `none`/`minor`/`major`/`critical`, `description`) |
| `GET /api/v2/components.json` | `page`, `components` |
| `GET /api/v2/incidents.json` | `page`, `incidents` (newest 50, with updates; each update's `affected_components` lists its status changes or is `null`) |
| `GET /api/v2/incidents/unresolved.json` | `page`, `incidents` |
| `GET /api/v2/scheduled-maintenances.json` | `page`, `scheduled_maintenances` (active and upcoming, then completed newest first; 50 at most) |
| `GET /api/v2/scheduled-maintenances/upcoming.json` | `page`, `scheduled_maintenances` |
| `GET /api/v2/scheduled-maintenances/active.json` | `page`, `scheduled_maintenances` |
| `GET /history.rss`, `GET /history.atom` | Incident feed (`application/rss+xml`, `application/atom+xml`) |
| `GET /badge.svg`, `GET /badge.svg?component=<id>` | Status badge (`image/svg+xml`); `404` for a component that is not on the page |

Component statuses: `operational`, `degraded_performance`, `partial_outage`,
`major_outage`, `under_maintenance`. Errors: `404` unknown page or endpoint, `503`
`{"error":"Source unavailable"}` when the database or `STATUS_PAGE_PUBLIC_URL` is missing.

```sh
curl -s https://status.example.org/api/v2/components.json
```

## Live updates

`GET /sse/page/<slug>` returns `text/event-stream`. Events: `overall`, `incidents`,
`maintenances`, `component-<component-id>`, and `resync` (reload everything). Data is JSON.

## Admin REST API (`/api/v1`)

A machine-readable description is in `openapi.json` at the root of the repository. It
describes every admin operation and the public subscribe request, and is generated from the
server's schemas; see [Contributing](/developer/contributing/#the-admin-api-contract).

Authentication, any of:

- `Authorization: Bearer <token>` with an `admin`-scope token not bound to a page;
- `Authorization: Bearer <STATUS_PAGE_ADMIN_TOKEN>` (actor `token:service`);
- a signed-in session cookie: a global admin, or a user with a role on a page
  ([Page roles](/features/page-roles/)); browser writes must be same-origin.

Errors: `401` no valid credential, `403` signed in but without the admin rights or page role
the route needs, `404` also for a page the caller has no role on, `400` invalid UUID or value
(`{"error"…}` text), `404 <thing> not found`, `405` wrong method (with `allow`),
`409` conflict (`slug already exists`, an incident that is withdrawn or not yet resolved), `422` missing or mistyped JSON field. `503` with `retry-after` when the write collided with a concurrent one (for example a page being deleted) and nothing was saved; send it again. Every write is in the
audit log, except API keys, whose rows record who created and revoked them, and page deletions, which
remove the page's audit log and are recorded in `page_deletions` instead.

| Method and path | Body | Response |
|---|---|---|
| `GET /api/v1/pages` | — | `[{"id","slug","name"}]` |
| `POST /api/v1/pages` | `slug` (1–200 lowercase letters and digits with single hyphens between them; not a reserved address such as `admin` or `api`), `name`, `branding` (object, optional) | `201 {"id"}`. Global admins only |
| `GET /api/v1/tokens` | — (`?all=true` adds revoked keys) | `[{"ident","name","scope","page_id","reporter","created_by","created_at","expires_at","revoked_at","revoked_by","last_used_at"}]`, newest first. The secret is never listed |
| `POST /api/v1/tokens` | `name` (1–200 characters after trimming, no NUL), `scope` (`read`, `admin` or `incident:write`), `page_id?` (required for `incident:write`, refused for `admin`; the page must exist), `reporter?` (`{"agent_id","name"}`, only with `incident:write`), `expires_at?` (RFC 3339 with an offset, or `YYYY-MM-DD` for UTC midnight, as the CLI takes it; in the future). Wrong JSON types are `422`, invalid values `400` | `201` the key as listed, plus `token` (`spat_p_…`), shown only in this response. `created_by` is the caller |
| `GET /api/v1/tokens/<ident>` | — | One key, as listed, revoked or not |
| `DELETE /api/v1/tokens/<ident>` | — | `204`; revokes the key and keeps its row, with `revoked_by` set to the caller. Revoking again is also `204` and keeps the first revoker; an unknown ident is `404` |
| `GET /api/v1/pages/<page-id>` | — | `{"id","slug","name","components","incidents","maintenances"}` |
| `GET /api/v1/pages/<page-id>/roles` | — | `[{"user_id","email","name","role","granted_by","granted_at"}]`, owners first. `email` and `name` are `null` unless the caller is a global admin |
| `GET /api/v1/pages/<page-id>/roles/<user-id>` | — | One user's role on the page; `404` without one |
| `PUT /api/v1/pages/<page-id>/roles/<user-id>` | `role`: `viewer`, `editor` or `owner` | `200` the role as listed. `<user-id>` is the sign-in subject, URL-encoded; a user who has not signed in yet gets the role at their first sign-in. Never makes anyone a global admin |
| `DELETE /api/v1/pages/<page-id>/roles/<user-id>` | — | `204`; `404` without a role. Takes effect on the user's next request |
| `PATCH /api/v1/pages/<page-id>` | `name?` (1–255 characters; runs of whitespace collapse to one space; no NUL) | The page, as `GET` returns it. The slug never changes; open status pages reload |
| `DELETE /api/v1/pages/<page-id>?confirm=<slug>` | `confirm`: the page's slug, exactly (a page with an empty slug, which creation no longer allows, is confirmed by its id) | `200` `{"page_id","slug","name","created_at","deleted_by","deleted_at","removed"}`, where `removed` counts the components, component groups, incidents, maintenances, subscribers, metrics, incident templates, API keys, webhooks and audit entries deleted with the page. This cannot be undone: the page's audit log, its API keys with who created and revoked them, and its notification outbox (the record of sent and failed mail and webhooks) are deleted too; only the returned record is kept, in `page_deletions`. A notification a worker picked up before the delete may still be sent after it returns. A missing or different `confirm` is `400`; the page set as `STATUS_PAGE_ROOT_SLUG` is `409` `page_is_root`; an unknown page is `404`. Open status pages reload |
| `POST /api/v1/pages/<page-id>/components` | `name`, `description?`, `group?` (name; created if new) | `201 {"id"}` |
| `POST /api/v1/components/<component-id>/sources` | `kind` (`http`/`tcp`/`tls`/`dns`), `config` (object), `interval_seconds?` (5–86400, default 60), `timeout_ms?` (100–60000, default 5000) | `201 {"id"}`. Global admins only |
| `GET /api/v1/pages/<page-id>/sources` | — | `[{"id","component_id","kind","config","interval_seconds","timeout_ms","enabled","last_check"}]`. `last_check` is `{"status","latency_ms","observed_at","detail"}`, or `null` before the first result. Global admins only |
| `PATCH /api/v1/sources/<source-id>` | Any of `config` (object; replaces the whole config), `interval_seconds`, `timeout_ms`, `enabled` | The check, as the list returns it. It runs again at once. `"enabled": false` stops it and keeps its history. Global admins only |
| `PATCH /api/v1/components/<component-id>` | Any of `name` (1–255, whitespace collapsed), `description` (up to 2000 characters after trimming; `null` or blank clears), `group` (an existing group by exact name, else the whitespace-collapsed name, created if new; `null` ungroups), `position` (0–100000; `null` keeps it). No NUL in any text | `{"id","name","description","group","position"}`; unchanged fields write nothing; a group or position change makes open status pages reload |
| `DELETE /api/v1/components/<component-id>` | — | `204`; its probes go with it and open status pages reload. `409 component_has_history: <kinds>` while it has uptime or check history, incidents, maintenance, or confirmed or pending subscriptions |
| `PUT /api/v1/components/<component-id>/visibility` | `public` (`true`/`false`) | `{"id","public"}`. `false` takes the component off every public view (pages, aggregate status, uptime, history, JSON, feeds, mail copy); probes, uptime history and the admin readback (`"public"` on `GET /api/v1/pages/<page-id>`) stay. Audited; no subscriber mail |
| `POST /api/v1/components/<component-id>/status` | `status`: `operational`, `degraded`, `partial_outage`, `major_outage`, `maintenance` or `null` | `{"status": <effective status>}` |
| `POST /api/v1/pages/<page-id>/incidents` | `title`, `body`, `status?` (`investigating`), `impact?` (`minor`), `component_ids?`, `components?` (`{"<component-id>": status or null}`; each is linked and its status set in the same write), `template_id?` (fills every field the request leaves out; see below) | `201 {"id"}` |
| `GET /api/v1/pages/<page-id>/incident-templates` | — | The page's templates, by name |
| `POST /api/v1/pages/<page-id>/incident-templates` | `name`, `title`, `body`, `status?` (`investigating`), `impact?` (`minor`), `component_ids?`, `components?` (`{"<component-id>": status}`) | `201` template |
| `GET`, `PATCH`, `DELETE /api/v1/incident-templates/<template-id>` | `PATCH`: any subset of the create fields | `200` template, or `204` on delete |
| `POST /api/v1/incidents/<incident-id>/updates` | `status`, `body`, `component_ids?` (replaces the linked set; omitted keeps it), `components?` (as above; its ids join the set; each status is a lasting override until set to `null`) | `{"id"}` |
| `PATCH /api/v1/incidents/<incident-id>` | `title` (1–300 characters after trimming, no NUL) | `{"id","title"}`. Corrects the title in place on every public view; ids, status, impact and every created, started and resolved time stay, and `updated_at` advances so API readers and feeds refetch. Audited with the old text; no subscriber mail or webhook |
| `PATCH /api/v1/incidents/<incident-id>/updates/<update-id>` | `body` (1–16000 characters after trimming, no NUL) | `{"id","incident_id","body"}`. Corrects one update's text in place, as above. `404` when the update belongs to another incident |
| `PUT /api/v1/incidents/<incident-id>/components` | `component_ids` | `{"id","component_ids"}` |
| `POST /api/v1/incidents/<incident-id>/withdraw` | `reason` | `{"id","withdrawn":true}` |
| `PUT /api/v1/incidents/<incident-id>/postmortem` | `body` (1–50000 characters after trimming, valid Unicode, no NUL) | `{"id","postmortem_body","postmortem_updated_at","postmortem_published_at"}`; saves a draft, or edits a published postmortem in place |
| `POST /api/v1/incidents/<incident-id>/postmortem/publish` | — | Same shape; `409` until the incident is resolved, `404` with no postmortem |
| `POST /api/v1/incidents/<incident-id>/postmortem/unpublish` | — | Same shape; takes it off the public page and keeps the text as a draft |
| `DELETE /api/v1/incidents/<incident-id>/postmortem` | — | Same shape: `id` kept, the three postmortem fields `null` |
| `POST /api/v1/pages/<page-id>/maintenances` | `title`, `scheduled_start`, `scheduled_end` (RFC3339), `body?`, `status?` (`scheduled`), `component_ids?`, `rrule?`, `auto_start?` and `auto_complete?` (booleans, default `true`) | `201 {"id"}` |
| `PATCH /api/v1/maintenances/<maintenance-id>` | `title`, `scheduled_start`, `scheduled_end`, `status` (required), `body?`, `component_ids?`, `rrule?`, `auto_start?`, `auto_complete?` (left out: unchanged) | The maintenance. `409 maintenance_started` when `status` is `scheduled` for a one-off with `auto_start` whose start has passed; `409 maintenance_ended` when it is not `completed` for one with `auto_complete` whose end has passed |
| `DELETE /api/v1/maintenances/<maintenance-id>` | — | `204`; `400 maintenance_has_history` for a series with recorded occurrences |
| `GET /api/v1/maintenances/<maintenance-id>/occurrences` | — | Recorded occurrences, newest 100, with the total |
| `PUT /api/v1/maintenances/<maintenance-id>/visibility` | `public` (`true`/`false`) | `{"id","public"}`. `false` takes the maintenance and its recorded occurrences off every public view and stops its subscriber notices, including on later status changes; its status, recurrence and occurrence history stay. Audited |
| `PUT /api/v1/pages/<page-id>/webhook` | `url` (HTTPS, public addresses), `signing_secret` (nonblank string, up to 4096 characters; not needed for a Slack, Discord or Telegram address) | `200 {"url","secret_set":true}`; sets or replaces the receiver. A new secret for the same URL signs alongside the old one for 24 hours ([incidents](/features/incidents/)) |
| `GET /api/v1/pages/<page-id>/webhook` | — | `200 {"url","secret_set":true}` or `404` when absent |
| `DELETE /api/v1/pages/<page-id>/webhook` | — | `204` or `404` when absent |
| `GET /api/v1/pages/<page-id>/metrics` | — | `200` array of metrics with `last_point` (`{ts,value}` or null) |
| `POST /api/v1/pages/<page-id>/metrics` | `name`, optional `suffix`, `decimal_places`, `y_axis_min`, `y_axis_max` | `201` metric |
| `PATCH /api/v1/metrics/<metric-id>` | Any subset of the create fields | `200` updated metric |
| `DELETE /api/v1/metrics/<metric-id>` | — | `204` |
| `POST /api/v1/metrics/<metric-id>/data` | `data` with one `{timestamp,value}` object or an array of 1–3000 | `201 {"accepted":n}` |
| `GET /api/v1/metrics/<metric-id>/data` | Optional ISO `from` and `to`, inclusive | `200` array of up to 10,000 `{ts,value}` points, oldest first |
| `GET /api/v1/pages/<page-id>/notifications` | — | `{"counts","subscribers","rows"}` (outbox by state, subscribers by state, latest 100 rows with `channel` of `email` or `webhook`) |
| `GET /api/v1/pages/<page-id>/subscribers?state=&limit=&cursor=` | — | `{"subscribers","nextCursor"}` with `Cache-Control: no-store` |
| `GET /api/v1/pages/<page-id>/subscribers/export?state=` | — | The roster as a CSV download (`id,email,state,scope,created_at`, scopes joined by `;`), every entry, with `Cache-Control: no-store`. A value a spreadsheet could run as a formula starts with an extra `'`, which the import removes |
| `POST /api/v1/pages/<page-id>/subscribers/import` | CSV body (`Content-Type: text/csv`) with an `email` column; a `"` inside a field needs the whole field quoted, and malformed quoting answers 400 with the line | `{"invited","existing"}` |
| `GET /api/v1/pages/<page-id>/subscribers/<subscriber-id>` | — | One roster entry (`id`, `email`, `state`, `created_at`, `scope`) with `Cache-Control: no-store`; `404` when the subscriber is not on that page |
| `DELETE /api/v1/pages/<page-id>/subscribers/<subscriber-id>` | — | Unsubscribes, as the address's own link does: queued and failed mail is cancelled, the row and its choices stay. Returns the entry; repeating it changes nothing |
| `GET /api/v1/pages/<page-id>/activity?entity_type=&entity_id=&limit=&cursor=` | — | `{"activity","nextCursor"}`: the page's activity log, newest first, with `Cache-Control: no-store` |
| `POST /api/v1/pages/<page-id>/notifications/retry-failed` | — | Requeues every failed row on the page |
| `POST /api/v1/notifications/<id>/retry`, `…/cancel` | — | `{"id","state"}` |

An incident template stores the wording, status, impact and components of an incident that
recurs. `name` is unique on the page (a duplicate returns `409`); `name`, `title` and `body` are
trimmed and hold up to 100, 300 and 16,000 characters, in a request body of at most 256 KiB.
`component_ids` link components without changing their status, and `components` link them and
set the status the incident gives them. A `PATCH` that sends either replaces both; a field sent
as `null` counts as not sent. A template returns `id`, `page_id`, `name`, `title`, `body`,
`status`, `impact`, `component_ids`, `components`, `created_at` and `updated_at`. Each create,
update and delete through these routes is in the activity log, with the template as it was and
became. Deleting a component removes it from every template; that shows in the log as the
component's delete, with no entry for the template.

Creating an incident with `template_id` copies the template's values into the incident at that
moment; editing or deleting the template later does not change it. A field the request sends
wins over the template's; a field that is absent or `null` comes from the template. The template's components are used only when the request names none
(no `component_ids`, `component_id` or `components`). A template from another page returns `404`.

The subscriber roster is ordered by ascending subscriber ID. Optional `state` values are
`pending`, `confirmed`, and `unsubscribed`. The `limit` is 1–100 and defaults to 100.
Pass `nextCursor` as `cursor` with the same filters to continue. A null `nextCursor` marks
the last page. An unknown page ID returns `404`.

Each entry contains `id`, `email`, `state`, `scope`, and `created_at` (RFC3339).
`scope` lists the distinct stored subscription types (`page`, `component`, `incident`),
including retained preferences and incident follows. For pending subscribers it also includes
the requested type, when available. An empty list means no scope is recorded.

The CSV export holds every entry, in the roster's order (ascending subscriber ID, which is not
the order of creation). A cell that a spreadsheet would run as a formula (starting with `=`,
`+`, `-`, `@`, a tab or a carriage return, after any apostrophes) is written with one more
leading `'`, and the import removes exactly one, so exported addresses import back unchanged.

The import reads the column whose header is `email` (any case) and ignores the others, so an
export or a list from another tool works as it is. It takes up to 1,000 rows and 512 KiB, in
UTF-8; split a larger export into several files. Only the address is imported: each new
address becomes a pending page-wide subscriber, whatever its state or scope in the file, and
gets the same confirmation email as the public form. It receives notices only after it
confirms. An address already on the page, in any state including `unsubscribed`, is left as it
is. `invited` and `existing` count distinct addresses after normalization (trimmed, with ASCII
letters in lower case). If any row holds an invalid or empty address, nothing is imported and
the `400` names the lines. Each import adds one `import` entry to the activity log with the two counts
and no addresses.

The activity log lists every change made through the admin API, the CLI imports and subscriber
links, newest first. Each entry has `id`, `actor`, `action`, `entity_type`, `entity_id`, `before`,
`after` and `created_at` (RFC3339 with microseconds). `before` and `after` hold the changed fields
as they were and became, so a corrected incident update keeps its original text here. API tokens,
webhook signing secrets and subscriber addresses are never recorded; `actor` is the admin's user ID,
`token:<id>` or `subscriber:<id>`. Filter with `entity_type` (such as `component`, `incident`,
`maintenance`, `metric`, `subscriber`) and `entity_id`. The `limit` is 1–100 and defaults to 50;
pass `nextCursor` as `cursor` with the same filters to continue. A cursor that is not an entry
of this page (from another page, or deleted since) returns `400`.

See [Metrics](/features/metrics/) for the submission format and retention.

Webhook configuration responses omit the signing secret and replace the secret part of a Slack, Discord or Telegram address with `[redacted]`. Keep the original URL for future PUT requests. See [outbound webhooks](/features/incidents/#outbound-webhooks) for the payload and signature.

Recurrence errors are `400 <code>: <message>` with codes `rrule_empty`, `rrule_malformed`,
`rrule_duplicate_part`, `rrule_missing_freq`, `rrule_unsupported_freq`,
`rrule_unsupported_part`, `rrule_bad_interval`, `rrule_bad_byday`,
`rrule_weekly_needs_byday`, `rrule_byday_needs_weekly`, `rrule_start_not_on_byday`,
`rrule_window_overlaps`, plus `rrule_kind_change` and `recurring_status`.

```sh
curl -s -X POST https://status.example.org/api/v1/pages/<page-id>/incidents \
  -H "authorization: Bearer <admin-token>" -H "content-type: application/json" \
  -d '{"title":"Git hosting slow","body":"Investigating.","impact":"minor"}'
```

## Subscriptions (`/api/v1/subscribe`)

| Method and path | Purpose |
|---|---|
| `POST /api/v1/subscribe` | JSON or form: `page` (slug), `email`, and preference fields (`type`, `component_ids`, `incident_id`). `202` and a confirm mail |
| `GET`/`POST /api/v1/subscribe/confirm/<token>` | Confirm a subscription |
| `GET`/`POST /api/v1/subscribe/unsubscribe/<token>` | Unsubscribe |
| `GET`/`POST /api/v1/subscribe/manage/<token>` or `…/manage/session` | Change preferences |

Cross-site browser posts are refused (`403`). Bodies are limited to 8 KB (JSON) or 16 KB
(forms).

## Sign-in (`/auth`)

| Method and path | Purpose |
|---|---|
| `GET /auth/login?return_to=<path>` | Start OIDC sign-in; returns to `/admin` or a safe same-site `return_to` |
| `GET /auth/callback` | Provider callback; sets the 12-hour session cookie |
| `POST /auth/logout` | End the session |

## Incident API for agents (v1)

Base `/api/nextao/v1`. HTTPS only (loopback excepted). Every request:
`Authorization: Bearer <token>` (page-bound `read` or `incident:write`) and
`X-Status-Page-Id: <page-uuid>` matching the token's page. Every POST: `Idempotency-Key`
(`[A-Za-z0-9_-]{1,128}`) and a JSON body; unknown fields are refused. Responses are
`application/json`, `cache-control: private, no-store`, and carry `version`, `page_id`,
`generated_at`, `freshness` and `observations`.

| Method and path | Scope | Body | Response |
|---|---|---|---|
| `GET /incidents?limit=&cursor=` | read | — | `incidents` (newest first, with updates), `nextCursor`; `limit` 1–100, default 100 |
| `GET /incidents/<id>` | read | — | `incident`, or `404 not_found` |
| `GET /maintenances?limit=&cursor=` | read | — | `maintenances`, `nextCursor` |
| `POST /incidents` | incident:write | `title` (1–300), `body` (1–16000), `status?`, `impact?`, `component_ids?`, `deliver_notifications?` (false), `started_at?`, `resolved_at?`, `observed_window?`, `reporter?` (must equal the token's) | `201` `incident` |
| `POST /incidents/<id>/updates` | incident:write | `status`, `body`, `component_ids?`, `deliver_notifications?`, `started_at?`, `resolved_at?`, `observed_window?` | `201` `incident` |
| `POST /incidents/<id>/withdraw` | incident:write | `reason`, `reporter?` | `200` `incident` (with `withdrawn_at`, `withdrawn_reason`) |

Every `incident` in these responses carries `postmortem_body`, `postmortem_updated_at` and
`postmortem_published_at`, drafts included. A replayed POST returns the stored response with `idempotency-replayed: true`. Errors are
`{"error":{"code","message","request_id","retryable"}}`:

| Status | Codes |
|---|---|
| 400 | `invalid_request`, `idempotency_key_required`, `invalid_cursor`, `invalid_incident_observed_window` |
| 401 | `unauthorized` (with `www-authenticate: Bearer`) |
| 403 | `insufficient_scope`, `actor_mismatch` |
| 404 | `not_found` (also for a page that is not the token's) |
| 409 | `incident_withdrawn` |
| 422 | `idempotency_conflict` |
| 429 | `rate_limited` |
| 503 | `source_unavailable` (no cursor key or public URL configured) |

The full contract, including observed incident times and freshness semantics, is
`docs/incident-api-v1.md` in the repository.

```sh
curl -s "https://status.example.org/api/nextao/v1/incidents?limit=1" \
  -H "authorization: Bearer <token>" -H "x-status-page-id: <page-uuid>"
```
