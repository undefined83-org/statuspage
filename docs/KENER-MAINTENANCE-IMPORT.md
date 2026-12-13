# Kener maintenance import — cutover runbook (status-page#25)

Kener's maintenance windows are recurring definitions (an RRULE, a first
window, a duration, the affected monitors) plus one EVENT per occurrence it has
generated. `status-admin import-kener-maintenance` carries both across:

| Kener | here |
|---|---|
| maintenance (`status = ACTIVE`) | a maintenance SERIES: same title, description as body, rule (canonical form), first window = `start_date_time` + `duration_seconds`, status `scheduled` (active) |
| `monitors[].monitor_tag` | `maintenance_components`, through the operator's mapping (below) |
| `monitors[].monitor_impact` | **not modelled** — a maintenance here has no per-component impact. Kept verbatim in the import's `audit_log` row (`after.source`) and printed by the dry run |
| event that has **started** by the import's clock, `COMPLETED` | a recorded occurrence (`maintenance_occurrences`, `source_status = 'COMPLETED'`) |
| event that has started, still `SCHEDULED` | a recorded occurrence with `source_status = 'SCHEDULED'`: the window came and went on an active series and Kener never closed it. It is history, kept distinguishable |
| event that has **not** started (`SCHEDULED`) | not stored — the rule computes it. It must coincide with an occurrence of the rule, or the import refuses (it would be lost) |

Recorded occurrences appear in the public 90-day series as maintenance time on
the affected components' days (`DayView.maintenance_seconds`; the day's status
is not changed by it). Future occurrences appear on the public page from the
rule (the one in progress and the next within 7 days).

Guarantees: one transaction (all or nothing); idempotent on the Kener ids
(`import_source = 'kener'`, `import_id`, unique per page) — a second run with
the same export changes nothing, a run with a later export records only the
events that have started since; nobody is emailed (these are not new events);
every created series and every batch of recorded occurrences is in `audit_log`
(actor `status-admin:import-kener-maintenance`, or `--actor`).

Refused (non-zero exit, nothing written): an export `schema_version` other than
1; a definition that is not `ACTIVE`, has an empty title, a non-positive
duration, or a rule outside `FREQ=DAILY` / `FREQ=WEEKLY;BYDAY=…` (+ `INTERVAL`)
— the error carries the rule's code, e.g. `rrule_unsupported_freq`; an event of
an unknown maintenance, ending before it starts, `COMPLETED` in the future, with
any status other than `COMPLETED`/`SCHEDULED`, a duplicate, or a future event
that is not on its rule; an unknown page; a mapping key that matches no (or
more than one) component on the target page; and, in apply mode, any unmapped
monitor tag.

## The mapping

Every monitor tag used by a definition must be mapped: `--map tag=key`
(repeatable) and/or `--map-file F` (one `tag=key` per line, `#` comments). A key
resolves on the target page only, in this order:

1. a component id (uuid);
2. the Kener tag the monitor importer stored on a component's source
   (`status_sources.config._kener_tag`) — on a page populated by
   `import-monitors`, `gitlab=gitlab` works;
3. an exact component name.

Anything ambiguous is an error; use the id.

## Cutover order

Stop nothing — the import only adds rows. Run inside the api container
(`docker exec <container> status-admin …`) with `DATABASE_URL` set as for the
api.

1. **Export** Kener's maintenances and events (read-only; the devops export,
   `schema_version: 1`). Record its SHA-256 next to the cutover notes. Do not
   commit it: it is operational data.
2. **Dry run** — prints exactly what apply would create and skip, with counts;
   writes nothing; exits non-zero if apply would refuse:

   ```bash
   status-admin import-kener-maintenance --file kener-maint-export.json --page <slug> \
     --map gitlab=gitlab --map registry=registry --dry-run
   ```

   Check, before going on: `unmapped monitor tags: none`; the `components:` line
   of each series names the components you expect; `events N = record + exist
   + future` adds up to the export's event count (every event is accounted for).
3. **Apply** — the same command without `--dry-run`. Its report must match the
   dry run's totals (the apply refuses and rolls back if what it wrote differs
   from what it planned).
4. **Verify counts** against the report:

   ```sql
   SELECT import_id, rrule, status FROM maintenances
   WHERE page_id = (SELECT id FROM pages WHERE slug = '<slug>') AND import_source = 'kener';
   -- one row per Kener maintenance

   SELECT source_status, count(*) FROM maintenance_occurrences
   WHERE page_id = (SELECT id FROM pages WHERE slug = '<slug>') AND import_source = 'kener'
   GROUP BY 1;
   -- COMPLETED + SCHEDULED = "history record" (+ "exist" on a re-run)

   SELECT action, count(*) FROM audit_log
   WHERE actor = 'status-admin:import-kener-maintenance' GROUP BY 1;
   -- import = series created; import_occurrences = series with new history
   ```

   and re-run the apply: the report must say `series create 0` and
   `history record 0`.
5. If Kener keeps running until the DNS switch, repeat 1–4 with a fresh export
   right before it: only the events that started in between are added.

`--as-of <rfc3339>` (dry run only) classifies events against another instant —
for rehearsing a cutover at a known time. Apply always uses the current time:
recording a window that has not happened as history is refused by construction.

## Rolling back

`status-admin migrate revert --to 8` removes recurring maintenance altogether
(0009 down, see [MIGRATION-RECOVERY.md](MIGRATION-RECOVERY.md)): each series and
each set of recorded occurrences is written to `audit_log` first. After
upgrading again, re-running the import restores the series and the history from
the same export.

## Against the 2026-10-01 export

`kener-maint-export.json` (SHA-256
`fc3d26357819c1244d38bd9b205b8b914598ebfff8357efe73f8e08f490c7774`, Kener
4.0.23, observed 2026-10-01T17:07Z): 3 definitions (`FREQ=DAILY` ×2,
`FREQ=WEEKLY;BYDAY=SU`), 353 events. Dry run at 2026-10-01T17:26Z with
`gitlab` and `registry` mapped: series create 3; history record 338 (COMPLETED
336, SCHEDULED never closed 2 — both on 2026-05-08); future 15 (all on their
rules); `353 = 338 + 0 + 15`. The weekly registry cleanup's Kener impact is
`DEGRADED`; here it is a maintenance on the registry component like the others.
