---
title: Troubleshooting
description: "Symptoms, their causes, how to confirm them and the fix."
sidebar:
  order: 5
---

Commands below run inside the `status-page` namespace. The image has no shell, so run
tools as `kubectl exec <pod> -- node --experimental-strip-types core/src/bin/status-admin.ts …`.

## The page does not load

**Cause:** the web pod is not ready (database unreachable, pool exhausted) or not running.

**Confirm:** `GET /readyz` returns `503 not ready`, or the pod is not `Ready`. Check the
CloudNativePG cluster status and the web log for `PostgreSQL idle connection closed`.

**Fix:** restore the database (CNPG primary, credentials Secret). Web reconnects on its own;
restart the pod if the readiness check keeps failing after the database is back.

If `/readyz` returns `503 schema behind`, the database lacks a migration this image ships:
the `migrate` init container did not run on this digest, or a migration failed. Check
`kubectl logs <pod> -c migrate` and see [Pods crash-loop after a release](#pods-crash-loop-after-a-release).

## The page returns 404 at `/`

**Cause:** `STATUS_PAGE_ROOT_SLUG` is unset or names a page that does not exist; the bare
host is then an empty 404 by design.

**Confirm:** `GET /api/v1/pages` (admin) lists the slugs; compare with the web Deployment's
environment.

**Fix:** set `STATUS_PAGE_ROOT_SLUG` to the existing page's slug in GitOps and roll web.

## Statuses stop changing

**Cause:** the service process is down, crash-looping, or cannot reach the database, so no
checks are enqueued or run.

**Confirm:** the page's "data current through" time is older than a few check intervals, or
the incident API's `freshness.state` is `stale`. Check the service pod's status and log
(`background pass failed; retrying next tick`).

**Fix:** fix the service pod (its configuration fails fast at start: read the first error
line, for example `STATUS_PAGE_PUBLIC_URL is required`). Checks resume within 5 seconds of
it starting; stale claims are retaken after 60 seconds.

## A component shows down but the service works

**Cause:** the check, not the service: a malformed source config or assertion, a wrong
expected status, a DNS name the service pod cannot resolve, a target that blocks the
cluster's egress, or a timeout that is too short.

**Confirm:**

```sql
SELECT h.observed_at, h.status, h.latency_ms, h.detail
FROM component_checks_history h
WHERE h.component_id = '<component-id>'
ORDER BY h.observed_at DESC LIMIT 5;
```

`detail.error` or `detail.reason` names the problem (`bad http assertion: …`,
`status assertion failed`, `http timeout`, `dns resolve failed: …`).

**Fix:** correct the source's `config`, `timeout_ms` or target. While it is wrong,
[override the status](/using/override-a-component-status/) so the page stays truthful.

## A component shows degraded with no visible problem

**Cause:** a TLS certificate has fewer than 14 days left, a JSON status maps to `degraded`,
the Contabo page lists a recent interruption in our region, or (in the JSON API) the
component has never been checked: `unknown` is reported as `degraded_performance`.

**Confirm:** the latest `detail` (`days_left`, `observed`, `reason`, `interruptions`).

**Fix:** renew the certificate, or wait for the provider; for an unchecked component, see
[Statuses stop changing](#statuses-stop-changing).

## Pods crash-loop after a release

**Cause:** the `migrate` init container failed. Typical messages:
`migration N was previously applied but has been modified` (a migration file changed after
release), `… is missing in the resolved migrations` (an older image against a newer
database), or `while executing migration N` (the SQL failed).

**Confirm:** `kubectl logs <pod> -c migrate`.

**Fix:** never edit `_sqlx_migrations` by hand. Roll forward to an image that contains every
applied migration, or revert the schema first ([Database migrations](/operations/database-migrations/)).

## Admin sign-in fails

**Cause:** OIDC settings incomplete, a wrong callback URL, no or short session key, or the
account is neither granted admin nor given a role on any page.

**Confirm:** `GET /healthz/auth` counters (`session.invalid`, `session.revoked`, flow
failures); `status-admin admin list`; `GET /api/v1/pages/{id}/roles` for page roles. A signed-in
account with neither gets 403.

**Fix:** complete the four `STATUS_PAGE_OIDC_*` settings and `STATUS_PAGE_SESSION_KEY`;
then either give the account a role on the pages it needs ([Page roles](/features/page-roles/))
or, for someone who runs every page, `status-admin admin grant <subject>`.

## An agent gets 401, 404 or 503 from the incident API

**Cause:** 401: token wrong, revoked, expired, or not page-bound. 404: `X-Status-Page-Id`
is not the token's page. 503 `source_unavailable` on lists: no cursor key, or
`STATUS_PAGE_PUBLIC_URL` missing.

**Confirm:** `status-admin token list --all` shows the token's state and page.

**Fix:** mint a new page-bound token, or set the missing web setting.

## Subscribers get no mail

**Cause:** expected today: production runs mail in test mode and public subscription is off.

**Confirm:** `GET /api/v1/pages/<page-id>/notifications` shows rows in `pending` or `failed`
with `last_error`.

**Fix:** none until a production mail relay is chosen; see
[SMTP mail relay](/integrations/smtp-mail-relay/).
