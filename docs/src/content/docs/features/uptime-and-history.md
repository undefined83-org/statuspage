---
title: Uptime and history
description: "90-day bars, monthly uptime against SLA targets, freshness and the incident history."
sidebar:
  order: 5
---

## What it does

- **90-day bars** under every component: one cell per UTC day, coloured by the worst status
  seen that day.
- **Uptime page** (`/uptime`): per component and month, the uptime percentage and whether
  it met the targets 99.5 %, 99.9 %, 99.95 % and 99.99 %.
- **History page** (`/history`): resolved incidents and completed maintenance by month,
  filterable by component.
- **Freshness**: "data current through" on the page, so a stalled prober is visible.

## When to use it

To answer "how reliable has this been?" and "is this page itself up to date?".

## How it behaves

| Rule | Effect |
|---|---|
| Day status | Worst status observed that day. A day is green only if checks covered at least 99 % of it; otherwise it is unknown. Days without checks are gaps, never filled in |
| Today | Measured only up to now |
| Uptime | `1 − (major outage minutes + 0.3 × partial outage minutes) ÷ observed minutes`. Degraded time does not count as downtime |
| Incomplete days | Days covered less than 99 % add neither up time nor downtime |
| Met / missed | Shown only once at least 7 days have been observed in the period |
| Maintenance | Shown per day as minutes; does not change the day's status |
| Freshness | `current` while every active component has a result younger than 3 × its interval (at least 60 s); `stale` once one is older; `unknown` while any active component has never been checked |

The bars and uptime come from `component_observation_days`, a daily rollup that database
triggers keep up to date as check results arrive (and as the Kener history import adds
old ones).

## Example

A component checked every 60 s that had 20 minutes of `major_outage` and 50 minutes of
`partial_outage` in a fully observed 30-day month: downtime = 20 + 0.3 × 50 = 35 minutes of
43,200, so uptime is 99.91 %, which meets 99.9 % and misses 99.95 %.

## Statuspage Classic

Open `/versions/classic` on the public host to use the Classic interface.
The custom interface remains at `/`. The two frontends share the same public
components, live events, maintenance, incident history and published metrics.

Select a service group to see its component histories. Each bar represents
the worst reported status for that UTC day. Missing observations are marked
unknown unless another component has a known problem. A group with one
component shows its uptime. Larger groups report the number of days with
data. Expand them to read each component's percentage.

**Subscribe to Updates** links to the RSS and Atom feeds and offers email only
when enabled. **Custom view** returns to the default page.

## Standalone Classic edition

Build with `npm run build:classic -w web` instead of `npm run build -w web`, or
pass `--build-arg STATUSPAGE_EDITION=classic` to the Docker build. Both editions
include the same administration tools, probe worker, event stream and APIs.
The Classic build selects Classic for all page slugs, even without a root slug.
Add `?view=custom` to a page address to open Custom. The hosted contact link
is omitted from the standalone Classic build.

Use separate databases and public URLs for installations with independent
incident histories. Switching the build alone keeps the existing data.
