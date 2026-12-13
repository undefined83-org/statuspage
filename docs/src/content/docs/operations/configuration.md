---
title: Configuration
description: "The settings that matter in production, grouped by purpose."
sidebar:
  order: 2
---

## Where settings are set

All settings are environment variables on the two Deployments in `infra/apps-gitops`
(`status-page/web.yaml`, `status-page/service.yaml`). Secret values come from Kubernetes
Secrets in the `status-page` namespace. A change is a GitOps merge request; Flux rolls the
pods. The full list is in the [Configuration reference](/reference/configuration/).

## Database

| Setting | What to set it to in production | Why |
|---|---|---|
| `DATABASE_URL` | The CNPG application Secret's `uri` | Both processes and the `migrate` init containers |
| `DATABASE_POOL_MAX` | Small (production web uses 5) | Per process; web's `LISTEN` connection comes from this pool, and web holds up to 2 more for admin and subscribe rate limits. The service's background jobs (pg-boss) hold up to 2 more. Production: 2 web × (5 + 2) + service 5 + 2 = 21 of the database's 50, and `migrate` 1 more while it runs |

## Public origin and routing

| Setting | What to set it to in production | Why |
|---|---|---|
| `ORIGIN` | `https://status.undefined83.org` | adapter-node builds request URLs from it |
| `STATUS_PAGE_PUBLIC_URL` | `https://status.undefined83.org` | Canonical links in the APIs and mail; required by service |
| `STATUS_PAGE_ROOT_SLUG` | The undefined83 page's slug | Serves that page at `/`; old `/<slug>/…` links redirect |
| `STATUS_PAGE_TRUSTED_PROXIES` | The gateway's addresses, once verified | Rate limits use the client IP from `X-Forwarded-For` only behind a trusted proxy. Unset trusts loopback only |

## Sign-in and sessions

| Setting | What to set it to in production | Why |
|---|---|---|
| `STATUS_PAGE_OIDC_ISSUER`, `_CLIENT_ID`, `_CLIENT_SECRET`, `_REDIRECT_URI` | The OAuth application; callback `https://status.undefined83.org/auth/callback` | Admin sign-in |
| `STATUS_PAGE_SESSION_KEY` | 64+ hex characters, from a Secret | Signs sessions; also the fallback cursor key |
| `STATUS_PAGE_CURSOR_KEY` | Optional, 64+ hex characters | Signs incident API cursors |
| `STATUS_PAGE_ADMIN_TOKEN` | Unset | A static full-admin bearer; use `status-admin` tokens instead |

## Mail (service)

| Setting | What to set it to in production | Why |
|---|---|---|
| `STATUS_PAGE_MAIL_DISABLED` | `1` (when no SMTP relay is configured) | Disables the mail delivery worker cleanly without dummy loopback SMTP settings |
| `STATUS_PAGE_MAIL_TEST_MODE` | `1` (only when testing against a local loopback relay) | Loopback relay and reserved test domains only |
| `STATUS_PAGE_SMTP_HOST`, `_PORT`, `_TLS`, `STATUS_PAGE_MAIL_FROM` | Required unless `STATUS_PAGE_MAIL_DISABLED=1` | SMTP relay and sender settings when mail delivery is enabled |
| `STATUS_PAGE_SUBSCRIBER_TOKEN_KEY_FILE` | The mounted key file | Required; keep it stable so subscriber links stay valid |

## Public subscription

| Setting | What to set it to in production | Why |
|---|---|---|
| `STATUS_PAGE_PUBLIC_SUBSCRIBE` | Unset (off) | The page must not offer mail that is not delivered |

## Never set

`ADDRESS_HEADER` (web refuses to start: it would bypass the trusted-proxy check) and
`STATUS_PAGE_OUTER_HTTP_SECURITY` (internal, set by the web listener itself).
