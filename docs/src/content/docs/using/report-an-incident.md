---
title: Report an incident
description: "Open an incident, post updates as it develops, and resolve it."
sidebar:
  order: 2
---

## What you'll achieve

An incident on the public page that tells visitors what is affected and how it is going,
from the first report to resolution.

## What you need first

- Admin access: sign in at `/admin` with an account an operator granted admin
  ([Manage admins and tokens](/using/manage-admins-and-tokens/)), or an `admin`-scope token
  for the REST API.
- The ids of the affected components (`GET /api/v1/pages/<page-id>` lists them).

## Steps

1. **Open the incident.** In the admin UI, pick the page and use **Incidents**: tick each
   affected component and, if its status should change now, pick the new status beside it.
   With the API:

   ```sh
   curl -s -X POST https://status.undefined83.org/api/v1/pages/<page-id>/incidents \
     -H "authorization: Bearer <admin-token>" -H "content-type: application/json" \
     -d '{"title":"Git hosting slow for pushes","body":"We are investigating slow pushes.",
          "impact":"minor","components":{"<component-id>":"partial_outage"}}'
   # 201 {"id":"<incident-id>"}
   ```

   `status` defaults to `investigating` and `impact` to `minor`. The body becomes the first
   update. Impact is one of `none`, `minor`, `major`, `critical`. `component_ids` links
   components without touching their status; `components` links them and sets each status.

2. **Post updates** as you learn more. Each update has a status (`investigating`,
   `identified`, `monitoring`, `resolved`) and a body, and can move component statuses on
   with `components` (`null` hands a component back to its probes).

   ```sh
   curl -s -X POST https://status.undefined83.org/api/v1/incidents/<incident-id>/updates \
     -H "authorization: Bearer <admin-token>" -H "content-type: application/json" \
     -d '{"status":"identified","body":"A full disk on the storage node; cleanup running."}'
   ```

3. **Change the affected components** if the scope changes: tick or untick them in the
   update form, or send `component_ids` with an update, or
   `PUT /api/v1/incidents/<incident-id>/components` with `{"component_ids":[…]}`.

4. **Resolve it** with an update whose status is `resolved`. The incident moves to the
   history. A status picked for a component is an override and stays after the incident is
   resolved or the component is unticked: set it back to **Operational** in the update, or
   clear the override in **Components** (API: `null` in `components`).

:::caution[Wrong page or duplicate]
To take back an incident that should never have been posted, withdraw it:
`POST /api/v1/incidents/<incident-id>/withdraw` with `{"reason":"…"}`. A withdrawn incident
leaves the public page and feeds; its rows and audit history are kept.
:::

:::note
Posting an incident changes component status only for the components given a status in
the form or in `components`; otherwise probes and
[overrides](/using/override-a-component-status/) decide it.
Creating or updating an incident through the admin API queues subscriber mail; with public
subscriptions off and mail in test mode (production today) nothing is delivered.
:::

## Check that it worked

- The incident shows at the top of the page with its latest update, and at
  `/incidents/<incident-id>`.
- `GET /api/v2/incidents/unresolved.json` lists it until it is resolved.

## What to do next

- [Post incidents from an agent](/using/post-incidents-from-an-agent/) to let automation do this.
- [Incidents](/features/incidents/) for how incidents are shown and kept.
