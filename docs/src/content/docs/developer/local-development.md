---
title: Local development
description: "How to run, test and debug the status page on a laptop."
sidebar:
  order: 2
---

Node 22.13 or newer and PostgreSQL 16. The root `package.json` is an npm workspace of `core`,
`service`, `web` and `admin`.

## Run with Docker Compose

Copy `.env.example` to `.env` and set `STATUS_PAGE_ADMIN_TOKEN` and
`LOCAL_SUBSCRIBER_TOKEN_KEY` to separate values generated with `openssl rand -hex 32`.
Run `docker compose up --build` and open `http://localhost:8080/demo`.

Compose starts PostgreSQL, runs migrations and loads the demo seed before starting the
web and background service. The web port is published only on IPv4 loopback. The
background service uses mail test mode with a loopback-only SMTP destination.

## Run from a checkout


```sh
npm ci --ignore-scripts
npm run build --workspace web && npm run build --workspace admin
export PGPASSWORD=status  # read by node-postgres and psql
export DATABASE_URL=postgres://status@127.0.0.1:5432/status
node --experimental-strip-types service/src/entrypoint.ts migrate
psql "$DATABASE_URL" -f db/seed.sql
PORT=8080 STATUS_PAGE_PUBLIC_URL=http://localhost:8080 STATUS_PAGE_ADMIN_TOKEN=local-dev-token \
  ADMIN_DIR=admin/build node --experimental-strip-types service/src/entrypoint.ts web
```

Start the service with the mail test-mode settings from the
[Quickstart](/getting-started/quickstart/#steps). For the web UI with hot reload run
`npm run dev --workspace web` (Vite dev server) against the same database.

CLI from a checkout: `npm run status-admin -w core -- <command>`.

## Test it

The test suites create and drop their own databases, so the role needs `CREATEDB`.

```sh
export PGPASSWORD=status
npm run check --workspace core && npm run check --workspace service
TEST_DATABASE_URL=postgres://status@127.0.0.1:5432/postgres npm test --workspace core
TEST_DATABASE_URL=postgres://status@127.0.0.1:5432/postgres npm test --workspace service
npm run check --workspace web && npm run check --workspace admin
STATUS_PAGE_TEST_DATABASE_URL=postgres://status@127.0.0.1:5432/status_web_test \
  npm test --workspace web
```

The service suite needs `openssl` (TLS tests make a self-signed certificate) and runs an
in-process SMTP sink. The browser suites need Playwright 1.61.1 (`npm run test:browser
--workspace admin`, `web/scripts/public-browser.mjs`); CI runs them in the matching
Playwright image. The whole released image is exercised by `scripts/ci-acceptance.sh`
(Docker required).

GitLab CI runs the core and service suites against disposable PostgreSQL 16,
checks the web server and builds the standalone container. Secret detection
and Trivy scan the source. Renovate proposes dependency updates against main.
 `quality` fails when a count in
`quality-baseline.json` rises: the counts include `schema_in_app_code`, so schema changes
belong in a numbered file in `db/migrations/`, never in application code. When a count
falls, lower it in the same merge request. `migrations:lint` runs Squawk on every
migration the merge request adds or changes and fails on a statement that would lock a
live table. A statement that is safe for a reason Squawk cannot see gets
`-- squawk-ignore <rule> -- <reason>` on the line above.

## Debug it

- **Why is this component that status?** Read its latest results in
  `component_checks_history` (`detail` names the probe outcome).
- **Run one probe by hand:**

  ```sh
  node --experimental-strip-types -e '
    const { run } = await import("./service/src/probe/index.ts");
    console.log(await run("http", { url: "https://example.com" }, 5000, 0));'
  ```

- **Live events:** `curl -N http://localhost:8080/sse/page/demo` prints frames as statuses
  change.
- The service logs only failures; probe results are in the database.

## Public source

Download [Statuspage on GitHub](https://github.com/undefined83-org/statuspage).
Use Node 22.13 or later for the bundled authentication SDK. Its source, tests
and build instructions are in `vendor/auth`. The application installs the compiled
package from `web/vendor`. No private package registry is required.
