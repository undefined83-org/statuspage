---
title: Database migrations
description: "How the deploy step migrates the schema, how to check it, and how to revert it safely."
sidebar:
  order: 6
---

## How migrations run

SQL files in `db/migrations` are the schema. Only the `migrate` command, the init container
of each Deployment, changes it. `web` and `service` never migrate on start: their readiness
returns `503 schema behind` until the database has every migration their image ships.
`migrate` applies pending `up` migrations under a database advisory lock, in a transaction each, and
records them in `_sqlx_migrations` (the table name and checksums are kept from the retired
Rust migrator, so an existing database is adopted as is). Previously applied files are
checked by SHA-384 checksum before anything new runs. After the SQL files, `migrate` creates or
upgrades the background-job schema `pgboss` and its queues; a queue whose policy changed stops the
step with `jobs_queue_policy_changed`.

| Versions | Reversible | Notes |
|---|---|---|
| 0001–0005 | No | Forward-only; `revert` refuses targets below 5 |
| 0006–0018 | Yes, each has a `.down.sql` | Down migrations keep data they cannot represent in `audit_log`, or refuse |

Two down migrations refuse to run while data depends on them: **0013** while any incident is
withdrawn (they would reappear publicly), and **0017** while incidents with an unknown onset
exist.

Reverting **0031** drops `page_deletions`, the record of who deleted which page; the deleted
pages themselves stay deleted.

## Check the state

```sh
status-admin migrate status
#  …
#  18  today observed seconds
# this binary embeds up to 18; revert floor is 5
```

`migrate status` and `migrate revert` never apply migrations first.

## Revert

:::danger[Stop the writers first]
Scale `status-page-web` and `status-page-service` to zero before reverting; a starting pod
migrates forward again.
:::

1. Take a fresh logical backup and record the current image digest.
2. Stop web and service.
3. From a pod or job running the **current** image (it holds the down files):
   `status-admin migrate revert --to <version>`. You should see `Reverted to migration <version>.`
4. `status-admin migrate status` shows the list ending at `<version>`.
5. Pin the older image and start web and service.

Roll forward instead whenever possible: release a fixed image on the same database. The
full recovery contract, including what each down migration keeps, is in
`docs/MIGRATION-RECOVERY.md` in the repository.

## Backups

The CloudNativePG cluster has a daily scheduled backup, and a daily logical `pg_dump`
CronJob writes to a volume included in the cluster's filesystem backups. Both are defined in
`infra/apps-gitops`, `status-page/`. Restore procedures are owned by `@devops`; this
repository does not document them.

### First-page ownership (0035)

The first-page table records one page per creator separately from current owners.
Reverting drops the table only when it is empty. When a self-service page
exists, revert the application alone and leave the schema in place. Disable
self-service first. Existing pages and owner roles stay available.
