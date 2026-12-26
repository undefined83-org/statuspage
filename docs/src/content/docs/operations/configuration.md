---
title: Configuration
description: "The settings that matter in production, grouped by purpose."
sidebar:
  order: 2
---

## Where settings are set

All settings are environment variables on the web and service workloads
(for example Kubernetes Deployments or Compose services). Secret values come from
runtime Secrets, never committed to Git. The full list is in the
[Configuration reference](/reference/configuration/).

## Database

| Setting | What to set it to in production | Why |
|---|---|---|
| `DATABASE_URL` | The CNPG application Secret's `uri` | Both processes and the `migrate` init containers |
| `DATABASE_POOL_MAX` | Small (production web uses 5) | Per process; web's `LISTEN` connection comes from this pool, and web holds up to 2 more for admin and subscribe rate limits. The service's background jobs (pg-boss) hold up to 2 more. Production: 2 web × (5 + 2) + service 5 + 2 = 21 of the database's 50, and `migrate` 1 more while it runs |

## Public origin and routing

| Setting | What to set it to in production | Why |
|---|---|---|
| `ORIGIN` | `https://status.example.org` | adapter-node builds request URLs from it |
| `STATUS_PAGE_PUBLIC_URL` | `https://status.example.org` | Canonical links in the APIs and mail; required by service |
| `STATUS_PAGE_ROOT_SLUG` | The Example page's slug | Serves that page at `/`; old `/<slug>/…` links redirect |
| `STATUS_PAGE_TRUSTED_PROXIES` | The gateway's addresses, once verified | Rate limits use the client IP from `X-Forwarded-For` only behind a trusted proxy. Unset trusts loopback only |

## Sign-in and sessions

| Setting | What to set it to in production | Why |
|---|---|---|
| `STATUS_PAGE_OIDC_ISSUER`, `_CLIENT_ID`, `_CLIENT_SECRET`, `_REDIRECT_URI` | The OAuth application; callback `https://status.example.org/auth/callback` | Admin sign-in |
| `STATUS_PAGE_SESSION_KEY` | 64+ hex characters, from a Secret | Signs sessions; also the fallback cursor key |
| `STATUS_PAGE_CURSOR_KEY` | Optional, 64+ hex characters | Signs incident API cursors |
| `STATUS_PAGE_ADMIN_TOKEN` | Unset | A static full-admin bearer; use `status-admin` tokens instead |

## Mail (service)

| Setting | What to set it to in production | Why |
|---|---|---|
| `STATUS_PAGE_MAIL_DISABLED` | `1` (when no SMTP relay is configured) | Turns mail delivery off cleanly without dummy loopback SMTP settings. Incident webhooks are still delivered (5 attempts, backoff from 1 minute); queued mail waits until mail is configured |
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

## Private readers

For a dedicated internal site, configure OIDC and the session key, then set
`STATUS_PAGE_PRIVATE_VIEWERS` on the web process to a JSON array of OIDC subject
IDs such as `["team-member-1","team-member-2"]`. Restart the web process after
changes. An unset variable preserves public access. An empty or malformed list
is a configuration error. Use a separate hostname and database for a private site.
Disable public subscriptions and avoid sending private incident information to
external channels. Keep shared edge caching off for this hostname.

A signed-out browser is directed to sign in and returned to the requested page.
Readers can see **all pages in that deployment**. This setting grants no admin
permissions. Admins also need a listed subject to browse the reader site.
JSON, live streams, subscription screens and feeds require the same signed-in
browser. External readers and public embeds cannot use those private feeds.
Existing management APIs and incident integrations keep their own authorization.
Remove the setting and restart only when intentionally making the site public.

## First page for signed-in teams

`STATUS_PAGE_SELF_SERVICE` defaults to false. On a dedicated installation with a
trusted OIDC issuer, set it to true on the web server and restart to allow each
signed-in user to create one page through the API. Leave it off on shared
production sites unless every member of the issuer may publish a page.

A signed-in browser can POST JSON such as `{"slug":"team-one","name":"Team One"}`
to `/api/v1/pages` from the same origin. A successful request returns 201 and
the page ID. The creator becomes the page owner and can now open `/admin` to add
components and publish incidents. The public URL is `/team-one`. Private reader
settings still apply. The first release of this feature is API-only.

Use 3–63 lowercase letters, digits or hyphens for the address. Start with a letter
and finish with a letter or digit. The page name must be 1–100 characters.
A duplicate address or a second page returns 409. Transferring ownership does not
reset the limit. A global admin can delete a page to free the slot. Turning
self-service off preserves pages and roles. No global administrator or probe
configuration rights are granted.
