---
title: Contributing
description: "Branches, merge requests, tests to run, and how to update these docs."
sidebar:
  order: 3
---

## Branches and merge requests

Base your branch on `main` and target `main` for changes to the standalone project.

- Migrations: add the next number with both `.up.sql` and `.down.sql`, and say in the merge
  request what the down path keeps or refuses. Never edit a released migration file.

## Tests to run

| Change in | Run |
|---|---|
| `core/` | `npm run check -w core`, `npm test -w core` (Postgres) |
| `service/` | `npm run check -w service`, `npm test -w service` (Postgres, openssl) |
| `web/`, `admin/` | `npm run check -w web`, `npm run check -w admin`, `npm test -w web`, the browser suites |
| `db/migrations/` | All of the above; core's migration tests (`core/test/migrate.test.ts`, `migration_recovery.integration.test.ts`) exercise the up and down paths |
| `docs/` | `cd docs && npm ci && npm run build` |
| An admin API route, its body or its answer | `npm run openapi -w web`, then commit `openapi.json` |

CI runs the same jobs: `core`, `service`, `web-api`, `api-contract`, `build:image`, `trivy:*`, `public:browser`, `docs` and secret detection.

## The admin API contract

The admin API (`/api/v1`) is described once, in `web/src/lib/contract/`:

- `schemas.ts` holds a zod schema for each request body and response. It imports only zod,
  so the server, the admin app and the tests all use it.
- `operations.ts` lists every operation with its method, path, success status, query
  parameters and schemas, and the media type where it is not JSON (the subscriber CSV export
  and import).

Every admin operation and the public `POST /api/v1/subscribe` have schemas; a `DELETE`
answering 204 has no body to describe. The subscribe confirm, unsubscribe and manage links
answer HTML pages for people and are not part of the contract.

The older routes check request bodies with these schemas. The newer ones (metrics,
templates, corrections, visibility, webhook, CSV) check their own bodies and answer 400 with
a message, and the schema gives the wire type. The admin app takes its types from them
and checks every answer with them, so a renamed field fails with a clear error instead of
showing `undefined`. In the tests:

- Every successful answer in the integration suite must match its operation's status, media
  type and schema, and the body the server accepted must match the request schema. A schema
  stricter than its route fails here.
- The admin browser mocks refuse any body the server would refuse.

`openapi.json` at the repository root is generated from the contract: run
`npm run openapi -w web` and commit it, and never edit it by hand. The `api-contract` CI job
fails when `openapi.json` is out of date. On a merge request it also runs `oasdiff breaking`
against the target branch. Removing a route or a field, narrowing a type, or making an input
required fails the job. Add a new field or route instead, and remove the old one in a later
merge request.

When the job reports a change that breaks no client, for example a body the route always
required but `openapi.json` did not yet describe, add the exact line to
`openapi-breaking-ignore.txt` with the reason, and remove it once the target branch has the
change.

## Updating these docs

Docs change in the same merge request as the behaviour they describe. A merge request that
adds a component, endpoint, setting or failure mode updates the Overview, the Reference and
Troubleshooting as needed. Run `npm ci` in `docs/`, then run `CI_PAGES_URL=https://docs.example.org npm run build` to validate internal links.
