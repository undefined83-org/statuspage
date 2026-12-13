# Migration recovery contract

> Historical: this describes the retired Rust migration runner, whose code is now only
> on the `main` branch. For the current runner see the docs site,
> Operations → Database migrations.

Migrations 0001–0005 are forward-only. From 0006 (status-page#20) every
migration ships a `.down.sql` and can be rolled back in place (0008 is
status-page#19, 0009 status-page#25) — see
[Reversible migrations (0006+)](#reversible-migrations-0006) below. The API and
prober (and, from 0008, the worker) apply all embedded pending migrations at
startup under SQLx's migration lock.

## Supported recovery

If a release fails after its migrations have been applied, **roll forward** to
the same immutable release image (or a newer compatible image). Re-running the
current migrator is idempotent and preserves the upgraded database:

1. Keep PostgreSQL running and do not edit `_sqlx_migrations`.
2. Stop the incompatible older application image if one was attempted.
3. Start the immutable image that owns the highest applied migration.
4. Wait for migration startup to complete.
5. Verify a DB-backed service request (use `/readyz` once the readiness blocker
   is merged), then restore traffic.

The automated evidence is:

```bash
DATABASE_URL=postgres://... \
  cargo test -p status-page-db \
  tests::roll_forward_recovers_after_pre_0005_rejection \
  -- --ignored --exact
```

The test applies and reapplies the current migrations, proves that a pre-0005
migrator fails with `VersionMissing(5)`, then proves the current migrator and
database queries recover on the same upgraded database.

## Unsupported recovery

Starting an unmodified pre-0005 image against a database where migration 0005
is recorded is **not supported**. SQLx correctly refuses startup because that
image does not contain the applied migration. Do not describe an old-image swap
as rollback and do not delete migration records to force it.

If an operator must run a pre-0005 image, the only supported path is a full
restore of a verified database backup captured before migration 0005, followed
by validation of that restored database before traffic is enabled. This is a
data restore, not an in-place application rollback.

## Deployment precondition

Before applying a new migration, record the immutable image SHA and take a
restorable PostgreSQL backup. Keep the current image available until the new
release has passed DB-backed readiness and functional checks. This project does
not deploy or change production routing; the deployment system must implement
those steps.

## Reversible migrations (0006+)

| Migration | Up | Down |
|---|---|---|
| `0006_component_links` | `incident_components` and `maintenance_components` link tables (page-scoped composite FKs); existing `incidents.component_id` links copied in, then the column dropped; maintenance status gains `verifying` | recreates `incidents.component_id` (same FK and index names) from each incident's EARLIEST link; drops both link tables; `verifying` → `in_progress` |
| `0007_observation_days` | `component_observation_days` rollup, its rebuild function and the statement-level triggers on `component_checks_history`; backfilled from existing history | drops the triggers, functions and table (derived data only — lossless) |
| `0008_email_subscriptions` | `subscribers` gains `confirm_issued_at` / `verified_at` / `unsubscribed_at`, the `unsubscribed` state, a `confirmed ⇒ verified_at` check, token-hash indexes and an `(id, page_id)` key; `subscriptions` gains page-scoped composite FKs and one-row-per-preference uniqueness (a pre-existing cross-page row is written to `audit_log` and removed, duplicates collapse); new `notification_outbox` | drops the outbox (per-page counts by state written to `audit_log` first), the new constraints, indexes and columns; `unsubscribed` subscribers are deleted (their opt-out is honoured, and recorded in `audit_log` without the address); pending and confirmed subscribers and their preferences are kept as they are |
| `0009_recurring_maintenance` | `maintenances` gains `rrule` (NULL = one-off; a coarse shape CHECK, full grammar in Rust), `import_source` / `import_id` (unique per page), a series-status check (`scheduled`/`completed`); new `maintenance_occurrences` (recorded history, page-scoped composite FK, unique per series × start and per page × import id) | per series, the recorded occurrences (count, first start, last end, import ids) and then the series itself (title, body, rule, window, status, components, import ids) are written to `audit_log` and deleted; one-off maintenances and their links are kept exactly; the new columns and constraints go |

The 0006 down cannot keep what the 0005 schema has no column for: a second or
later incident link, any maintenance link, and the `verifying` state. Each of
those is written to `audit_log` on its own page before it is dropped (actor
`migration:0006-down`, actions `narrow_components` / `narrow_status`, with
`before` and `after`). No existing audit row is touched.

To roll a database back to the pre-#20 schema, with the api, prober and worker
stopped:

```bash
docker exec <container> status-admin migrate revert --to 5
docker exec <container> status-admin migrate status   # expect 1..5
```

then start the pre-#20 image. `status-admin migrate revert` refuses any target
below 5, because SQLx's `undo` silently skips migrations without a down file
and would otherwise report success on a half-reverted database.

The automated evidence (a populated 0005 database is upgraded, used, rolled
back, compared catalog-for-catalog with the original 0005 schema, accepted by
the 0005 migrator, and upgraded again) runs in a scratch database of its own:

```bash
DATABASE_URL=postgres://... \
  cargo test -p status-page-db \
  tests::migrations_0006_0007_upgrade_and_roll_back_on_a_populated_database \
  -- --ignored --exact
```

To roll back only #19 (keep #20), stop the api, prober and worker, then:

```bash
docker exec <container> status-admin migrate revert --to 7
```

and start the pre-#19 image. Its evidence is the same shape — a populated 0007
database with subscribers in both 0007 states, a cross-page and a duplicate
preference, is upgraded, given an outbox in every state and an `unsubscribed`
subscriber, rolled back (schema identical to 0007, kept rows identical, every
narrowing in `audit_log` with no address), accepted by the 0007 migrator, and
upgraded again:

```bash
DATABASE_URL=postgres://... \
  cargo test -p status-page-db \
  tests::migration_0008_upgrades_and_rolls_back_on_a_populated_database \
  -- --ignored --exact
```

To roll back only #25 (keep #19 and #20), stop the api, prober and worker, then:

```bash
docker exec <container> status-admin migrate revert --to 8
```

and start the pre-#25 image. 0008 has no way to express "every night", so a
series cannot be narrowed into something the old image would show honestly —
keeping it as a one-off of its first window would invent a maintenance nobody
scheduled. Series and their recorded occurrences are therefore recorded in
`audit_log` (actor `migration:0009-down`, actions `drop_recurring` /
`drop_occurrences`) and removed. Imported Kener history comes back by upgrading
again and re-running `status-admin import-kener-maintenance` with the same
export ([KENER-MAINTENANCE-IMPORT.md](KENER-MAINTENANCE-IMPORT.md)); a series
created through the admin API is recreated from its audit row. The evidence — a
populated 0008 database with one-offs in every state, upgraded, given a
hand-made series with history and the importer's series and history, rolled
back (schema identical to 0008, every one-off and link intact, every removal in
`audit_log` on its own page), accepted by the 0008 migrator, upgraded again and
re-imported:

```bash
DATABASE_URL=postgres://... \
  cargo test -p status-page-db \
  tests::migration_0009_upgrades_and_rolls_back_on_a_populated_database \
  -- --ignored --exact
```

To roll back only #38 (today's coverage), stop the web and service processes,
then:

```bash
status-admin migrate revert --to 17
```

and start the pre-#38 image. Lossless: 0018 only adds the read-only function
`status_page_day_observed_seconds`, which nothing stores, and its down drops it.
The pre-#38 image then reads today's coverage as before, including vouched time
still ahead of now. Evidence: `core/test/today_observed.integration.test.ts`.

To roll back only the stored tail for today's coverage (0019, status-page#40),
stop the web and service processes, then:

```bash
status-admin migrate revert --to 18
```

and start the image before it, which reads the stored rollup alone. Lossless:
0019 only adds `component_observation_days.vouched_until`, derived from
`component_checks_history`; its down restores the 0016 rollup wrapper verbatim
and drops the column and `status_page_day_vouched_until`. Evidence: the 0019
down and up test in `core/test/today_observed.integration.test.ts` (up again
rebuilds only today's rows and leaves older rows NULL).

To roll back only source-driven rollup rebuilds (0020, status-page#41), stop the
web and service processes, then:

```bash
status-admin migrate revert --to 19
```

and start the image before it. Lossless: 0020 adds the triggers
`status_sources_max_interval`, `status_sources_delete_history` and
`status_sources_cadence_sync`, their functions, and the column
`status_sources.max_interval_seconds`, which only records how far a delete must
reach; the down drops them all. Without them, deleting a source again
leaves later days counting its carried coverage, and a cadence edit again waits
for the next check to reach today's row. Evidence:
`core/test/source_rollup_sync.integration.test.ts`.

## Subscribers and the outbox in a backup and a restore (0008+)

`subscribers` holds email addresses, so **every database backup from 0008 on
contains personal data** and must be stored and expired accordingly. Nothing
else does: the outbox, `audit_log` and every error carry subscriber ids, never
an address, and tokens are stored only as SHA-256 hashes.

The signing key for confirm and unsubscribe links
(`STATUS_PAGE_SUBSCRIBER_TOKEN_KEY_FILE`/`_ENV`) is NOT in the database. Keep it
in the secret store with its own backup. Unsubscribe tokens are derived from it,
so a restore with the same key keeps every unsubscribe link already mailed
working; a new key invalidates them (the next mail carries a working link).

What a restore from a snapshot taken at time T means:

1. **The outbox is replayed from T.** Rows that were `pending` or `sending` at T
   become due again, including mail that was in fact sent after T and mail about
   events that are long over. Before starting the worker, look, then cancel what
   should not go out:

   ```sql
   SELECT state, kind, count(*), min(created_at) FROM notification_outbox
   WHERE state IN ('pending', 'sending') GROUP BY 1, 2;

   UPDATE notification_outbox
   SET state = 'cancelled', cancelled_at = now(), cancelled_by = 'restore',
       locked_until = NULL, updated_at = now()
   WHERE state IN ('pending', 'sending');
   ```

   `sent` and `failed` rows are history; leave them.
2. **Unsubscribes after T are lost**, and those people would be mailed again.
   Each unsubscribe is an `audit_log` row (`action = 'unsubscribe'`,
   `entity_type = 'subscriber'`, `entity_id` = the subscriber). If the failed
   database is still readable, collect those ids for `created_at > T` and
   re-apply them BEFORE starting the worker:

   ```sql
   UPDATE subscribers SET state = 'unsubscribed', unsubscribed_at = now(),
          confirm_token_hash = NULL
   WHERE id = ANY($1);   -- ids from the old database's audit_log
   UPDATE notification_outbox SET state = 'cancelled', cancelled_at = now(),
          cancelled_by = 'unsubscribe', updated_at = now()
   WHERE subscriber_id = ANY($1) AND state IN ('pending', 'failed');
   ```

   If it is not readable, the gap cannot be reconstructed from this database;
   point-in-time recovery (WAL archiving) is the only way to make it small.
3. **Subscriptions and confirmations after T are lost.** A confirm link mailed
   after T no longer matches any row and answers "link not valid"; that person
   subscribes again. No mail goes to an address that never confirmed.

Start the worker only after steps 1 and 2. The api can serve before then: it
only enqueues.
