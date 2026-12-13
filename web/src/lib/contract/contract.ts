// The public data contract the web pages and JSON routes share. It was
// generated from the retired Rust API's `contract.rs`; it is now the source,
// so edit it here, together with the code that produces each field.

export const CONTRACT_VERSION = 1;

export type StatusKey = "operational" | "degraded" | "partial_outage" | "major_outage" | "maintenance" | "unknown";

export type OverallKey = "operational" | "maintenance" | "incident";

export type FreshnessState = "current" | "stale" | "unknown";

export type DayStatusKey = "operational" | "degraded" | "partial_outage" | "major_outage" | "unknown";

export type PageMeta = { slug: string, company_name: string, brand: string, dark: boolean | null, };

export type OverallView = { 
/**
 * Icon variant only — see `OverallKey`.
 */
key: OverallKey, 
/**
 * Severity identity. This is the transition-assertable field.
 */
status: StatusKey, title: string, color: string, };

export type FreshnessView = { state: FreshnessState, data_current_through: string | null, incomplete: boolean, unobserved: number, active: number, };

export type UptimeView = { pct: string, window_days: number, };

export type MeasuredView = { checks: number, 
/**
 * Seconds of the day the observations vouch for (each observation covers
 * three probe intervals, at least 60s — the freshness horizon).
 */
observed_seconds: number, };

export type DayView = { 
/**
 * `YYYY-MM-DD`, UTC.
 */
date: string, status: DayStatusKey, 
/**
 * The part of the day that has elapsed: 86400, or less for today.
 */
span_seconds: number, 
/**
 * `null` = nothing was observed that day. Never rendered as uptime.
 */
measured: MeasuredView | null, 
/**
 * Seconds of the day this component was under maintenance that happened:
 * a one-off window the operator started, a recorded occurrence (e.g.
 * imported Kener history), or the occurrence in progress now
 * (status-page#25). Context beside `status`, never a status of its own.
 */
maintenance_seconds: number, };

export type ComponentView = { id: string, name: string, desc: string | null, status: StatusKey, status_label: string, status_color: string, 
/**
 * `None` when the component has no recorded checks in the window.
 */
uptime: UptimeView | null, 
/**
 * Exactly `daily::SERIES_DAYS` days, oldest first, ending today (UTC).
 */
days: Array<DayView>, };

export type GroupHeadView = { 
/**
 * Stable identity key: `group-{uuid}`, or the literal `group-ungrouped`.
 * Identity, never the display name — two groups may share a name.
 */
key: string, 
/**
 * `None` for the synthetic ungrouped bucket.
 */
group_id: string | null, name: string, status: StatusKey, status_label: string, status_color: string, };

export type GroupView = { key: string, group_id: string | null, name: string, status: StatusKey, status_label: string, status_color: string, components: Array<ComponentView>, };

export type IncidentUpdateView = { state: string, time: string, body: string, };

export type ActiveIncidentView = { id: string, impact: string, impact_label: string, impact_color: string, 
/**
 * The affected components' names, comma-joined in page order; `None`
 * when the incident names no component (scope unknown, so nothing shown).
 */
affects: string | null, title: string, updates: Array<IncidentUpdateView>, };

export type PastIncidentView = { id: string, impact: string, dot_color: string, title: string, meta: string, 
/**
 * Whether the `<details>` disclosure renders open.
 */
open: boolean, updates: Array<IncidentUpdateView>, };

export type MaintenanceView = { id: string, 
/**
 * Unique per entry, the list key. A one-off's id; for an occurrence of a
 * series, `{id}-{start unix seconds}` — one series can list two entries
 * (the occurrence in progress and the next one).
 */
key: string, title: string, body: string | null, 
/**
 * For a one-off, THE OPERATOR'S STATUS, not one derived from the clock.
 * For an occurrence of a series, `in_progress` or `scheduled` by the
 * clock: the rule is the operator's statement and the clock applies it
 * (status-page#25).
 */
status: string, status_label: string, when: string, 
/**
 * Names of the affected components, in page order. Empty = page-wide.
 */
components: Array<string>, 
/**
 * How a series repeats ("Daily at 02:00 UTC for 45 min"); `null` for a
 * one-off.
 */
recurrence: string | null, };

export type PageView = { v: number, page: PageMeta, overall: OverallView, freshness: FreshnessView, groups: Array<GroupView>, active: Array<ActiveIncidentView>, scheduled: Array<MaintenanceView>, past: Array<PastIncidentView>, };

export type FrameData = { "kind": "component", v: number, component: ComponentView, } | { "kind": "overall", v: number, overall: OverallView, } | { "kind": "group", v: number, group: GroupHeadView, } | { "kind": "incidents", v: number, active: Array<ActiveIncidentView>, } | { "kind": "maintenances", v: number, scheduled: Array<MaintenanceView>, } | { "kind": "resync", v: number, };

