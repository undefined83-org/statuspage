---
title: Post incidents from an agent
description: "Give an agent a page-scoped token and let it read, open, update and withdraw incidents."
sidebar:
  order: 5
---

## What you'll achieve

An agent (NextAO, an SRE bot) that reads incidents with freshness metadata and opens,
updates and withdraws incidents on one page, attributed to itself, without admin access.

## What you need first

- Access to run `status-admin` against the production database (a shell in a status-page
  pod, see [CLI](/reference/cli/)).
- The page id or slug the agent may write to.
- `STATUS_PAGE_PUBLIC_URL` set on web (it is in production), and a cursor key
  (`STATUS_PAGE_CURSOR_KEY` or `STATUS_PAGE_SESSION_KEY`) for list reads.

## Steps

1. **Mint a page-bound token.** `incident:write` requires `--page`; `--reporter-agent-id` and
   `--reporter-name` are optional but must come together. Every write is then attributed to
   that reporter and a request cannot change it.

   ```sh
   status-admin token create --name sre-incidents --scope incident:write \
     --page <page-id-or-slug> --reporter-agent-id <agent-id> --reporter-name SRE \
     --expires 2027-06-30 --actor <your-name>
   ```

   You should see `Created token 'sre-incidents' (ident <ident>)` and the token, printed
   **once**. Store it in the agent's secret store; never in Git or a ticket. For a read-only
   agent use `--scope read --page <page>`.

2. **Call the API** at `https://status.undefined83.org/api/nextao/v1`. Every request sends
   the token and the page's UUID in `X-Status-Page-Id`; every POST also sends an
   `Idempotency-Key` (1–128 characters of `A-Z a-z 0-9 _ -`).

   ```sh
   curl -s -X POST https://status.undefined83.org/api/nextao/v1/incidents \
     -H "authorization: Bearer <token>" -H "x-status-page-id: <page-uuid>" \
     -H "idempotency-key: sre-2026-11-21-001" -H "content-type: application/json" \
     -d '{"title":"Website slow","body":"Investigating elevated latency.",
          "impact":"minor","component_ids":["<component-id>"]}'
   # 201 {"version":1,…,"freshness":{"state":"current",…},"incident":{"id":"<incident-id>",
   #      "status":"investigating","reporter":{"name":"SRE","agentId":"<agent-id>"},…}}
   ```

3. **Post updates and resolve** with `POST /incidents/<incident-id>/updates`
   (`{"status":"resolved","body":"Latency back to normal."}`), or take back a mistaken
   incident with `POST /incidents/<incident-id>/withdraw` (`{"reason":"…"}`).

Agent writes **do not send subscriber mail** unless the body says
`"deliver_notifications": true`.

## Check that it worked

- The incident is on the public page and in `GET /incidents/<incident-id>` (200).
- Repeating a POST with the same key and body returns the original result with header
  `idempotency-replayed: true`; the same key with a different body is
  `422 idempotency_conflict`.
- `GET /incidents` returns `incidents` and `nextCursor`. A `503 source_unavailable` means
  the web process has no cursor key.

## What to do next

- [NextAO incident API](/integrations/nextao-incident-api/) for the full contract, errors and
  freshness rules.
- Revoke a token with `status-admin token revoke <ident>`.
