---
title: NextAO incident API
description: "The page-scoped API agents use to read incidents with freshness and to open, update and withdraw them."
sidebar:
  order: 1
---

## What it does

`/api/nextao/v1` lets NextAO and other agents read a page's incidents and maintenance, with
the page's freshness and per-component observation times, and write incidents on that page.
NextAO consumes this service as its incident store; it keeps no second incident database.
The contract is specified in `docs/incident-api-v1.md` in the repository; the endpoints
are listed in the [API reference](/reference/api/#incident-api-for-agents-v1).

## Set it up

1. Mint one token per agent and page with `status-admin token create --scope incident:write
   --page <page>` (or `--scope read --page <page>` for a reader), optionally bound to a
   reporter. See [Post incidents from an agent](/using/post-incidents-from-an-agent/).
2. Give the agent the base URL `https://status.undefined83.org`, the token and the page's
   UUID.
3. The agent sends `Authorization: Bearer <token>` and `X-Status-Page-Id: <page-uuid>` on
   every request, and `Idempotency-Key` on every POST.

## What it needs

| Need | Detail |
|---|---|
| Permissions | A page-bound `read` or `incident:write` token. The header never grants access; it must match the token's page |
| Secrets | The token, held in the agent's own secret store; the status page keeps only its hash |
| Network access | HTTPS to `status.undefined83.org` (plain HTTP is accepted only on loopback). Tokens in the URL (`?token=`, `?access_token=`) are rejected |
| Server settings | `STATUS_PAGE_PUBLIC_URL` (for `canonical_url`s), and `STATUS_PAGE_CURSOR_KEY` or `STATUS_PAGE_SESSION_KEY` for list pagination |

Behaviour that matters to clients:

- Responses carry `version: 1`, `freshness` (`state`, `data_current_through`, `incomplete`,
  `unobserved`, `active`) and `observations`. An empty incident list is not proof of health;
  check `freshness`.
- Lists are newest first, `limit` 1–100 (default 100), with an opaque `nextCursor` that
  expires after 15 minutes.
- Writes are idempotent per token, page and key: a replay returns the stored response with
  `idempotency-replayed: true`; the same key with another body is `422 idempotency_conflict`.
- Agent writes send no subscriber mail unless `deliver_notifications` is `true`.
- Errors are `{"error":{"code","message","request_id","retryable"}}` with codes
  `invalid_request`, `idempotency_key_required`, `invalid_cursor`, `unauthorized`,
  `insufficient_scope`, `actor_mismatch`, `not_found`, `incident_withdrawn`,
  `idempotency_conflict`, `rate_limited` and `source_unavailable`.

## How to tell it's working

- `GET /api/nextao/v1/incidents?limit=1` with the agent's token returns 200 and
  `freshness.state: "current"`.
- An agent-written incident shows its `reporter` in the response and on the audit log as
  `token:<ident>`.
- `401` means the token is wrong, revoked, expired or not page-bound; `404` on every call
  means `X-Status-Page-Id` is not the token's page.
