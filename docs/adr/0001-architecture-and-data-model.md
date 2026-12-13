# ADR-0001 — Architecture and data model

**Status**: accepted (STATUS-1 deliverable).
**Date**: 2026-05-31.
**Supersedes**: the scaffold stub.
**Gating contract**: this ADR is the contract every later STATUS item builds
on. No request-handler or schema code merges until it is in (CLAUDE.md hard
rule 1).

## Context

status-page replaces Kener (`rajnandan1/kener:v4.0.23`) at
`status.artyom-k.xyz`. Kener ships fleet-blocking quirks that motivated a
rebuild rather than a fork:

- **Page-scoped maintenances are ignored** — a maintenance window declared
  for one page leaks onto every page. This is the headline bug and the
  reason `page_id`-on-every-row is non-negotiable here.
- **No Category (component-group) CRUD** — categories are seed-only.
- **Asymmetric `POST /pages`** — the create body is not the shape the API
  returns, so round-tripping a page needs hand-translation.
- **No monitor-JSON import CLI** — no scripted way to bulk-load monitor
  definitions.

The target stack (README.md) is fixed: Rust + Axum backend, htmx + Tera for
the public surface, SvelteKit for admin, PostgreSQL 16 with `LISTEN/NOTIFY`
as the realtime spine, GitLab OIDC for admin auth. No Redis, no JS bundle on
the public page, no `deploy:` CI stage. This ADR records *how* those pieces
fit together and *what* the data model is, with the alternatives weighed and
the costs named.

Where a decision mirrors `web-dev/pm-platform`, that is deliberate: same
GitLab group, same CI shape, same scoped-token philosophy. Divergences from
pm-platform are called out explicitly.

---

## Decision 1 — Crate boundaries

A Cargo workspace with three Rust crates plus two non-Rust asset trees.

| Crate / dir | Kind | Owns |
|---|---|---|
| `db/` | library | sqlx `PgPool` setup, compile-time-checked queries, row/domain types, the SQL migrations. The single source of truth for the schema. No HTTP, no business policy. |
| `api/` | binary | Axum router (public Tera, REST, SSE, `/admin/*` static, `/mcp`), tower middleware (`require_admin`, audit), the GitLab OIDC flow, the `LISTEN` consumer + per-page broadcast fan-out, SSE handlers. Renders Tera; embeds the built `admin/` bundle and `public/` templates. |
| `worker/` | binary | Notification dispatcher. `LISTEN`s for queued notifications, fans out over email / SMS / webhook / Slack with retry + backoff. Owns scheduled-maintenance state transitions (it already runs a loop). |
| `admin/` | SvelteKit (npm) | Hydrated admin UI. Built with `@sveltejs/adapter-static` into a bundle embedded in the `api` binary at build time. |
| `public/` | Tera templates | Server-rendered public page partials. Static, cacheable, served by `api`. |

**How they communicate.** Only through PostgreSQL. `api` and `worker` are
separate OS processes that share *types and queries* (the `db` crate) but
never call each other directly — no in-process channel, no RPC, no broker.
A mutation in `api` writes the row **and** an outbox row in the same
transaction, then `pg_notify`s; `worker` consumes from the outbox via
`LISTEN`. This is the one durable seam between the request path and the
fan-out path.

**Alternatives considered.**
- *Single binary with a background task instead of a separate `worker`.*
  Rejected: notification fan-out (SMTP timeouts, webhook retries, Slack rate
  limits) must not share a runtime with the request path, where a slow
  third-party call would consume request-serving capacity. A separate
  process also lets the two scale and restart independently.
- *Redis / NATS as the api↔worker bus.* Rejected by the no-Redis constraint
  and because PostgreSQL `LISTEN/NOTIFY` plus a durable outbox table already
  gives at-least-once delivery without a second piece of infrastructure to
  operate.
- *`db` as a binary or merged into `api`.* Rejected: `worker` needs the same
  query types, and a library crate keeps the schema authority in one place
  that both binaries depend on.

**Consequences.** Two binaries to build, ship, and supervise (one extra
distroless target in the Dockerfile). PostgreSQL becomes load-bearing for
both storage and messaging — acceptable at this scale, but the outbox is the
documented migration point if fan-out volume ever outgrows `LISTEN/NOTIFY`.

---

## Decision 2 — Auth split

Three principal classes, each entering the tower pipeline at a different
layer. The boundary is enforced **at the router-group level, never
per-handler** — forgetting middleware on one route is the failure mode this
design exists to prevent (mirrors pm-platform auth invariant 1).

**Anonymous public.** No auth layer at all. Covers `GET /{slug}` (Tera),
`GET /sse/page/{slug}`, RSS/JSON history feeds, and the subscriber sign-up
`POST`. These routes live in a router with no auth `Layer` attached.

**Admin.** Two credential forms resolve to one `AdminIdentity`:
- *Session cookie* — GitLab OIDC (discovery + PKCE) mints an HMAC-signed
  cookie carrying `{user_id, role, exp}`. Used by the SvelteKit admin UI in
  the browser. Per-page authority comes from an `admin_page_roles`
  membership table (owner / editor / viewer).
- *Scoped bearer token* — `spat_p_<page-uuid>_<hash>` (Decision 5). Used by
  CI, scripts, and `/mcp`. The page scope is embedded in the token itself.

A single `require_admin` tower layer, applied at the admin router group,
accepts either form and rejects:
- **401** — no credential, or an invalid/expired/revoked one.
- **403** — a *valid* session whose `role` is below admin (authenticated but
  not authorised at all).
- **404** — a valid credential used against a page it has no scope/membership
  for. We do not disclose that the page exists to someone not entitled to it
  (the pm-platform 404-not-403 invariant, applied wherever a page id or slug
  appears in an admin URL).

**Subscriber (double-opt-in email).** Subscribers never hold a login.
`POST /subscribe` writes a `subscriber` + `subscription` in `pending` state
and emails a confirmation link carrying a single-use opaque capability
token. `GET /subscribe/confirm/{token}` flips the subscription to
`confirmed`; only then does `worker` ever notify that address. Every
notification email carries an unsubscribe capability token. These tokens are
bare capabilities, not sessions — possession is authorisation, and each is
single-purpose.

**Alternatives considered.**
- *Local admin password auth.* Rejected — pm-platform already standardises on
  the same GitLab OIDC issuer; reusing it means one identity source and no
  password storage here.
- *Single-opt-in subscribe.* Rejected — without confirmation the page becomes
  an open relay for sending mail to arbitrary addresses. Double-opt-in is the
  baseline anti-abuse posture.

**Consequences.** The 404-not-403 rule costs operator debuggability (a
missing membership and a missing page look identical in logs) — accepted, and
mitigated by logging the real distinction server-side via `httperr`-style
wrapping. Two admin credential forms means `require_admin` must normalise
both before any handler runs; that normalisation is the one place scope is
decided.

---

## Decision 3 — Realtime spine

`PostgreSQL LISTEN/NOTIFY → tokio::sync::broadcast → per-page SSE channels`,
entirely in-process inside `api`. No Redis pub/sub, no external bus.

**Flow.**
1. An admin mutation commits the row in a transaction, then fires
   `pg_notify('page_events', payload)` (from the handler, or a table trigger
   for inserts/updates we always want broadcast).
2. `api` holds **one** dedicated PostgreSQL connection running
   `LISTEN page_events`. Every `api` instance does this independently.
3. On a notification, the listener routes into a per-page
   `tokio::sync::broadcast::Sender<Event>`, looked up in an in-memory
   `RwLock<HashMap<PageId, Sender>>` (lazily created on first subscriber,
   dropped when the last receiver closes).
4. `GET /sse/page/{slug}` resolves `slug → page_id`, subscribes to that
   page's broadcast `Receiver`, and streams Server-Sent Events. On each
   event it **re-fetches** the full entity (the payload carries only ids) and
   renders the matching Tera partial.

**Payload shape and size bound.** The notify payload is compact JSON and
never carries a body — `LISTEN/NOTIFY` payloads are capped at 8 kB
(CLAUDE.md footgun). Shape:

```json
{ "page_id": "<uuid>", "kind": "incident", "id": "<uuid>", "slug": "<page-slug>", "op": "insert" }
```

`kind ∈ {incident, incident_update, maintenance, component}`,
`op ∈ {insert, update}`. The handler validates the serialised payload is
< 7900 bytes before notifying; bodies are re-fetched in the SSE handler.

**htmx swap-target naming.** The SSE handler names each emitted event so the
public template's `hx-ext="sse"` block swaps the right node:
- *Update to an existing entity* → event name `{kind}-{id}` (e.g.
  `incident-{id}`), swapped into the element with the matching `sse-swap`
  attribute / `id`.
- *Insert of a new entity* → event name `{kind}-new`, appended into the list
  container `#{kind}s` (e.g. `#incidents`) via htmx's swap. The rendered
  fragment for a new incident itself carries `id="incident-{id}"` so
  subsequent updates target it directly.

**Reconnect stampede guard** (CLAUDE.md footgun). The public template sets a
jittered SSE `retry` with a cap so that an `api` redeploy doesn't trigger a
synchronised reconnect storm from every open page.

**Alternatives considered.**
- *One `LISTEN` channel per page.* Rejected — `LISTEN` channel names are
  static identifiers, so per-page channels mean either a connection per page
  (doesn't scale) or dynamic `LISTEN`/`UNLISTEN` churn. A single
  `page_events` channel with in-process routing by `page_id` is simpler and
  bounded by one connection per `api` instance.
- *Pushing the full incident body through `NOTIFY`.* Rejected by the 8 kB
  cap and because re-fetch keeps the SSE handler authoritative over rendering.
- *WebSockets for the public page.* Rejected — SSE is one-directional
  (server→client) which is exactly the public need, degrades over plain HTTP,
  and is htmx-native. WS is reserved for the admin UI if it ever needs it.

**Consequences.** SSE fan-out state is per-`api`-instance. This *is*
horizontally scalable without sticky sessions precisely because every
instance runs its own `LISTEN` and fans out only to its own connected
clients — a `NOTIFY` reaches all listening connections. The cost is one
held PostgreSQL connection per instance dedicated to listening, and that the
broadcast map is rebuilt from scratch on instance restart (clients
reconnect, which is fine).

---

## Decision 4 — Entity model

Core tables and their relationships. **Every per-page entity carries
`page_id uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE` from day
one** — this is the structural fix for Kener's maintenance-leak bug and is
not deferrable (CLAUDE.md hard rule 2).

```
pages
  └─ component_groups   (page_id)
        └─ components    (page_id, group_id NULL)
  └─ incidents          (page_id)
        └─ incident_updates (page_id, incident_id)
  └─ maintenances       (page_id)
  └─ subscribers        (page_id)
        └─ subscriptions (page_id, subscriber_id, component_id NULL)
  └─ audit_log          (page_id)
```

| Table | Key columns | FK behaviour |
|---|---|---|
| `pages` | `id`, `slug` (unique), `name`, branding | root |
| `component_groups` | `id`, `page_id`, `name`, `position` | `page_id` → `pages` CASCADE |
| `components` | `id`, `page_id`, `group_id?`, `name`, `status`, `position` | `page_id` CASCADE; `group_id` → `component_groups` SET NULL |
| `incidents` | `id`, `page_id`, `title`, `status` (investigating→identified→monitoring→resolved), `impact`, `started_at`, `resolved_at?` | `page_id` CASCADE |
| `incident_updates` | `id`, `page_id`, `incident_id`, `status`, `body` (markdown), `created_at` | `page_id` CASCADE; `incident_id` → `incidents` CASCADE |
| `maintenances` | `id`, `page_id`, `title`, `status` (scheduled→in_progress→completed), `scheduled_start`, `scheduled_end` | `page_id` CASCADE |
| `subscribers` | `id`, `page_id`, `email`, `state` (pending/confirmed), `confirm_token_hash`, `unsubscribe_token_hash` | `page_id` CASCADE |
| `subscriptions` | `id`, `page_id`, `subscriber_id`, `component_id?` (NULL = whole page) | `page_id` CASCADE; `subscriber_id` CASCADE; `component_id` → `components` CASCADE |
| `audit_log` | `id`, `page_id`, `actor`, `action`, `entity_type`, `entity_id`, `before`, `after`, `created_at` | `page_id` CASCADE; `entity_id` is a **bare uuid, no FK** |

**The `page_id`-everywhere rule, stated precisely.** Even where `page_id` is
transitively derivable (an `incident_update` could reach its page through its
`incident`), it is **denormalised onto every row**. Two reasons: (1) scope
checks and the `LISTEN` payload never need a join, and (2) a `NOT NULL`
`page_id` makes it structurally impossible for a row to silently belong to
"no page" / "every page" — which is exactly how Kener leaked. The service
layer sets `page_id` on every insert; it is never a caller-supplied field on
nested routes (it comes from the URL's page scope).

**Cascade rationale.** Deleting a `page` is a deliberate, rare admin
operation and legitimately erases the page's entire subtree, so `pages → *`
is `ON DELETE CASCADE`. `audit_log.entity_id` is intentionally **not** an FK:
deleting one incident must not delete its audit trail. The audit row's
`page_id` *does* cascade, because page deletion is the one legitimate erasure
of the whole record.

**Alternatives considered.**
- *Rely on transitive scope (no `page_id` on `incident_updates` etc.).* This
  is precisely Kener's bug; rejected on principle.
- *`component_groups` as a nullable enum column on `components`.* Rejected —
  STATUS-6 requires Category CRUD (create/rename/reorder/delete groups), which
  needs a first-class table with its own `position`.
- *Soft-delete everywhere.* Deferred — not needed for v0.1; the audit log
  already preserves history of mutations.

**Consequences.** Write-time discipline: every insert path must populate
`page_id`. This is enforced by `NOT NULL` plus centralising inserts in the
service layer rather than trusting handlers. Denormalisation means a page
re-parent (moving an entity between pages) is not a supported operation —
acceptable, as that has no product meaning.

---

## Decision 5 — Admin token / session model

**Scoped admin tokens.** Format `spat_p_<page-uuid>_<hash>` ("status-page
admin token, page-scoped"). It follows pm-platform's opaque-token
discipline:

- The token is opaque; only its **SHA-256 hash is persisted**. Verification
  recomputes the hash and constant-time compares against the stored row.
- The `_p_<page-uuid>_` segment embeds the scope *in the token string*, so a
  lookup is keyed by `(page_id, token_hash)` and the scope is
  self-describing — no separate token-membership table.
- A leading display prefix is safe to show in logs/UI; the secret is not
  re-derivable from it.
- Revocation and expiry are checked on **every** request, never cached.

**Verification + the 404 rule.** Parse the `page-uuid` and the random
segment from the URL-presented token, recompute the SHA-256 over the whole
raw string, and compare against that page's token rows. A token minted for
page A presented against page B's URL resolves to no row → **404** (not 403):
we do not leak that page B exists. Missing/garbage token → 401.

**Divergence from pm-platform.** pm-platform's `IDENT:hash` qualified
reference is a *soft anti-hallucination gate stacked on top of* a
`project_members` row — the membership is the real authority. Here there is
no token-membership table: for token principals the embedded `page-uuid`
**is** the authority. Tokens are the credential and the scope at once. (OIDC
*session* principals still resolve page authority through the
`admin_page_roles` table — that path keeps the membership model.)

**Session cookie.** OIDC (PKCE) → HMAC-signed cookie `{user_id, role, exp}`.
`role` gates admin access globally (401/403); per-page authority for session
users comes from `admin_page_roles` (owner/editor/viewer), 404-not-403 on a
page with no membership row.

**Public API.** Unauthenticated. Read-only history/feed endpoints and the
subscriber-signup `POST` only.

**Alternatives considered.**
- *Scope stored only in the DB row, opaque random token.* Rejected — embedding
  the page uuid makes the token self-describing and the lookup unambiguous,
  and lets the 404 decision happen before any role logic.
- *JWT admin tokens.* Rejected — opaque + hashed-at-rest matches pm-platform
  and avoids signing-key rotation pain and unbounded-lifetime JWT footguns.

**Consequences.** A page's uuid is immutable (it is baked into live tokens);
pages are never re-keyed. Two authority models coexist (embedded-scope for
tokens, membership-table for sessions) — documented here so the split is
intentional, not accidental.

---

## Decision 6 — MCP surface

`api` exposes an MCP streamable-HTTP endpoint at `/mcp`, behind
`require_admin` with a `spat_p_*` scoped token. MCP tools are a **subset of
the admin REST surface and reuse the same service layer** — the handler logic
is not duplicated; the MCP tool and the REST handler call the same function
(mirrors pm-platform's "tools mirror REST handlers, keep them in sync").

**Key property: tools never take a `page_id` argument.** The page scope comes
from the token, so an agent physically cannot address a page other than the
one its token is scoped to. This is the agent-isolation guarantee.

Initial tool set:
- `list_components`, `create_component`, `set_component_status`
- `create_incident`, `add_incident_update`, `resolve_incident`
- `schedule_maintenance`, `start_maintenance`, `complete_maintenance`

Excluded from MCP for v0.1: subscriber management, bulk export, anything that
emails real users (kept on the human-reviewed REST/admin path).

**Alternatives considered.** A separate MCP binary (rejected — it would
duplicate the auth + service layer; co-locating in `api` keeps one code path)
and tools that accept an explicit `page_id` (rejected — it would reintroduce
the cross-page write that the embedded-scope token exists to prevent).

**Consequences.** Every new write REST handler should land with its MCP
mirror (or a deliberate note that it is REST-only), or the two surfaces
drift. CI should grow a check for this as the surface grows.

---

## Decision 7 — Kener parity scope (v0.1 vs deferred)

Cross-references the STATUS-6 tracker. What this architecture **fixes in
v0.1**:

- ✅ Page-scoped maintenances honour `page_id` — structural, day one
  (Decision 4). The leak bug cannot recur.
- ✅ Symmetric `POST /pages` — the create body is the same shape the API
  returns. A page round-trips without translation.
- ✅ Category (component-group) CRUD — first-class `component_groups` table
  with REST + admin UI (Decision 4).
- ✅ `page_id` on every per-page row.
- ✅ Audit log on every admin mutation (lands with STATUS-4; CLAUDE.md hard
  rule 5).

**Deferred past v0.1** (tracked on STATUS-6, not bolted on now):

- ⏳ Monitor-JSON import CLI — shipped with the admin binary later.
- ⏳ Subscriber channels beyond email — `worker` is structured for SMS /
  webhook / Slack, but v0.1 delivers email first.
- ⏳ RSS + JSON history feeds.
- ⏳ Uptime % over rolling windows — the computation source (incident-derived
  vs synthetic checks) is an open question (below).
- ⏳ Brandable themes (per-page) — `pages` reserves branding columns; theming
  engine is later.
- ⏳ **Custom domain support + per-domain cert provisioning** — explicitly out
  of v0.1 (CLAUDE.md footgun). Traefik on the host already terminates TLS for
  the single apex `status.artyom-k.xyz`; ACME-per-custom-domain is its own
  subsystem and is not bolted on here.
- ⏳ Role-based access beyond owner/editor/viewer.

---

## Consequences (cross-cutting) and open questions

**Knowingly traded away.**
- *Operational surface:* two binaries and a hard dependency on PostgreSQL for
  both storage and messaging. No second datastore to run, but PostgreSQL is
  now load-bearing for realtime and the notification queue.
- *Public interactivity:* the htmx-only public page has no client behaviour
  beyond SSE swaps. Rich editing lives entirely in the SvelteKit admin
  (CLAUDE.md hard rule 6). Accepted.
- *Debuggability:* 404-not-403 everywhere hides "forbidden" vs "absent" from
  clients; the real reason is logged server-side only.
- *Flexibility:* `page_id` denormalisation and scope-in-token make entities
  un-reparentable and pages un-rekeyable. Neither has product meaning, so the
  rigidity buys leak-safety for free.

**Open questions this ADR does not close.**
1. **Uptime source.** Is uptime % computed from incident/maintenance windows,
   or from synthetic component checks (which would add a checks/history
   table)? Deferred to STATUS-6.
2. **Maintenance state transitions.** `worker` owns the scheduled→in_progress
   →completed clock here, but whether `api` should also expose a manual
   override path is decided with the STATUS-5 slice.
3. **Custom-domain certificate strategy** (STATUS-6) — Traefik dynamic config
   vs an in-app ACME client. Not in v0.1.
4. **HA PostgreSQL.** The design assumes a single primary. Replica/failover
   topology is out of scope for v0.1.

---

## Build-order impact

- **STATUS-2** (schema migration 0001) implements Decision 4 verbatim:
  `pages`, `component_groups`, `components`, `incidents`, `incident_updates`,
  `maintenances`, `subscribers`, `subscriptions`, `audit_log`, every per-page
  row with `page_id NOT NULL`. sqlx query types land in `db/`.
- **STATUS-3** (scaffold finalisation) pins the deps implied here (axum,
  sqlx, tera, tower, tokio, tracing, serde, time, lettre) and stands up
  `admin/` (SvelteKit, static adapter, **npm** to match pm-platform).
- **STATUS-4** implements Decision 2's `require_admin` layer and Decision 5's
  session/token model; audit-log wiring lands here.
- **STATUS-5** exercises Decision 3 end-to-end as the gating integration test.
