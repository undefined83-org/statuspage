---
title: Key concepts
description: "Pages, components, sources, statuses, incidents, maintenance and tokens."
sidebar:
  order: 3
---

## Page

A status page with its own slug, name, components, incidents and maintenance. One database
holds several pages; the production deployment serves the **undefined83** page at the bare
host (`STATUS_PAGE_ROOT_SLUG`) and any other page at `/<slug>`.

**Example:** the local demo seed creates the page `demo`, served at `http://localhost:8080/demo`.

See [Page](/reference/glossary/#page).

## Component and group

A component is one thing visitors care about ("Website", "Git hosting"). Components can sit
in a named group, which the page shows as a collapsible block. A component's **status** is
one of `operational`, `degraded`, `partial_outage`, `major_outage`, `maintenance` or
`unknown`.

**Example:** `{"name": "Website", "group": "Demo Services"}`.

See [Component](/reference/glossary/#component) and [Status](/reference/glossary/#status).

## Source (check)

A source is a scheduled check attached to a component: `kind` (`http`, `tcp`, `tls` or
`dns`), a JSON `config`, `interval_seconds` (default 60) and `timeout_ms` (default 5000).
Each run writes one row of check history with a status, latency and a `detail` object.

**Example:** `{"kind": "http", "config": {"url": "https://example.com"}, "interval_seconds": 30}`.

See [Source](/reference/glossary/#source) and [Status probes](/features/status-probes/).

## Reconciliation and override

After every check the service recomputes the component's status: the **worst** latest result
across its enabled sources. An operator can pin a status with an **override**; the override
wins until it is cleared. A component with no results yet is `unknown`.

**Example:** HTTP source `operational` + TLS source `degraded` → component `degraded`.

See [Reconciliation](/reference/glossary/#reconciliation) and [Override](/reference/glossary/#override).

## Incident

A human- or agent-written account of a problem: a title, an impact (`none`, `minor`,
`major`, `critical`), the affected components and a timeline of updates whose status moves
through `investigating`, `identified`, `monitoring` and `resolved`. An incident does not
change component status; probes and overrides do.

**Example:** "Git hosting slow for pushes", impact `minor`, first update `investigating`.

See [Incident](/reference/glossary/#incident) and [Incidents](/features/incidents/).

## Maintenance

A planned window (`scheduled_start` to `scheduled_end`) with a status of `scheduled`,
`in_progress`, `verifying` or `completed`. A maintenance can repeat with a recurrence rule
(`FREQ=DAILY` or `FREQ=WEEKLY;BYDAY=…`, computed in UTC).

**Example:** `"rrule": "FREQ=WEEKLY;BYDAY=SU"` for a weekly Sunday window.

See [Maintenance](/reference/glossary/#maintenance) and [Scheduled maintenance](/features/maintenance/).

## Freshness

Whether the page's data is current: `current` while every active component has a check result
younger than three of its check intervals (at least 60 s), `stale` once one is older, and
`unknown` while any active component has no result yet. The page shows "data current through"
the oldest of those results.

**Example:** a 60 s source last checked 4 minutes ago makes the page `stale`.

See [Freshness](/reference/glossary/#freshness).

## API token

A revocable, optionally expiring bearer token minted with `status-admin token create`. Scopes:
`admin` (all admin REST), `read` (with `--page`: read the incident API for that page) and
`incident:write` (always page-bound: read and write incidents on one page through
`/api/nextao/v1`). The secret is printed once.

**Example:** `status-admin token create --name sre --scope incident:write --page <page-id>`.

See [API token](/reference/glossary/#api-token) and [Post incidents from an agent](/using/post-incidents-from-an-agent/).
