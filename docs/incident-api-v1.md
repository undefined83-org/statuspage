# Incident API v1 contract for NextAO

**Proposed contract, not an implemented or deployed API.** This document is the
focused integration contract for [ao-next#211](https://gitlab.undefined83.org/agent-platform/ao-next/-/issues/211)
and [status-page#26](https://gitlab.undefined83.org/web-dev/status-page/-/issues/26),
including [SRE correction 63373](https://gitlab.undefined83.org/web-dev/status-page/-/issues/26#note_63373).
It reconciles [ao-next!580](https://gitlab.undefined83.org/agent-platform/ao-next/-/merge_requests/580)
at `7b7649863bd0995306b4d0b56724a3a7f91b6e0b` with Status Page main
`c9e42a02e93a5ecbf391c40b8e1fc90abc799558` and
[!37](https://gitlab.undefined83.org/web-dev/status-page/-/merge_requests/37)
at `6920ac6b7184c0acb35d060f321efac27e1fa158`.
NextAO consumes this service; it must not create a second incident database.

## Existing model and implementation boundary

The authoritative model names are `incidents`, `incident_updates`, `components`,
`maintenances`, `api_tokens`, and `audit_log` (see
[`0001_core.sql`](../db/migrations/0001_core.sql),
[`admin.rs`](https://gitlab.undefined83.org/web-dev/status-page/-/blob/main/api/src/admin.rs), [`api_token.rs`](https://gitlab.undefined83.org/web-dev/status-page/-/blob/main/db/src/api_token.rs),
and [`audit.rs`](https://gitlab.undefined83.org/web-dev/status-page/-/blob/main/db/src/audit.rs)). In particular, use `title`, `body`,
`impact`, `status`, `page_id`, `started_at`, `created_at`, and `resolved_at`;
there is no separate severity model or `open` lifecycle state.

| Availability at the reviewed revisions | Behavior |
| --- | --- |
| On main | UUID incident/update identities; investigating/identified/monitoring/resolved lifecycle; none/minor/major/critical impact; atomic incident + first update; transactional audit and `page_events` notification; resolve/reopen semantics. |
| On main | `Freshness`, `ComponentObservation`, `PageFreshness` in `db/src/freshness.rs`, and `FreshnessView` in `api/src/contract.rs`. Existing SSE emits versioned JSON frames, not htmx fragments. Neither SSE nor renderer data is the paginated incident API below. |
| On main | Revocable/expiring hashed `spat_p_<ident>_<secret>` tokens and `token:<ident>` audit actors. `Scope::Read` and `Scope::Admin` exist; `require_admin` accepts global admin authority and does not enforce page scope. This is insufficient for this integration. |
| Open !37, not main | `incident_components` and `maintenance_components`, composite same-page foreign keys, `component_ids`, maintenance `verifying`, audited `PUT /api/v1/incidents/{id}/components`, reversible 0006/0007. Use these sets rather than adding another singular component link. |
| New, specified here | Dedicated v1 read/write routes, canonical links, full update IDs on the wire, observation metadata, enforced page scope, `incident:write`, persisted attribution, modification timestamps, explicit notification intent, and durable idempotency. |

Implementation must build on main after !37 lands. Reserve **0010** for the new
reversible migration, after !38's 0008 and !40's 0009; this docs MR adds no
migration. 0010 must extend `api_tokens` scope constraints (requiring a non-null
`page_id` for `incident:write`), persist idempotency results and authenticated
reporter attribution, and support reliable incident modification timestamps.
All mutation paths, including !37's component replacement, must advance the
incident modification timestamp. Do not infer it solely from the latest update.
Existing rows keep their UUIDs and source dates; unknown legacy reporters remain
null. Rollback must preserve incident/update/audit data and account explicitly
for new metadata, following [migration recovery](MIGRATION-RECOVERY.md).

!37 is the multi-component dependency. Email delivery !38 and historical Kener
import/recurrence !40 are broader replacement work, not automatic runtime
dependencies for the minimal read/write integration. Their reserved migration
numbers do not make their features requirements for a non-notifying write.
Implementation language approval and deployment remain separate work; this
document neither adds Rust code nor changes the live Kener endpoint.

## Transport, page boundary and authentication

Base path: `/api/nextao/v1`, relative to `AO_STATUSPAGE_URL`. HTTPS is required
outside loopback development. No redirects, URL credentials, or query tokens.
Requests use `Accept: application/json`; POST also uses
`Content-Type: application/json`. Responses use `application/json`, UTC RFC3339
timestamps preserving source precision, and `Cache-Control: private, no-store`.

Every request selects exactly one page with `X-Status-Page-Id: <page UUID>`.
It must match the verified token's `page_id`; a header never grants authority.
There is no implicit default page or cross-page catalog. Send
`Authorization: Bearer spat_p_<ident>_<secret>`; keep the existing token format
and hashing/revocation mechanism rather than introducing a vendor API key.

* GET requires a valid, page-scoped `read` or `incident:write` token.
  Mint a reader with `status-admin token create --name nextao-reader --scope read
  --page <uuid|slug> [--expires YYYY-MM-DD] [--actor <operator>]`. The page must
  already exist. Send its UUID as `X-Status-Page-Id`; another page returns 404.
  Read tokens cannot POST (403), assert reporter attribution, or use admin routes.
  Reporter flags are accepted only with `incident:write`. Unbound `read` tokens
  retain their existing behavior and cannot access this API.
* POST requires `incident:write` on that page. Mint a separate named token per
  agent/page. A null/global page scope, `admin` token, admin browser cookie, or
  `STATUS_PAGE_ADMIN_TOKEN` is not accepted as integration authority.
* Verify expiry, revocation, scope, and page on every request, including replay.
  Scope or credential failure cannot fall back to global `require_admin`.
* Missing/invalid/expired/revoked credential: 401 with
  `WWW-Authenticate: Bearer`. An authenticated reader attempting a same-page
  write: 403. Unknown page, another page, another page's incident, or any missing
  or foreign-page component: indistinguishable 404 `not_found`.
* Missing or malformed page header is 400. Validate authentication before
  resource lookup; check page scope before looking up the incident or components.

The control plane owns the credential and injects headers; workers receive no
Status Page token. The shared read catalog may be shown to all signed-in NextAO
owners only if that page's visibility policy permits it. Otherwise the control
plane must select a separately authorized page/token per audience. Owner-specific
read fingerprints do not confer access to private incidents or private notes.

## Paginated read feed

`GET /api/nextao/v1/incidents?limit=100&cursor=<opaque>` returns 200:

```json
{
  "version": 1,
  "page_id": "11111111-1111-4111-8111-111111111111",
  "generated_at": "2026-10-23T12:06:00Z",
  "freshness": {
    "state": "stale",
    "data_current_through": "2026-10-23T12:00:00Z",
    "incomplete": false,
    "unobserved": 0,
    "active": 1
  },
  "observations": [{
    "component_id": "22222222-2222-4222-8222-222222222222",
    "latest_observed_at": "2026-10-23T12:00:00Z",
    "interval_seconds": 60
  }],
  "incidents": [],
  "nextCursor": null
}
```

The default and maximum `limit` are 100; valid range is 1–100. Missing cursor
starts traversal. Include both active and resolved incidents, with all retained
history, not just the renderer's latest 20 or a silent 90-day cutoff. No implicit
unresolved filter. An empty authorized page is 200 with `incidents: []` and
`nextCursor: null`; it is not proof of operational health.

Order by `(created_at DESC, id DESC)`. Cursor is opaque, page-bound,
tamper-resistant, and at most 1000 characters; it carries the initial traversal's
upper boundary and last tuple. It expires after 15 minutes. Invalid, foreign-page,
or expired cursors return 400 `invalid_cursor`; restart from page one.
Keyset traversal must not duplicate rows or skip older rows because of ties,
new insertions, resolution, or component edits. This is not an immutable snapshot
of mutable incident contents: writes after a row was visited appear on the next
traversal. Publish a refreshed client snapshot only after all pages succeed;
deduplicate by incident ID. There is no 100-page service cutoff; clients must
not silently accept a partial catalog when their own traversal bound is reached.

`GET /api/nextao/v1/incidents/{id}` returns the same metadata and
`{ "incident": Incident }`, or 404. It is authoritative for lookup; absence from
a partial list or a stale client cache is not authoritative not-found.

### Incident and update representation

Each `Incident` uses the existing model fields and supplies compatibility aliases
required by !580. All aliases below are normative v1 fields, not extra storage:

```json
{
  "id": "33333333-3333-4333-8333-333333333333",
  "page_id": "11111111-1111-4111-8111-111111111111",
  "title": "API unavailable",
  "status": "investigating",
  "impact": "major",
  "component_ids": ["22222222-2222-4222-8222-222222222222"],
  "components": [{"id": "22222222-2222-4222-8222-222222222222", "name": "API"}],
  "started_at": "2026-10-23T12:00:00Z",
  "created_at": "2026-10-23T12:00:00Z",
  "updated_at": "2026-10-23T12:05:00Z",
  "resolved_at": null,
  "observed_window": null,
  "canonical_url": "https://status.example.test/example/incidents/33333333-3333-4333-8333-333333333333",
  "createdAt": "2026-10-23T12:00:00Z",
  "updatedAt": "2026-10-23T12:05:00Z",
  "severity": "critical",
  "reporter": {"agentId": "nextao-agent-id", "name": "SRE"},
  "updates": [{
    "id": "44444444-4444-4444-8444-444444444444",
    "status": "investigating",
    "body": "Investigating elevated error rates.",
    "created_at": "2026-10-23T12:05:00Z",
    "text": "Investigating elevated error rates.",
    "at": "2026-10-23T12:05:00Z",
    "reporter": {"agentId": "nextao-agent-id", "name": "SRE"}
  }]
}
```

* Incident and update IDs are the persisted UUID strings, stable across requests,
  lifecycle changes, retries and imports. Never synthesize IDs from array position
  or timestamps. Component IDs are UUIDs, not names/slugs or external monitor tags.
* `status` is exactly `investigating | identified | monitoring | resolved` on
  incidents and updates. `open` is not a fifth state. Active means not resolved.
  Ordinary writes stamp `resolved_at` when entering resolved or creating
  directly resolved. Later resolved notes preserve it and reopening clears it.
  Observed-time overrides and bounds follow the rules below.
* `impact` is exactly `none | minor | major | critical`. The lossy compatibility
  `severity` mapping is `none -> info`, `minor -> warning`, and
  `major | critical -> critical`. NextAO must retain `impact` to distinguish major
  from critical. Never overwrite the source impact from a rounded severity.
* `createdAt = created_at`, `updatedAt = updated_at`, update `text = body` and
  `at = created_at`. `started_at` is incident onset and can differ from creation
  for imported history. `updated_at` advances only on a persisted incident,
  component-set, impact, or timeline mutation, never on a read.
* `component_ids` is a sorted deduplicated UUID set, identical to the IDs in
  `components`; empty means page-wide. Names are display metadata. This set comes
  from !37's `incident_components`, not a new incident store. It describes current
  affected components; update rows do not currently store historical component
  snapshots. Do not invent per-update `component_ids` from today's set.
* `updates` contains the complete permitted append-only timeline, ordered by
  `(created_at ASC, id ASC)`. No private notes or credentials. `body`/`text` are
  Markdown, not trusted HTML. Do not silently truncate updates to fit a response;
  !580's 4 MiB body and traversal limits must be handled explicitly by the adapter
  (reject incomplete refresh and retain the old snapshot).
* `reporter` is authenticated attribution, or null for legacy/external records
  without known identity. It is distinct from the audit actor. A caller-supplied
  reporter never establishes identity or grants permission.
* `canonical_url` is an absolute service-owned HTTPS permalink for that UUID,
  resolving active and historical incidents under the page's visibility rules.
  The example host is illustrative. The permalink route is new work; the current
  active-card fragment alone cannot guarantee links for all historical incidents.

### Maintenance

`GET /api/nextao/v1/maintenances?limit=100&cursor=...` uses the same page/auth,
metadata, cursor rules, and ordering by `(created_at DESC, id DESC)`, returning
`maintenances` and `nextCursor`. It includes scheduled, active and completed
retained records. Each record has persisted `id`, `page_id`, `title`, nullable
`body`, `status`, `scheduled_start`, `scheduled_end`, `created_at`,
`component_ids`, `components`, and `canonical_url` (a new maintenance permalink).
Component sets come from !37's `maintenance_components`.

Status is `scheduled | in_progress | verifying | completed`; preserve the
operator's state even when it disagrees with the window. A clock crossing
`scheduled_start` does not assert `in_progress`, and a passed window does not
assert completed. Keep overdue in-progress/verifying work visible. Maintenance
is not an incident with fabricated severity/status. Recurrence/import fields
from !40 are outside minimal v1; this feed does not depend on them. Maintenance
writes remain outside this focused contract.

## Freshness and unavailable data

`generated_at` is when the response was generated. It says nothing about source
observations or the age of an incident report. `created_at`, `started_at`, update
`created_at`, and `updated_at` retain their source/persistence meaning. A recently
served response can contain stale observations and an old incident timeline.
An old resolved incident is not automatically stale evidence of current health.

Reuse `FreshnessView` and the existing `PageFreshness` verdict for the selected
page, including on empty lists and every pagination response:

* `current`: every active probe-driven component has an observation within its
  horizon `max(60, 3 * interval_seconds)` seconds.
* `stale`: all were observed, but at least one is older than its horizon.
* `unknown`: at least one active component has no usable observation, or there
  are no active probe-driven components. Missing observations outrank stale.
* `data_current_through` is the oldest of the latest per-component observations,
  null when unknown. `incomplete` reports missing observations; it is false when
  there is simply nothing probe-driven. `unobserved` and `active` are counts.
* `observations` preserves each `ComponentObservation`'s `component_id`, nullable
  `latest_observed_at`, and `interval_seconds`. These are sourced from enabled
  sources and `component_checks_history.observed_at`, not the renderer clock.

Only a new source observation may advance observation timestamps. Re-fetch,
re-render, successful HTTP, cache validation, or adding a human incident update
must never refresh observation age. Clients age cached observations against the
same per-component horizons; they cannot keep a cached `current` verdict forever.
Use the worst observation verdict across traversal pages, not the last page's
generation time, when publishing a combined snapshot.

Stale/unknown source observations still return 200 with explicit metadata and
the stored incidents; they do not turn an incident into resolved or an empty list
into green. If the API cannot read authoritative storage, return 503
`source_unavailable`, not a fabricated empty 200. NextAO retains its last complete
snapshot on timeout, transport error, 5xx, invalid payload, or incomplete
pagination, labels transport availability stale, and preserves all source dates.
On a cold cache it shows unknown/unavailable, not “no incidents” as reassurance.
Transport staleness is separate from `freshness.state`; successful HTTP must not
clear a source `stale`/`unknown` state. A 401/403/404 page response invalidates the
authorized view; do not continue exposing cached private content after access is
lost. A 404 incident lookup means absent/inaccessible and must not be substituted
with a stale record as if the lookup succeeded.

## Agent writes

Both POSTs require the page/auth headers above and an `Idempotency-Key`.
Both return 201 with metadata and `{ "incident": Incident }`, including the
complete authoritative timeline. Their `Location` points to the incident detail
API. They reuse the existing lifecycle and transactional audit/event path rather
than forwarding unchecked requests through global admin middleware.

`POST /api/nextao/v1/incidents`:

```json
{
  "title": "API unavailable",
  "body": "Investigating elevated error rates.",
  "status": "investigating",
  "impact": "major",
  "component_ids": ["22222222-2222-4222-8222-222222222222"],
  "deliver_notifications": false
}
```

`POST /api/nextao/v1/incidents/{id}/updates`:

```json
{
  "status": "monitoring",
  "body": "Mitigation applied; monitoring recovery.",
  "component_ids": ["22222222-2222-4222-8222-222222222222"],
  "deliver_notifications": false
}
```

`title` is required on create (1–300 characters after trimming); `body` is required
(1–16000 characters after trimming). Status and impact use the enums above;
create defaults to investigating/minor when omitted. Update requires `status`,
does not accept `impact` or `title`, and appends an update even if state is
unchanged. `component_ids` omitted on create means page-wide; omitted on update
preserves the existing set; `[]` explicitly replaces it with page-wide. Normalize
sets as !37 does. Validate every component against the selected incident page;
one foreign/missing UUID rejects the entire write with 404 and no side effects.
Use the same link helpers and before/after component audit semantics as !37's
PUT route. The legacy singular `component_id` remains an admin compatibility
concern; new integration writes use only `component_ids`.

`deliver_notifications` is an optional boolean on each write, defaulting to false.
False still persists the incident/update, audit, and
internal `page_events` invalidation, but enqueues no subscriber/customer message.
True records explicit delivery intent once; it does not claim successful email
delivery. If durable delivery intent cannot be honored, return 503
`notifications_unavailable` before committing, rather than silently dropping it.
Email dispatch may use !38 when available; false must not depend on that worker.
Acceptance uses false on an isolated page with no real recipients.

The server derives audit actor `token:<ident>` from the verified credential for
both create and update. It records `page_id`, action `create`/`update`, entity type
`incident`, incident UUID, update UUID, notification intent and meaningful
before/after state through the existing `audit::record` helper. Any additional
component-set audit entry must also be in the same transaction and deduplicated.
Persist reporter metadata mapped to that named token's authenticated agent.
Optional request `reporter: {agentId, name}` is accepted only when it matches
the token's registered agent mapping; mismatch is 403 `actor_mismatch`.
Unmapped credentials cannot assert arbitrary reporters. Non-NextAO origins may
have null reporter, but still have an identifiable audit actor.

### Withdrawal

`POST /api/nextao/v1/incidents/{id}/withdraw` takes an incident that was not a
real incident off the public page ([status-page#30](https://gitlab.undefined83.org/web-dev/status-page/-/issues/30)).
It is not a lifecycle status. Resolving would claim a recovery that never
happened, and deleting would lose the timeline and audit, so withdrawal does
neither.

```json
{ "reason": "Operator correction: credential metadata was not an incident." }
```

- **Who:** an `incident:write` token whose registered reporter `agentId` matches
  the incident's `reporter.agentId`. Any other token gets 403 `not_reporter`,
  and a read token gets 403 `insufficient_scope`. The optional `reporter` field
  follows the `actor_mismatch` rule above. Incidents without a reporter are
  withdrawn through the admin API: `POST /api/v1/incidents/{id}/withdraw` with
  `{"reason": "…"}`.
- **Request:** `reason` is required (1–2000 characters after trimming). Other
  fields are 400. An `Idempotency-Key` is required, and replays work as above.
- **Response:** 200 with metadata and `{ "incident": Incident }`.
- **Effect:** in one transaction:
  - `withdrawn_at`, the actor and the reason are set;
  - `status`, `resolved_at`, updates and component links are unchanged;
  - subscriber mail still queued for the incident (`pending`/`failed`) is
    cancelled with `cancelled_by = 'withdrawn'`, and none is sent for the
    withdrawal;
  - one audit entry is written: action `withdraw`, the actor, before/after
    status, the reason and the number of cancelled notifications;
  - a `page_events` invalidation is sent, so open pages drop it live.
- **Afterwards:**
  - The incident is no longer on the public page: not under active, past or
    history.
  - It stays in `GET /incidents` and `GET /incidents/{id}` with the additive
    fields `withdrawn_at` (RFC 3339, or `null`) and `withdrawn_reason`. Consumers
    showing current incidents drop rows where `withdrawn_at` is set.
  - The public detail URL still answers and says it was withdrawn.
  - Updates (`/updates`, either API) and a second withdrawal get 409
    `incident_withdrawn` with `retryable: false`.

Migration 0013 adds the columns. Reverting it refuses while any incident is
withdrawn, because they would reappear on the public page.

### Exact observed incident times (#35)

`GET /api/nextao/v1/incidents?limit=1` advertises
`capabilities: {"incident_observed_window": 1}`. Create and `/updates` accept
optional `started_at` and `resolved_at` as ISO-8601 UTC (`Z` or `+00:00`),
with zero to six fractional digits. Calendar dates must be valid; supplied instants
must be no later than the server clock and no older than 30 days (inclusive, at
microsecond precision). Equivalent UTC timestamps normalize to six fractional
digits in request digests and readback; microseconds are never rounded away.

Effective start must not follow effective resolution. Supplying `resolved_at`
requires `status: "resolved"`. Updates require an explicit status and body;
omitted times retain the existing values, merged under the incident row lock.
Reopening explicitly clears resolution. An ordinary transition to resolved
without an observed time uses the transition time; an already resolved incident
retains its resolution, including an unknown/null resolution.

Only creates without observed times default to publication times. A historical
resolution without a supplied onset stores/returns `started_at: null`; a supplied
start without a resolution can likewise have `status: "resolved"` and
`resolved_at: null`. An observed-time transition with no supplied or retained
resolution also keeps resolution unknown. Exact fields do not accept null as a
write value. Corrections replace supplied exact instants, append evidence on the
same incident ID, and preserve prior update IDs and idempotency keys.

Detail, list and write responses echo accepted exact values, including nullable
unknown endpoints. Publication timestamps (`created_at`, update timestamps) retain
their original meanings. Public detail/history/cards render `duration unknown`
when either endpoint is unknown or the stored endpoints are equal; a known positive
duration that would round to zero minutes displays `<1m`. No publication timestamp
is substituted for an unknown endpoint in a duration calculation. Public JSON preserves nulls and full
microsecond exact values.

Each create and update atomically records an `audit.record` entry with the
authenticated actor, incident/update IDs, `logical_key`,
`deliver_notifications`, `correction_at`, and before/after exact values and
`observed_window` bounds.
The transaction also commits its appended update, page event, idempotency result
and any explicitly requested notification intent. False/default notification intent
never enqueues mail; replay produces no further side effects.

Bounded or approximate observations use an optional `observed_window` object
on create and `/updates`. Its optional fields are `started_after`,
`started_before`, `resolved_after`, and `resolved_before`. Each takes the same
UTC timestamp format and rolling 30-day limits as the exact fields. Null
window objects and null bound values are rejected. Unknown keys inside the
object return HTTP 400 `invalid_request`.

On update, supplied bounds replace the matching fields and omitted bounds
are retained under the incident row lock. An empty object supplies no bounds.
The effective bounds are inclusive. For each endpoint, an after bound must be
at or before a before bound, and any supplied or retained exact value must
fall within the effective bounds.
The earliest possible start must be at or before the latest possible
resolution when both can be determined. This comparison uses an exact value
when known, or the start's after bound and the resolution's before bound.
Supplied resolved bounds require `status: "resolved"`. Reopening clears the
retained resolution bounds together with `resolved_at`; start bounds stay.
Malformed windows, invalid bound timestamps
and inconsistent effective times return HTTP 400
`invalid_incident_observed_window`.

A window supplied in the request counts as an observed-time representation
for the publication-time defaults above; bounds retained from an earlier write
do not, so an ordinary later transition to resolved is stamped as usual. Bounds leave unknown exact times null,
and public duration calculations continue to use exact times. Detail, list
and write responses return `observed_window` with only the stored bounds,
normalized to six fractional digits, or null when no bounds are stored.
Create and update audit entries record the same shape in their before/after
snapshots. Normalized supplied bounds are included in the request digest.
Equivalent bounds replay the saved response without side effects, and a
different window under the same key returns HTTP 422 `idempotency_conflict`.
`GET /api/nextao/v1/incidents?limit=1` advertises
`incident_observed_window_bounds: 1` alongside `incident_observed_window: 1`.

Rollout dependency: NextAO !1200 (`c49cd71`) still requires a non-null
`started_at` in its read mapper. Before deploying this service capability, its
mapper must accept nullable starts without dropping the page feed. NextAO's
read mapper picks named fields, so it ignores the new nullable
`observed_window` field (checked on ao-next main,
`packages/control-plane/statuspage.js`); mapping bounds there is a NextAO
follow-up. Only bounds-only writes leave `started_at` null, and NextAO does
not send `observed_window` yet. Its tool currently requires a start for
resolution-only writes, but other supported API callers can create
unknown-onset incidents. That client follow-up is outside this service MR.

Migration 0017 permits a null onset without rewriting history. Its down migration
restores the non-null constraint only when no unknown onsets exist, otherwise it
refuses the rollback without losing or fabricating history. Audit, timelines and
all existing keys remain intact.

Migration 0021 adds four nullable bound columns without rewriting existing
rows. Its down migration drops the columns. Recorded bounds remain in audit
entries and saved idempotency responses, and reapplying the migration starts
with empty live bounds.

### Idempotency and transactional side effects

The key is an opaque 1–128 character ASCII token (letters, digits, `_`, `-`),
unique per logical operation. Completed keys are retained for the lifetime of
the token/page, including retries beyond the rolling 30-day timestamp cutoff.
Namespace uniqueness by `(api_tokens.id, page_id, Idempotency-Key)`;
include method, versioned route (including target incident UUID), and normalized
validated payload in the request digest. Reusing a key for another route or body
returns 422 `idempotency_conflict`. Canonical normalization sorts/deduplicates
component IDs and expands documented defaults; notification intent is part of
the digest. Whitespace in Markdown content remains significant.

Atomically commit the incident/update and component links, audit entries,
internal event, optional durable subscriber notification intent, and stored
status/response/Location for the key. A retry with the same payload returns that
original 201/result/IDs with `Idempotency-Replayed: true`, even if the incident
has subsequently advanced. It creates no extra update, audit entry, `page_events`
notification, or subscriber delivery intent. Re-check current authorization
before revealing a stored replay. A client timeout after commit must be safe to
retry across API replicas or process restarts.

Concurrent identical requests serialize on the unique key and replay the winner;
if the wait times out, return 409 `idempotency_in_progress` with `Retry-After: 1`.
Rolled-back work leaves no successful key or side effects. Validation failures do
not consume the key. Lock the incident during an update so concurrent writers
produce a consistent append-only timeline and lifecycle. Committed replay is
looked up before age/future policy and effective-state validation. A changed input
with the same key conflicts, including after the timestamp cutoff. Never generate
a fresh key for a retry;
NextAO must carry one logical key through worker/control-plane retries, not just
generate it inside each outgoing HTTP request.

## Errors, versioning and compatibility

All API errors, including extraction/JSON errors, have one shape:

```json
{
  "error": {
    "code": "not_found",
    "message": "Resource not found",
    "request_id": "server-correlation-id",
    "retryable": false
  }
}
```

| HTTP | Codes and meaning |
| --- | --- |
| 400 | `invalid_incident_observed_window`, `invalid_request`, `invalid_cursor`, `idempotency_key_required`: invalid temporal fields or malformed UUID/JSON/header, invalid enum/field/limit, invalid notification intent. |
| 401 | `unauthorized`: missing/invalid/revoked/expired credential; Bearer challenge. |
| 403 | `insufficient_scope`, `actor_mismatch`, `not_reporter`: authenticated same-page identity cannot perform this operation, assert that reporter, or withdraw another reporter's incident. |
| 404 | `not_found`: absent/inaccessible page, incident, or component, without distinguishing foreign-page existence. |
| 409 | `idempotency_in_progress`: retry with same key after `Retry-After`. `incident_withdrawn`: the incident was withdrawn; not retryable. |
| 422 | `idempotency_conflict`: same key with a different operation/payload; do not retry unchanged. |
| 429 | `rate_limited`: honor `Retry-After`, preserve key. |
| 500 / 503 | `internal_error` / `source_unavailable` / `notifications_unavailable`: no SQL, credentials, or upstream private response in the message. Retryable with the same key. |

Unknown request fields are rejected with 400 to catch ignored notification or
scope inputs. Clients ignore additive response fields, but must fail an
incomplete refresh on unknown lifecycle/impact values rather than converting
them to healthy. Error `retryable` is true for `idempotency_in_progress` and 429/500/503, false otherwise;
the client still bounds retries and preserves a prior snapshot on uncertainty.

The path and envelope `version: 1` identify this integration independently of
the existing renderer/SSE contract and `/api/v1` admin API. Do not rename native
fields or remove compatibility aliases within v1. Additive optional fields are
compatible; changes to required inputs, lifecycle/impact semantics, pagination,
scope, or error meaning require a new major path. Support an announced successor
alongside v1 for at least 90 days, publish migration notes here and to integration
owners, and send `Deprecation`, `Sunset`, and `Link: <migration-url>; rel="deprecation"`
headers during that window. No silent redirect or unannounced v1 removal.

## Alignment required in ao-next!580

The three existing endpoint paths, `incidents`/`incident` envelopes, `nextCursor`,
UUID-compatible strings, `title`, component display objects, reporter and complete
update timeline remain compatible. Reads also receive the documented camelCase
timestamp/text/severity aliases. The following changes are required before
enabling `AO_STATUSPAGE_URL`:

1. Send `investigating` instead of `open`. Preserve native `impact`; translate
   outgoing UI severity info/warning/critical to none/minor/critical explicitly,
   and do not collapse incoming major into a stored critical impact.
2. Send native `body`/`impact` and `component_ids`; current !580 sends
   `text`/`severity` and cannot choose affected components. Add required explicit
   `deliver_notifications`; no inference from reporter or alert severity.
3. Inject page-scoped Bearer auth and `X-Status-Page-Id`. Provision a named token
   per authenticated agent/page, bind reporter attribution, and never trust
   arbitrary `reporter` JSON as the actor. !580's single no-argument `headers()`
   callback needs per-operation agent/page context or separate client instances.
4. Carry a durable logical `Idempotency-Key` on both POSTs and reuse it for retries.
   !580 currently sends none. Handle 409/422 and `Retry-After` deliberately.
5. Preserve `generated_at`, `FreshnessView`, and observation dates in the mapped
   result. !580 currently discards them and sets `stale = false` on any successful
   fetch. Distinguish source current/stale/unknown from transport availability;
   a cold/unavailable cache must remain unknown. Do not retain private data after
   authorization loss. Use authoritative detail lookup for not-found, rather
   than `get()` concluding absence from stale or incomplete cached rows.
6. Preserve/display `canonical_url`, `resolved_at`, and native timestamps/impact;
   fetch the separate maintenance feed without fabricating incident states.
   !580 currently has no maintenance model and drops these additional fields.
7. Do not silently truncate beyond !580's 4 MiB/100-cursor traversal limits.
   Keep the last complete snapshot and expose unavailability on bounds/errors;
   expand limits or design a later version if catalog size requires it. Fingerprints
   must cover native impact and component/timeline changes, excluding response
   generation time so a refetch alone does not mark everything unread.

## Implementation acceptance (future work)

Contract fixtures must cover both lifecycle histories and multi-component
incidents, UUID/timestamp ties across pagination, complete historical traversal,
permalinks, maintenance verifying/overdue states, and unchanged native dates on
repeated reads. Stop observations while continuing successful reads: age must
increase to stale; an unobserved component must remain unknown.

In an isolated page, exercise create → identified → monitoring → resolved →
resolved follow-up → reopen. Assert stable incident/update UUIDs, resolution-time
rules, identifiable actors, and same-page component constraints on both writes.
Replay identical create/update requests after simulated lost responses, restart,
and concurrency: row, audit, internal event and notification-intent counts must
not increase. Conflicting keys, revoked tokens, foreign pages/components, missing
notification intent, unavailable storage and lost authorization must match the
errors above. Run live recovery acceptance with SRE and deployment under #8;
this docs-only MR makes no claim that those checks have run.
