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
| service | `status-page service: starting scheduler, probes and notifications` | `background pass failed; retrying next tick`, `failed to record/reconcile probe result`, `outbox pass failed`, `idle database connection failed; reconnecting` |

Probe results are not logged; they are rows in `component_checks_history`.

## Alerts

None are defined in this repository. A useful external check is the public page itself
from outside the cluster: `GET https://status.undefined83.org/readyz` and the freshness above.
