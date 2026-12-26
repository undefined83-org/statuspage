---
title: Configuration reference
description: "Every environment variable: name, type, default, effect."
sidebar:
  order: 3
---

Every setting is an environment variable. Which matter in production, and their production
values, are on [Configuration](/operations/configuration/). Secrets marked _ref_ must be given
as `<NAME>_FILE` (a path) or `<NAME>_ENV` (the name of another variable); the bare name is
rejected.

## Shared (web, service, migrate, CLI)

| Name | Type | Default | Effect |
|---|---|---|---|
| `DATABASE_URL` | PostgreSQL URL | required | Database for everything; standard `PG*` variables fill gaps but a full URL is preferred |
| `DATABASE_POOL_MAX` | integer | `10` | Connections per process pool |
| `MIGRATE_ONLY` | `1` | unset | With `web` or `service`: migrate and exit |
| `NODE_ENV` | string | `production` (image) | Node environment |

## Web

| Name | Type | Default | Effect |
|---|---|---|---|
| `HOST` | address | `0.0.0.0` | Listen address |
| `PORT` | integer | `8080` (image), `3000` (direct) | Listen port |
| `BIND_ADDR` | `host:port` | unset | Legacy: its port is used when `PORT` is unset |
| `ORIGIN` | URL | unset | Public origin for adapter-node request URLs; set behind a proxy |
| `PROTOCOL_HEADER`, `HOST_HEADER`, `PORT_HEADER` | header names | unset | adapter-node origin headers from a trusted proxy |
| `BODY_SIZE_LIMIT` | bytes | `2097152` | Request body limit |
| `STATUS_PAGE_PUBLIC_URL` | https URL | unset | Canonical origin for `canonical_url`s and links; preferred over `ORIGIN`, then `PUBLIC_BASE_URL`. One of the three is required for the public JSON API and the incident API (else `503`) |
| `PUBLIC_BASE_URL` | URL | unset | Last fallback for the canonical origin |
| `STATUS_PAGE_ROOT_SLUG` | slug | unset | Page served at `/`; unset or unknown makes `/` an empty 404 |
| `STATUS_PAGE_PAGE_CACHE_MS` | integer ms | `5000` | How long a rendered public page is reused. Any status, incident or maintenance change clears it at once. Replies carry `Cache-Control: public, max-age=0, s-maxage=<seconds>`, so a CDN may hold them as long. `0` turns the cache off |
| `STATUS_PAGE_PAGE_CACHE_STALE_MS` | integer ms | `30000` | How long after `STATUS_PAGE_PAGE_CACHE_MS` an expired page is still served while one render refreshes it in the background. Such replies carry `s-maxage=0`. Never applies after a change cleared the cache. `0` makes every expired page wait for a new render |
| `STATUS_PAGE_TRUSTED_PROXIES` | comma-separated IPs/CIDRs | loopback only | Proxies whose `X-Forwarded-For` is believed for rate limiting. The client is the rightmost entry outside these ranges. Set it to the network your ingress connects from (the cluster pod network in production); otherwise every visitor shares the ingress pod's rate-limit bucket |
| `STATUS_PAGE_ADMIN_TOKEN` | string | unset | Static bearer with full admin access (actor `token:service`) |
| `STATUS_PAGE_SESSION_KEY` | hex, ≥ 32 bytes | unset | Signs admin and subscriber sessions; fallback cursor key. Without it `/admin` and sign-in are off |
| `STATUS_PAGE_CURSOR_KEY` | hex, ≥ 32 bytes | session key | Signs incident API cursors |
| `STATUS_PAGE_PUBLIC_SUBSCRIBE` | `1` | unset (off) | Shows public subscription on the page |
| `STATUS_PAGE_OIDC_ISSUER` | URL | unset | OIDC issuer; all four required settings enable sign-in |
| `STATUS_PAGE_OIDC_CLIENT_ID` | string | unset | OAuth client id |
| `STATUS_PAGE_OIDC_CLIENT_SECRET` | secret | unset | OAuth client secret |
| `STATUS_PAGE_OIDC_REDIRECT_URI` | URL | unset | Callback, `https://<host>/auth/callback` |
| `STATUS_PAGE_OIDC_AUTHORIZE_ENDPOINT` | URL | `<issuer>/oauth/authorize` | Authorization endpoint |
| `STATUS_PAGE_OIDC_TOKEN_ENDPOINT` | URL | `<issuer>/oauth/token` | Token endpoint |
| `STATUS_PAGE_OIDC_JWKS_URI` | URL | `<issuer>/oauth/discovery/keys` | Signing keys |
| `ADMIN_DIR` | path | `/app/admin` (image), `admin` (direct) | Built admin UI; needs `index.html` |
| `PUBLIC_STATIC_DIR` | path | `/app/public/static` (image), `public/static` | Stylesheets and fonts |
| `ADDRESS_HEADER` | — | must be unset | Web refuses to start if set |
| `STATUS_PAGE_OUTER_HTTP_SECURITY` | — | internal | Set by the web listener; do not configure |

## Service

| Name | Type | Default | Effect |
|---|---|---|---|
| `STATUS_PAGE_PUBLIC_URL` | https URL | required | Origin for mail links; `http://` only for loopback |
| `STATUS_PAGE_MAIL_DISABLED` | `1`, `true`, `yes` | off | Turns mail delivery off and makes SMTP / mail-from settings optional. Incident webhooks are still delivered, with 5 attempts and the default backoff; queued mail stays pending |
| `STATUS_PAGE_MAIL_FROM` | mailbox | required unless mail disabled | `Name <address>` or `address` |
| `STATUS_PAGE_SMTP_HOST` | host | required unless mail disabled | Mail relay |
| `STATUS_PAGE_SMTP_TLS` | `starttls`, `tls`, `none` | `starttls` | `none` only for a loopback relay |
| `STATUS_PAGE_SMTP_PORT` | integer | `587` / `465` / `25` by TLS mode | Relay port |
| `STATUS_PAGE_SMTP_USERNAME` | string | unset | Needs the password, and the reverse |
| `STATUS_PAGE_SMTP_PASSWORD` | secret _ref_ | unset | Relay password |
| `STATUS_PAGE_SUBSCRIBER_TOKEN_KEY` | secret _ref_, ≥ 32 bytes | required | Signs confirm and unsubscribe links |
| `STATUS_PAGE_MAIL_TEST_MODE` | `1`, `true`, `yes` | off | Loopback relay and reserved test domains (`test`, `example`, `invalid`, `localhost`, `example.com/.net/.org`) only |
| `STATUS_PAGE_MAIL_RECIPIENT_DOMAINS` | comma-separated domains | unset (all) | Only these domains and their subdomains receive mail |
| `STATUS_PAGE_MAIL_MAX_ATTEMPTS` | integer | `5` | Clamped to 1–50 |
| `STATUS_PAGE_MAIL_POLL_SECONDS` | integer | `5` | Outbox poll when idle; at least 1 |
| `STATUS_PAGE_SERVICE_HEALTH_HOST` | host / IP | `0.0.0.0` | Health listener bind address (allows native Kubernetes `httpGet` probes) |
| `STATUS_PAGE_SERVICE_HEALTH_PORT` | integer | `8082` | Health listener port; also read by the image health check |

## Fixed behaviour (not configurable)

| What | Value |
|---|---|
| Scheduler tick / claim poll | 5 s / 1 s |
| Probes per claim pass | 16 |
| Retries of a down check | 1 |
| Stale check claim | 60 s |
| Mail batch / lease / backoff | 20 / 120 s / 60 s doubling to 1 h |
| Database connect timeout | 10 s |
| Session lifetime | 12 h |
| Service drain bound / supervisor kill | 35 s / 40 s |
