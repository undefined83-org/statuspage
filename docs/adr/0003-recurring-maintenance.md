# ADR-0003 — Recurring maintenance

- **Status:** accepted (status-page#25, 2026-10-01)
- **Amends:** ADR-001 Decision 4 (`maintenances`) and its open question 2
  (who drives maintenance state transitions).

## Context

Kener runs three recurring maintenances (two nightly, one weekly) with ~5 months
of generated events. ADR-001 modelled a maintenance as one window the operator
moves through scheduled → in_progress → completed. Cutting over without
recurrence would either drop the schedules or turn them into hundreds of
hand-made windows, and dropping the history would leave the 90-day series
silent about months of planned maintenance.

## Decision

1. **A maintenance may carry a recurrence rule** (`maintenances.rrule`, 0009).
   NULL = the one-off window of ADR-001. With a rule, the row is a SERIES and
   `scheduled_start..scheduled_end` is its FIRST window.
2. **Exactly two rule shapes**, validated strictly with stable error codes:
   `FREQ=DAILY` and `FREQ=WEEKLY;BYDAY=<MO..SU subset>`, each with optional
   `INTERVAL=1..99`. The first window must be on the rule and shorter than the
   gap between two occurrences. Everything else (MONTHLY, COUNT, UNTIL, BYHOUR,
   lowercase, `RRULE:` prefix) is refused.
3. **Occurrences are computed, in UTC, never materialised.** A daily series has
   no end; a table of its future would be unbounded. UTC has no DST.
4. **A series is clock-driven.** Its states are `scheduled` (active) and
   `completed` (ended); an occurrence is `in_progress` while the clock is inside
   it. This answers ADR-001 open question 2 for series only: the rule is the
   operator's statement and the clock applies it. One-offs keep the operator's
   status, unchanged.
5. **Public page:** per active series, the occurrence in progress and the next
   one starting within 7 days (`UPCOMING_HORIZON`) — at most two entries. A
   per-instance maintenance clock pushes the SSE frame when an occurrence starts
   or ends, since no write announces it.
6. **History is recorded, never inferred.** `maintenance_occurrences` holds
   windows known to have happened (today: the Kener import). Past occurrences of
   a series nobody recorded do not appear after the fact. The 90-day series
   carries maintenance time per day (`maintenance_seconds`) from one-off windows
   that started, recorded occurrences and the occurrence in progress — one rule
   for both shapes. The day's STATUS is untouched (#20: maintenance says nothing
   about whether the service worked); maintenance changes no component status,
   no rollup row and no freshness input.
7. **Notifications:** a series mails when announced, when its schedule changes
   while active, when re-activated, and when it ends — never per occurrence.
   Imports mail nobody. PATCH locks the maintenance row before reading the state
   used for its notification decision, and holds the lock through commit. DELETE
   takes the same lock before touching links or the outbox. The joined page is
   read without a row lock.

   A series end reuses its latest announcement's event key from
   `notification_events`. The initial announcement uses the bare maintenance ID;
   schedule changes and reactivations use `<id>@<microseconds>`. Order those
   announcements by their numeric key suffix, since the ledger's `created_at`
   uses transaction-start time and can precede an earlier lock holder's timestamp.
   A legacy or imported series with no announcement falls back to the bare ID.
   This gives each activation its own completion while retries stay quiet,
   including on pages with no subscribers. No data migration is needed.
8. **Deleting a series with recorded history is refused** (409); ending it
   keeps the history.

## Consequences

- One-off behaviour, payloads and mail are unchanged; the contract gains
  `MaintenanceView.key` / `.recurrence` and `DayView.maintenance_seconds`.
- Kener's per-monitor `monitor_impact` has no home here (maintenance has no
  per-component impact); it is preserved in the import's audit row only.
- Occurrences of a natively created series are not recorded as they pass, so
  they do not appear in the 90-day series afterwards. Recording them (a job, or
  on end) is a possible follow-up.
- 0009 is reversible; its down removes series and recorded history (audited),
  and the importer restores them after re-upgrading.
