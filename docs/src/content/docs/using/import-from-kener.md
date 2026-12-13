---
title: Import from Kener
description: "Load Kener monitors, maintenance and check history into a page."
sidebar:
  order: 7
---

## What you'll achieve

A page whose components, sources, maintenance and 90-day history come from a Kener export,
without hand-entry. Production's page was imported this way at cutover; the importers stay
for re-imports and new pages.

## What you need first

- `status-admin` with database access ([CLI](/reference/cli/)).
- The exports: the normalized monitor inventory (format in `docs/kener-inventory/` of the
  repository), a Kener maintenance export (JSON), and a check-history export (NDJSON or CSV).
- The target page's slug.

## Steps

1. **Import monitors.** Each monitor becomes a component (its Kener category becomes a group)
   with one source. Re-running updates the same components, matched by Kener tag. Always
   pass the page explicitly.

   ```sh
   status-admin import-monitors docs/kener-inventory/kener_monitors_normalized.json \
     --page-slug <slug> --page-name undefined83
   # imported into page '<slug>' (<page-id>): 24 components created, … flagged for manual eval verification
   ```

   Monitors whose Kener evaluation the probes cannot reproduce get the description
   `import: unsupported eval — verify manually`. Review them before trusting their status.

2. **Dry-run the maintenance import**, then apply it. `--map <tag>=<component>` (or
   `--map-file`) maps Kener monitor tags to components; the dry run fails if a tag is unmapped.

   ```sh
   status-admin import-kener-maintenance --file maintenance.json --page <slug> --dry-run
   status-admin import-kener-maintenance --file maintenance.json --page <slug> --actor <you>
   ```

3. **Import check history** the same way (dry run first). Missing periods stay gaps; nothing
   is invented.

   ```sh
   status-admin import-kener-history --file history.ndjson --page <slug> --dry-run
   status-admin import-kener-history --file history.ndjson --page <slug> --actor <you>
   ```

## Check that it worked

- The page lists the imported components; sources start probing within one interval.
- The 90-day bars show the imported days.
- The importers print a report; the maintenance and history imports are recorded in the
  audit log under the given `--actor`.

## What to do next

- The detailed contracts are in the repository: `docs/KENER-MAINTENANCE-IMPORT.md` and
  `docs/KENER-HISTORY-IMPORT.md`.
