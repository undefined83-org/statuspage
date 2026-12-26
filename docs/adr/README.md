# Architecture Decision Records

ADRs are short, dated, immutable notes capturing decisions that are
expensive to reverse. Add new ones as `NNNN-kebab-title.md`; don't edit
old ones (supersede with a new ADR instead).

Format: context → decision → consequences. Keep them tight (one
screenful where possible).

## Index

- `0001-architecture-and-data-model.md` — opens with STATUS-1.
- `0002-status-reconciliation.md` — reconciliation policy (override → worst-of),
  uptime from synthetic history; ratifies ROADMAP §2 D2 / §6 decision 1.
- `0003-recurring-maintenance.md` — recurring maintenance (DAILY / WEEKLY+BYDAY,
  computed in UTC), recorded occurrence history, the series notification rule;
  amends ADR-001's maintenance model (status-page#25).
