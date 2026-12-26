---
title: Glossary
description: "Every product-specific term, one line each."
sidebar:
  order: 5
---

### Admin

An OIDC identity with the admin flag set by `status-admin admin grant`; may use `/admin` and `/api/v1`.

### API token

A hashed, revocable, optionally expiring bearer credential (`spat_p_…`) with scope `admin`, `read` or `incident:write`.

### Assertion

An optional rule on an `http` source that maps the response body to a status (`body_contains`, `json_equals`, `json_string_status`, `contabo_status_page`).

### Audit log

The `audit_log` table: who changed what, with before and after values, for every admin, agent and import write.

### Check history

`component_checks_history`: one row per probe result with status, latency and `detail`.

### Component

A thing visitors care about, shown on the page with a status and 90-day bars.

### Component group

A named set of components shown together.

### Freshness

Whether the page's check results are recent: `current`, `stale` or `unknown`.

### Idempotency key

A client-chosen key on incident API writes that makes retries safe.

### Impact

An incident's severity: `none`, `minor`, `major` or `critical`.

### Incident

A written account of a problem with a timeline of updates.

### Incident update

One timeline entry: a status and a body.

### Maintenance

A planned window, one-off or recurring.

### Observation day

A per-component, per-UTC-day rollup (`component_observation_days`) behind the 90-day bars and uptime.

### Occurrence

One window of a recurring maintenance.

### Outbox

`notification_outbox`: queued subscriber mail, sent by the service.

### Override

A status an operator pins on a component; wins over probe results until cleared.

### Page

A status page with its own slug, components, incidents and maintenance.

### Reconciliation

Recomputing a component's status after a check: override, else the worst latest result.

### Reporter

The agent identity (`agentId`, `name`) bound to an `incident:write` token.

### Root slug

The page served at the bare host, set by `STATUS_PAGE_ROOT_SLUG`.

### Source

A scheduled check on a component: `http`, `tcp`, `tls` or `dns`, with a config, interval and timeout.

### Status

A component's state: `operational`, `degraded`, `partial_outage`, `major_outage`, `maintenance` or `unknown`.

### Withdrawal

Taking an incident that should not have been posted off the public page, keeping its data.
