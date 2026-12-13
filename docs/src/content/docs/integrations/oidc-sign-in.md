---
title: OIDC sign-in
description: "How operators sign in to /admin through the OIDC provider."
sidebar:
  order: 2
---

## What it does

Operators sign in to the admin UI through an OpenID Connect provider. The status page runs
the authorization code flow with PKCE and `response_mode=query`, verifies the ID token
against the provider's keys, and issues its own 12-hour session cookie. Only accounts
granted admin with `status-admin admin grant <subject>`, or holding a role on at least one
page ([Page roles](/features/page-roles/)), get in.

## Set it up

1. Register an OAuth application at the provider with scopes `openid profile email` and the
   callback `https://status.undefined83.org/auth/callback`.
2. Set `STATUS_PAGE_OIDC_ISSUER`, `STATUS_PAGE_OIDC_CLIENT_ID`,
   `STATUS_PAGE_OIDC_CLIENT_SECRET` and `STATUS_PAGE_OIDC_REDIRECT_URI` on web, and
   `STATUS_PAGE_SESSION_KEY` (hex, at least 32 bytes). Endpoints default to
   `<issuer>/oauth/authorize`, `<issuer>/oauth/token` and `<issuer>/oauth/discovery/keys`
   (GitLab's layout); override with `STATUS_PAGE_OIDC_AUTHORIZE_ENDPOINT`,
   `…_TOKEN_ENDPOINT` and `…_JWKS_URI`.
3. Grant admin to each operator who runs every page. For someone who looks after only some
   pages, give them a role on those pages instead ([Page roles](/features/page-roles/)).

If any of the four required settings is missing, sign-in is disabled and admin REST accepts
only bearer tokens.

## What it needs

| Need | Detail |
|---|---|
| Permissions | An OAuth application at the provider; admin grants in this database |
| Secrets | Client secret and session key, in the `status-page` namespace's runtime Secret (managed in `infra/apps-gitops`) |
| Network access | web → the provider's token and keys endpoints over HTTPS |

Which provider production uses is configured in GitOps, not in this repository.

## How to tell it's working

- `/auth/login` redirects to the provider and back to `/admin` after sign-in.
- `GET /healthz/auth` returns sign-in counters (missing, invalid, revoked and valid sessions,
  and flow outcomes) with the running revision.
