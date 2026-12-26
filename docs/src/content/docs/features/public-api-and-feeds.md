---
title: Public API, feeds and live updates
description: "Statuspage-compatible JSON, RSS and Atom feeds, and server-sent events for the live page."
sidebar:
  order: 6
---

## What it does

Anyone can read a page's status without signing in:

- **JSON** in the shape of Atlassian Statuspage's public API v2, so existing Statuspage
  clients and widgets work.
- **RSS and Atom** feeds of incidents.
- **Server-sent events** that the public page uses to update without a reload.

## Follow incidents without email

On a page with email signup off, choose **Get updates** in the header.
Choose **Copy RSS link** and paste it into your reader, or open **Atom feed**.
The links follow the current page, including its slug. If the browser blocks
clipboard access, select the displayed address and copy it manually.

## When to use it

For dashboards, chat bots and other tools that want our status. Agents that need
freshness metadata or want to write incidents use the
[incident API](/integrations/nextao-incident-api/) instead.

## How it behaves

The page served at the bare host (`STATUS_PAGE_ROOT_SLUG`) answers at the root; any other
page under its slug:

| Path | Returns |
|---|---|
| `/api/v2/summary.json` | Page, components, overall status, unresolved incidents, active and upcoming maintenance |
| `/api/v2/status.json` | Page and overall `indicator` (`none`, `minor`, `major`, `critical`) with a description |
| `/api/v2/components.json` | Components and groups with Statuspage statuses |
| `/api/v2/incidents.json` | The newest 50 incidents with their updates |
| `/api/v2/incidents/unresolved.json` | All unresolved incidents |
| `/api/v2/scheduled-maintenances.json` | Active and upcoming windows, then the newest completed ones in the remaining slots; 50 entries at most |
| `/api/v2/scheduled-maintenances/upcoming.json` | Windows that have not started |
| `/api/v2/scheduled-maintenances/active.json` | Windows in progress or verifying |
| `/history.rss`, `/history.atom` | Incident feeds |
| `/badge.svg` | An SVG badge with the overall status; `?component=<id>` shows one component |
| `/sse/page/<slug>` | `text/event-stream` of page changes |

For another page, prefix the slug: `/<slug>/api/v2/summary.json`, `/<slug>/history.rss`,
`/<slug>/badge.svg`.

| Setting or limit | Default | Effect |
|---|---|---|
| Methods | `GET`, `HEAD` | Anything else is `405` with `allow: GET,HEAD` |
| CORS | `access-control-allow-origin: *` | Any site can read the JSON, feeds and badges |
| Caching | `cache-control: public, max-age=15` | Errors are `no-store` |
| Rate limit | 60 requests per 30 seconds per client IP, on each server instance; the page's own scripts and styles do not count | `429` with `retry-after` |
| Status names | Statuspage's | `degraded` → `degraded_performance`, `maintenance` → `under_maintenance`; `unknown` shows as `degraded_performance` |
| Withdrawn incidents | hidden | Never listed |
| Completed maintenance | listed as `completed` | One-off windows marked completed and past occurrences of a recurring series, the same windows public history shows; `resolved_at` and `updated_at` are the scheduled end of a one-off window, or the recorded end of a recurring occurrence |

SSE events are named `overall`, `incidents`, `maintenances`, `component-<component-id>`
and `resync` (re-fetch everything). The web process listens on the database channel
`page_events` and turns each change into frames for the pages that are open.

## Example

```sh
curl -s https://status.example.org/api/v2/status.json
# {"page":{"id":"…","name":"Example","url":"https://status.example.org",…},
#  "status":{"indicator":"none","description":"All Systems Operational"}}
```

## Show a status badge

Put the badge in a README or on any page, linked to the full status page:

```md
[![Status](https://status.example.org/badge.svg)](https://status.example.org)
```

For one component, add its id from `/api/v2/components.json`:
`/badge.svg?component=<id>`. An id that isn't on the page answers `404`. The badge can lag:
it is cached for 15 seconds here, and sites such as GitHub keep their own copy for longer.

## Embed status on another site

Load the script once and place the element where an incident notice should appear.
Replace both example URLs with your public status host. For a named page, include
the slug only in the page attribute. The example uses the default page.

```html
<script defer src="https://status.example.org/static/status-embed.js"></script>
<statuspage-notice page="https://status.example.org"></statuspage-notice>
```

Allow the status host for scripts and connections in your site's content policy.
The component reads public summary JSON without cookies on load, every minute
while visible and when the tab becomes visible. It links to the full status page.
It shows the highest-impact open incident, otherwise degraded service, otherwise
ongoing maintenance or the next maintenance within 24 hours. It counts other events.
A visitor can dismiss the notice until its status changes or the page reloads.
A failed read clears the notice. No notice does not guarantee service health.

The public page and component JSON replace the Kener import marker for omitted
headers with a manual verification notice. The operator's original text is retained.
