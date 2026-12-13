---
title: Schedule maintenance
description: "Announce a one-off or recurring maintenance window and close it when done."
sidebar:
  order: 3
---

## What you'll achieve

A maintenance window that visitors see ahead of time and while it runs, either once or on a
daily or weekly schedule.

## What you need first

- Admin access (admin UI **Scheduled maintenance**, or an `admin` token for the API).
- The window in UTC and the affected component ids.

## Steps

1. **Create the maintenance.** Times are RFC3339; `scheduled_end` must be after
   `scheduled_start`. `status` defaults to `scheduled`.

   ```sh
   curl -s -X POST https://status.undefined83.org/api/v1/pages/<page-id>/maintenances \
     -H "authorization: Bearer <admin-token>" -H "content-type: application/json" \
     -d '{"title":"Database upgrade","body":"Read-only for up to 30 minutes.",
          "scheduled_start":"2026-11-29T02:00:00Z","scheduled_end":"2026-11-29T02:30:00Z",
          "component_ids":["<component-id>"]}'
   # 201 {"id":"<maintenance-id>"}
   ```

2. **For a recurring window**, add `"rrule":"FREQ=WEEKLY;BYDAY=SU"` (or `FREQ=DAILY`,
   optionally `INTERVAL=2`). The first window must start on one of the `BYDAY` days in UTC,
   and the window must be shorter than the gap between occurrences.

3. **A one-off window starts and completes on its own** at `scheduled_start` and
   `scheduled_end`, within a minute. To run it by hand instead, send `"auto_start":false`
   and/or `"auto_complete":false`, then move it with `PATCH /api/v1/maintenances/<id>`
   (send `title`, `scheduled_start`, `scheduled_end` and `status`): `in_progress` when it
   starts, `verifying` while you check, `completed` when done. You can also end a window
   early or keep it in `verifying` this way; with `auto_complete` on it completes at
   `scheduled_end`.

4. **End a recurring series** with `PATCH` and `"status":"completed"`. Deleting a series that
   already has recorded occurrences is refused (`maintenance_has_history`) so its history
   stays.

:::note
While the window is in progress its components show `maintenance`, unless a probe reports
something worse or an [override](/using/override-a-component-status/) is set.
:::

## Check that it worked

- At `scheduled_start` the window shows as in progress and its components as `maintenance`.
- The window shows in the page's scheduled maintenance block (recurring series show their
  next occurrences within 7 days) and at `/maintenances/<maintenance-id>`.
- `GET /api/v2/scheduled-maintenances/upcoming.json` lists it.
- For a series, `GET /api/v1/maintenances/<id>/occurrences` lists recorded occurrences.

## What to do next

- [Scheduled maintenance](/features/maintenance/) for the rules and limits.
