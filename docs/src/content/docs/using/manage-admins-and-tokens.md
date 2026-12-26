---
title: Manage admins and tokens
description: "Grant and revoke admin sign-in, and create, list and revoke API tokens."
sidebar:
  order: 6
---

## What you'll achieve

The right people can sign in to `/admin`, and every automation has its own revocable token.

## What you need first

- A shell where `status-admin` can reach the database: `DATABASE_URL` set, either in a
  checkout (`npm run status-admin -w core -- …`) or inside a status-page pod. See
  [CLI](/reference/cli/).
- For admins: the person's OIDC subject (the `sub` claim the sign-in provider issues).

## Steps

1. **Grant admin** to a person. They can then sign in at `/admin` through `/auth/login`.

   ```sh
   status-admin admin grant <subject>
   # Granted admin to '<subject>' (new identity created — takes effect on next login).
   ```

2. **List admins** with `status-admin admin list`. **Revoke** with
   `status-admin admin revoke <subject>`; any live session ends immediately.

3. **Create a token** for each automation. Scopes:

   | Scope | `--page` | Grants |
   |---|---|---|
   | `admin` | not allowed | The whole admin REST API (`/api/v1`) |
   | `read` | optional | With `--page`: GET on the incident API for that page. Without: no access yet |
   | `incident:write` | required | Read and write incidents on that page through `/api/nextao/v1`; no admin access |

   ```sh
   status-admin token create --name deploy-bot --scope admin --expires 2027-01-31 --actor <you>
   ```

   The token (`spat_p_…`) is printed once.

   An admin can do the same over the admin REST API:
   `POST /api/v1/tokens` with `{"name":"deploy-bot","scope":"admin","expires_at":"2027-01-31T00:00:00Z"}`
   returns the token once, recorded as created by the caller
   (see [the API reference](/reference/api/#admin-rest-api-apiv1)).

4. **Review and revoke** tokens: `status-admin token list` (add `--all` for revoked and
   expired ones), then `status-admin token revoke <ident>`. Over the API:
   `GET /api/v1/tokens` (`?all=true` for revoked ones) and `DELETE /api/v1/tokens/<ident>`.

## Check that it worked

- A granted admin reaches the admin UI after signing in; others get 403.
- `status-admin token list` shows each token's scope, page, expiry and state
  (`active`, `expired` or `revoked`).
- A revoked token gets `401` on its next request.

## What to do next

- [Post incidents from an agent](/using/post-incidents-from-an-agent/).
- [OIDC sign-in](/integrations/oidc-sign-in/) for how admin sign-in is configured.
