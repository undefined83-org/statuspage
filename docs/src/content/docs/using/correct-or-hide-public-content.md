---
title: Correct or hide public content
description: "Take an internal component or maintenance off the public page, and fix incident wording in place, without notifying subscribers."
sidebar:
  order: 8
---

## What you'll achieve

The public page, its JSON API and its feeds show only what customers need, while probes,
uptime history, recurrence and the audit trail stay intact.

## Before you start

You need an admin session or an admin API token (see
[Manage admins and tokens](/using/manage-admins-and-tokens/)). The examples use
`$STATUS` for the site origin and `$TOKEN` for the token.

## Hide a component

```sh
curl -X PUT "$STATUS/api/v1/components/<component-id>/visibility" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"public": false}'
```

The component leaves the status page, the aggregate status, uptime, history, the
`/api/v2` JSON, the feeds, the subscribe page and the component names in subscriber
mail, including mail already queued. New subscriptions cannot choose it. Its probes keep
running and its history keeps growing. `GET /api/v1/pages/<page-id>` lists it with
`"public": false`. Send `{"public": true}` to show it again.

## Hide a maintenance

```sh
curl -X PUT "$STATUS/api/v1/maintenances/<maintenance-id>/visibility" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"public": false}'
```

The maintenance and its recorded occurrences leave every public view, and it sends no
subscriber notices while hidden, even when its status changes. Notices queued before
you hid it are dropped. Its status, recurrence
and occurrence history do not change.

## Correct an incident's wording

```sh
curl -X PATCH "$STATUS/api/v1/incidents/<incident-id>" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"title": "Database unavailable"}'

curl -X PATCH "$STATUS/api/v1/incidents/<incident-id>/updates/<update-id>" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"body": "We are restoring the database."}'
```

The update ids are the `incident_updates[].id` values of the incident in
`/api/v2/incidents.json`. The new text replaces the old one on the page, in the
JSON and in the RSS and Atom feeds. Nothing is sent to subscribers or the webhook. The
ids, status, impact and update times stay; the incident's `updated_at` advances so
API readers and feed readers fetch the corrected text.

## Check the result

Every change is in the audit log with its old and new value
(`action` = `set_visibility` or `correct`). Open the public page, `/api/v2/summary.json`
and `/history.rss` and confirm the old wording or name is gone.
