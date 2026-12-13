# Kener check-history import (status-page#29)

`status-admin import-kener-history` imports retained Kener observations into
`component_checks_history`. Existing statement triggers maintain
`component_observation_days`, which supplies the public 90-day bars. It never
creates observations for missing periods: a day without observations stays a
gap/unknown; sparse UP observations do not imply a healthy whole day.

## Private export contract for devops

Export **NDJSON** (one JSON object per nonblank line) or **UTF-8 CSV with a
header**. Format is detected from content; the file extension does not matter.
A UTF-8 BOM, CRLF and LF are accepted. CSV supports quoted commas, escaped
quotes and quoted multiline fields. NDJSON is recommended for the approximately
3.4M-row retained export covering **2026-07-28 00:00 UTC through
2026-10-26 08:19 UTC**. Export actual observations only. No synthetic UP rows,
error text, credentials, targets or configuration are needed.

| Field | Contract |
|---|---|
| `monitor_tag` (alias `tag`) | Required, nonempty string; exact Kener monitor tag. If both fields exist, `monitor_tag` wins. |
| `timestamp` | Required; integer Unix seconds, integer Unix milliseconds, or RFC3339 with a timezone (`Z` or numeric offset). Numeric strings work in both formats. Absolute numeric values below 100,000,000,000 mean seconds; larger values mean milliseconds. RFC3339 supports up to six fractional digits, preserved as PostgreSQL microseconds. Calendar years 0001–9999 are supported. |
| `status` | Required; case insensitive `UP`, `DOWN`, `DEGRADED`, `MAINTENANCE`, or `NO_DATA`. Outer whitespace is ignored. |
| `latency` | Optional; null/absent in NDJSON or an empty CSV field means unknown. Otherwise finite nonnegative milliseconds, at most 2147483647. Fractional milliseconds are truncated to the integer column, matching the TS prober. |
| `type` | Optional string (e.g. `REALTIME`, `DEFAULT`, `MANUAL`); retained as `detail.kener_type`, including unknown type strings. Null/absent means unknown. |

Extra fields are ignored and are not stored. CSV header names are exact and
must be unique. For least work during export, order by monitor tag and timestamp;
unsorted input is also supported. A single observation is identified by mapped
**source + timestamp**. An existing imported row wins. Otherwise the first row processed wins and
later rows count as duplicates; processing groups tags and UTC days, so it may
reorder the file. Do not export conflicting observations at that same key.

```json
{"monitor_tag":"gitlab","timestamp":1785196800,"status":"UP","latency":42,"type":"REALTIME"}
{"monitor_tag":"registry","timestamp":"2026-07-28T00:00:30Z","status":"DOWN","latency":null,"type":"DEFAULT"}
{"monitor_tag":"gitlab","timestamp":1785196860000,"status":"NO_DATA","latency":null,"type":"REALTIME"}
```

Equivalent CSV:

```csv
monitor_tag,timestamp,status,latency,type
gitlab,1785196800,UP,42,REALTIME
registry,2026-07-28T00:00:30Z,DOWN,,DEFAULT
gitlab,1785196860000,NO_DATA,,REALTIME
```

Status mapping: UP → `operational`, DEGRADED → `degraded`, DOWN →
`major_outage`, MAINTENANCE → `maintenance`. NO_DATA is counted and skipped,
never represented as a healthy observation. Stored detail is limited to
`{"source":"kener-history","kener_type":...,"interval_seconds":...}`.

## Historical cadence and coverage

The importer detects cadence separately for each tag across the **whole file**.
It sorts distinct timestamps chronologically and chooses the most common
positive gap (the mode); ties choose the smaller gap. Duplicate timestamps do
not count. Gaps across UTC midnight count too. NO_DATA timestamps participate in
cadence detection but never become observations. Exact microsecond gaps are
counted before rounding the selected gap to integer seconds; positive subsecond
gaps use 1 second. With fewer than two distinct timestamps, the mapped source's
current interval is used; an unmapped tag with no measurable gap reports null.
Both dry-run and apply report these values in `cadence_seconds`.

Each new imported observation stores its tag's cadence in
`detail.interval_seconds`. Migration **0012** makes the daily rollup use that
row's cadence for its coverage horizon, including the last observation carried
across midnight: `max(3 × interval_seconds, 60)` seconds. The accepted detail
range is integer seconds from 1 through 86400. Malformed or out-of-range detail
falls back to the source interval. Live rows without this field keep their
existing behavior. A complete 5-minute or hourly UP series therefore covers the
whole day even when the live source now probes every minute. A gap longer than
three cadences still leaves time uncovered: no observations are synthesized.

0012 has paired up/down files discovered by the migration loader. Up rebuilds
existing rollups for components with cadence detail; down restores the exact
0007 rollup and synchronization function bodies and rebuilds their coverage.
Neither direction changes history. Existing imported rows without cadence detail
are unchanged by migration or retry (the existing row wins). To repair a prior
import, use an approved backup and explicitly remove only that import's rows,
then reimport the same export; the CLI does not update prior observations.

## Mapping existing sources

The default mapping is the exact existing `status_sources` row on the selected
page with **both** `config._import_tag = 'kener-import'` and
`config._kener_tag = <monitor_tag>`, matching `import-monitors`. Component names
can change without changing this mapping. No component or source is created,
reconfigured, deleted or reassigned by this import.

Overrides use the same syntax and component lookup as maintenance import:

- `--map tag=component` (repeatable);
- `--map-file mapping.txt` (one `tag=component` per line, `#` comments).

A component key is a UUID, an imported Kener tag, or an exact component name,
resolved only on the target page. The matching stable source on that component
is preferred; otherwise it must have exactly one existing source. Ambiguous
components/sources and missing explicit mapping targets are coded errors;
resolve these first. Unused mapping entries have no effect. Tags without any
automatic or explicit mapping are **skipped and listed with counts**, and do not
prevent mapped history from importing. Review that list before applying.

```text
# mapping.txt
# These self-mappings also work on a page populated by import-monitors.
gitlab=gitlab
registry=registry
```

## Dry-run-first procedure

Use the TS CLI with `DATABASE_URL` configured as for the service. The npm form
from the repository is `npm run status-admin --workspace core -- <arguments>`.
The deployed wrapper is `status-admin <arguments>`.

1. Save the private export outside Git and record its SHA-256 in the cutover
   notes. Keep its bytes unchanged between preview and apply.
2. Run the preview:

   ```bash
   status-admin import-kener-history --file kener-history.ndjson --page fleet \
     --map gitlab=gitlab --map registry=registry --dry-run
   ```

   `--map-file mapping.txt` can replace or complement the repeated maps.
   Verify `valid: true`, the tag/source/component `mapping`, unmapped counts,
   per-tag `cadence_seconds`, first/last timestamps, and totals. A dry run with
   invalid input **reports**
   `valid: false`, `invalid`, and up to 20 coded errors with physical starting
   line numbers; it exits successfully to allow inspection. Do not apply until
   `valid` is true. Other failures, such as missing files/pages or ambiguous
   mappings, exit nonzero.
3. Apply the same command without `--dry-run`, optionally adding
   `--actor full-stack:history-import`. Apply validates the **whole file before
   any database mutation**, including automatic migrations. Bad status is a
   `Status at line N` error and apply exits nonzero without writing anything.
   Other malformed rows (timestamps, latency, JSON, CSV, etc.) also fail before
   writes. Normal apply runs outstanding TS migrations after validation.
4. Check the final report and compare with the preview. Re-run with the same
   file: `imported` should be zero, and prior imported rows count as duplicates.
   New live observations can change the skipped counts between runs.

For an additional exclusive upper boundary, use:

```bash
status-admin import-kener-history --file kener-history.csv --page fleet \
  --until 2026-10-26T08:19:00Z --dry-run
```

`--until` requires RFC3339. **Only timestamps strictly before the earlier of
that boundary and the source's earliest existing non-imported observation are
eligible.** Without `--until`, the earliest non-imported observation alone is
the cutover; a source without one has no implicit cutoff. Equal timestamps are
skipped for overlap. The cutoff is read again for each batch. Existing live
observations (including NULL detail), imported observations and current source
configuration are never updated/deleted. Imports do not send notifications or
change a component's current status.

## Scale, resumability and reports

Validation streams the input into a private temporary disk spool, partitioned
by tag and UTC day; its directory is mode 0700 and files mode 0600. This also
freezes the validated data if the original file changes later. Only a bounded
10,000-row batch is held as objects during import. Cadence detection makes a
separate streaming pass over the validated spool, sorting only one tag/day's
timestamps at a time and retaining a gap histogram per tag. It never retains
the full file in memory. Allow temporary disk space approximately
proportional to the normalized export and keep TMPDIR on private local storage.
The spool is removed on normal completion or handled errors; after a forced
process/host termination, remove only that run's `kener-history-*` directory
when it is no longer running.

Import reads those partitions in order, sorts each batch by time, and inserts
up to 10,000 observations in **one INSERT statement per batch**, committing
between batches. The statement-level rollup triggers stay enabled. A private
session advisory lock serializes history imports for the same page while live
probes continue. Dry runs write only a session-local temporary key table to
count duplicates across the file; no history, rollups, audit or migration rows
are written. The temporary table is dropped when finished (or disconnected).

Migration **0011** adds a partial unique index on `(source_id, observed_at)`
where `detail->>'source' = 'kener-history'`. Conflict handling skips existing
keys without changing their values. A second partial index makes cutover
lookups efficient even after millions of imported observations. Both indexes
are reversible; the migration loader discovers the paired up/down files and
`REVERT_FLOOR` remains 5. Reverting to 10 removes only these indexes, preserving
all history and rollups; reapply 0011 before importing again.

Each chunk with new history has an `audit_log` row in the **same transaction**:
`action = 'import_history'`, `entity_type = 'component'`, component id, actor,
source id, count, first/last timestamps, `until`, and observed live cutover.
Default actor: `status-admin:import-kener-history`. A database/runtime error
may leave earlier completed chunks committed and audited. Fix the cause and
rerun the file; duplicates are skipped. No giant transaction is held open.

The final JSON report contains:

- `rows_read`: data records (excluding CSV header and blank lines);
- `imported`: inserted rows, or rows that **would** be inserted in dry-run;
- `duplicates_skipped`: eligible keys already imported or repeated in this file;
- `overlap_skipped`: mapped observations at/after either exclusive cutoff;
- `no_data_skipped`, and `unmapped`: skipped tag → count;
- `invalid`, `valid`, and sampled `validation_errors`;
- `cadence_seconds`: tag → detected integer cadence (source fallback for mapped single-timestamp tags, null for unmapped single-timestamp tags);
- `mapping`, and `components` with first/last **newly imported** timestamps and counts.

Counters are exclusive: NO_DATA first, then unmapped, overlap, duplicate, or
imported (invalid rows are separate). Their sum equals `rows_read`. No-op
components are absent from `components`; mappings still show their destinations.

Verification SQL (no credentials or error text):

```sql
SELECT h.source_id, c.name, count(*), min(h.observed_at), max(h.observed_at)
FROM component_checks_history h JOIN components c ON c.id = h.component_id
WHERE h.page_id = (SELECT id FROM pages WHERE slug = 'fleet')
  AND h.detail->>'source' = 'kener-history'
GROUP BY h.source_id, c.name;

SELECT actor, after FROM audit_log
WHERE action = 'import_history'
  AND page_id = (SELECT id FROM pages WHERE slug = 'fleet')
ORDER BY created_at;
```
