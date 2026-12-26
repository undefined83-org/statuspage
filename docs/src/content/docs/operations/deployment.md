---
title: Deployment
description: "Where the status page runs, what it depends on, and how it is deployed from scratch."
sidebar:
  order: 1
---

Deployment manifests live outside this application repository (for example in a
Kubernetes GitOps repository or Compose stack). This repository's CI builds and
tests the image only; nothing here deploys directly.

## Where it runs

| Environment | URL | Namespace | Manifests |
|---|---|---|---|
| Production | `https://status.example.org` | `status-page` | Your deployment manifests (`web`, `service`, `postgres`, backups, routes) |

| Workload | Kind | Containers | Notes |
|---|---|---|---|
| `status-page-web` | Deployment, 1 replica, Service port 8080 | init `migrate`, then `web` | Liveness `/healthz`, readiness `/readyz` |
| `status-page-service` | Deployment, 1 replica | init `migrate`, then `service` | Health on loopback port 8082 only, probed with commands inside the container |
| PostgreSQL | CloudNativePG cluster, two instances | — | Application credentials come from the CNPG-generated Secret's `uri` key as `DATABASE_URL` |

All four containers run the **same image digest**. The image is distroless Node 22 on
Debian 13, user 1000, with `tini` as init; there is no shell, npm or apt in it.

## What it depends on

- **PostgreSQL 16** (CloudNativePG) with a database the application role owns.
- **Secrets** in the namespace: the session key and OIDC client settings for web, the
  subscriber token key file for service, and registry pull credentials. Values live in the
  cluster's Secrets, never in Git.
- **DNS and TLS** for `status.example.org`, routed through the cluster gateway to the
  `status-page-web` Service.
- **Outbound network** from service to every monitored target and to the mail relay.
- **Termination grace of at least 45 s**: service drains for up to 35 s and the in-image
  supervisor kills its child after 40 s.

## Deploy from scratch

1. Create the namespace and a CloudNativePG cluster with an application database; wait for
   the cluster to be ready.
2. Create the runtime Secrets (session key, OIDC client, subscriber token key) and set the
   web and service environment as on [Configuration](/operations/configuration/).
3. Apply the `status-page-web` and `status-page-service` Deployments pinned to one image
   digest, each with a `migrate` init container (`args: [migrate]`) on the same digest.
4. Route `status.example.org` to the web Service.
5. Create the page and grant the first admin from a pod:
   `status-admin import-monitors … --page-slug <slug> --page-name Example` (or create the
   page through `POST /api/v1/pages`), then `status-admin admin grant <subject>`.
6. Set `STATUS_PAGE_ROOT_SLUG` to that page's slug so it is served at `/`, and roll web.
7. Check: `GET https://status.example.org/readyz` returns `ready`, the page renders at
   `/`, and `GET /api/v2/status.json` shows the page name `Example`.

See [Import from Kener](/using/import-from-kener/) when migrating an existing Kener instance.

## Idle connections

The web server keeps idle HTTP connections open for 120 s (`server.keepAliveTimeout` in `web/src/node-server.ts`). Keep the reverse proxy’s upstream idle timeout below 120 seconds to avoid reusing closed sockets. The adapter’s `KEEP_ALIVE_TIMEOUT` variable has no effect here.
