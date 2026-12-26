---
title: Monitoring
description: "Health endpoints, logs, database monitoring and what normal looks like."
sidebar:
  order: 4
---

## Health endpoints

| Endpoint | Where | Normal | Meaning |
|---|---|---|---|
| `GET /healthz` | web, port 8080 | `200 ok` | The process is up (liveness) |
| `GET /readyz` | web, port 8080 | `200 ready` | The database answered within 2 s and has every migration this image ships; else `503 not ready` or `503 schema behind` |
| `GET /healthz/auth` | web | `200` JSON | Sign-in and session counters, with the running revision |
| `GET /healthz`, `/readyz` | service, `127.0.0.1:8082` inside the pod | `200 ok` | Database reachable and not draining; `/readyz` also needs every migration this image ships; else `503` |
| Image `HEALTHCHECK` | both | exit 0 | `node --experimental-strip-types service/src/healthcheck.ts` tries web, then service |

The product's own best signal is the page's **freshness**: `GET /api/nextao/v1/incidents?limit=1`
(with a reader token) returns `freshness.state`, and the public page shows "data current
through". `stale` means checks stopped arriving.

## Metrics and dashboards

The application exposes no metrics endpoint. The database cluster has CloudNativePG's
PodMonitor. No dashboards or alert rules for this product are defined in this repository;
which exist in the cluster's monitoring stack is not recorded here.

## Logs

Plain-text lines on stdout and stderr. What normal looks like:

| Process | Normal lines | Lines that need a look |
|---|---|---|
| web | `status-page HTTP listening on 0.0.0.0:8080` | `PostgreSQL idle connection closed…` repeating |
| service | JSON lines (`level`, `time`, `msg`, `service`), for example `msg` `status-page service: starting scheduler, probes and notifications` | `level` `error` with `msg` `background_pass_failed`, `probe_reconcile_failed`, `outbox_pass_failed` or `jobs_error` |

Probe results are not logged; they are rows in `component_checks_history`.

Service error lines never contain an error's own text, which can hold addresses or tokens. Instead,
`err.message` names the failed step and the reason as `<step>_<reason>`, and `err.cause` keeps the
underlying error's category and code. `probe_reconcile_failed` also carries `checkId`, `componentId` and `kind`.

| Reason | Meaning |
|---|---|
| `db_connection_lost` | The database connection dropped (Postgres restarted, was killed for memory, or the network broke). |
| `db_connect_timeout`, `db_pool_timeout` | No database connection could be opened or taken from the pool in time. |
| `db_query_timeout` | A query passed its read deadline. |
| `db_pool_ended` | The pool was already closed, normally only during shutdown. |
| `failed` | Anything else. Read `err.cause` for the category and code (a Postgres SQLSTATE such as `57014`). |

## Alerts

None are defined in this repository. A useful external check is the public page itself
from outside the cluster: `GET https://status.example.org/readyz` and the freshness above.
