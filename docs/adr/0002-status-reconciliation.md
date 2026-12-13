# ADR-0002 — Status reconciliation and the source-agnostic pipeline

**Status**: accepted.
**Date**: 2026-06-10.
**Builds on**: [ADR-0001](./0001-architecture-and-data-model.md) (which deferred
the probe/status source to STATUS-6) and
[ROADMAP-status-detection.md](../ROADMAP-status-detection.md) (§2 D2, §6).
**Closes**: ADR-0001 open question 1 (uptime source) and the ROADMAP §6 open
decision 1 (reconciliation policy default).

## Context

A component's displayed status (`components.status`) must be *derived*, not
hand-set: from one or more **status sources** (M1 ships self-probe; P4 adds
prometheus-pull / webhook-push behind the same shape) plus an optional operator
override. The ROADMAP fixed the spine — every source writes a normalized
`CheckResult` into `component_checks_history`, a reconciler computes the
effective status, and a transition drives the ADR-001 `LISTEN/NOTIFY` → SSE
realtime spine. This ADR pins *how* the reconciler decides, so the rule is one
place both the prober (today) and the api override path (MR C) call, and P4's
extra sources slot in without changing it.

## Decision 1 — Reconciliation policy: override, else worst-of

The effective status of a component is:

1. **`components.status_override` if set.** An operator override pins the
   displayed status (e.g. forcing `maintenance`). Probes keep recording history
   while pinned — uptime stays honest — but cannot move the displayed status
   until the override is cleared.
2. **Otherwise the worst-of the latest result from each *enabled* source**, by
   the severity order in `ComponentStatus::severity()`
   (`operational < unknown < maintenance < degraded < partial_outage <
   major_outage`). One result per source — its most recent — so a recovered
   source stops dragging the rollup down.
3. **Otherwise `unknown`** — no enabled source has reported yet.

Worst-of is the default because a status page must not under-report: if any
signal says a component is degraded, the page says degraded. **Per-component
source priority lists are deferred to P4** (ROADMAP §6 decision 1) — they are an
additive config on top of this default, not a change to it; M1/parity needs only
worst-of, and most components have a single source where worst-of *is* that
source's status. Disabled sources are excluded from the rollup so an operator can
silence a noisy source without deleting its history.

## Decision 2 — Uptime is computed from synthetic history

Uptime % over a rolling window = the fraction of `component_checks_history` rows
in that window whose status was `operational`. This resolves ADR-0001's open
question (incident-derived vs synthetic): with self-probe we have per-check
synthetic history, so uptime comes from it directly. `degraded`, `maintenance`,
and the outage states all count as not-fully-up — the percentage answers "was it
green". A component with no checks in the window reports *no* uptime (rendered
"—"), never a fabricated 100%. Incident-derived uptime for components that have
no source at all is left to a later phase; it is not needed for parity, where
every component is probe-backed.

## Decision 3 — The reconciler lives in `db`, driven by the writer

`reconcile_component(pool, component_id)` lives in the `db` crate (the schema
authority, ADR-0001 Decision 1) and is **idempotent**: it recomputes the
effective status, and only on a change does it `UPDATE components.status` and
`pg_notify('page_events', …)` — both in one transaction so the committed status
and its broadcast are atomic. The prober calls it after recording each result
(only the worker that actually recorded the result reconciles, so a
stale-reclaimed duplicate does not double-fire); the api calls the same function
when an override changes (MR C). A reconcile failure is logged, never fatal — the
effective status is a pure function of history, so the next probe reconciles
again from the same data.

The notify payload is the ADR-0001 Decision 3 shape — `{page_id, kind:
"component", id, slug, op: "update"}`, ids + slug only, well under the 8 kB cap;
the SSE handler re-fetches the rendered component.

## Consequences

- One reconciliation rule, one code path — the prober and the api override path
  cannot drift, and P4's prometheus/webhook sources reuse it by writing the same
  `component_checks_history` rows.
- Worst-of can be "stuck" pessimistic if a source reports down once and never
  reports again; mitigated because each source contributes only its *latest*
  result, and a dead source is an operability problem ("monitor the monitors",
  ROADMAP P6) rather than a reconciler bug.
- Override pins display but not history: an operator forcing `maintenance` still
  sees the real probe results in history and uptime, which is the intended
  behaviour (a planned maintenance shouldn't fake the uptime number green).
