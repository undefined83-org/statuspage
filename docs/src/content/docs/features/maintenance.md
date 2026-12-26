---
title: Scheduled maintenance
description: "One-off and recurring maintenance windows, announced ahead and shown while they run."
sidebar:
  order: 4
---

## What it does

Announces planned work on the page: upcoming windows, the window in progress, and completed
windows in the history. A window can happen once or repeat daily or weekly.

## When to use it

For any planned work visitors might notice. Use a recurring series for regular windows
(weekly backups, a nightly restart) instead of creating one window per week.

## How it behaves

| Setting or limit | Default | Effect |
|---|---|---|
| `scheduled_start`, `scheduled_end` | — | RFC3339; end after start. For a series, the first window |
| `status` (one-off) | `scheduled` | `scheduled`, `in_progress`, `verifying`, `completed`; set by the operator or by the two settings below. A new one cannot start as `completed` |
| `auto_start` (one-off) | `true` | Moves the window from `scheduled` to `in_progress` at `scheduled_start` |
| `auto_complete` (one-off) | `true` | Moves the window from `in_progress` or `verifying` to `completed` at `scheduled_end` |
| Automation timing | every minute | The service checks once a minute, so a change lands up to a minute late. A window that passed while the service was stopped goes straight to `completed` and only sends the completed mail. Components of a series follow each occurrence within the same minute |
| Reminder (one-off) | 60 minutes | Subscribers get one reminder 60 minutes before the start, up to a minute late, if the window was published more than 60 minutes before it starts. Moving the start sends a new reminder for the new time, and a reminder still queued for the old time, or for a window that has started, is not sent. Series and hidden windows get none |
| Edits after an automatic change | — | An edit that would put a window back (`scheduled` after its start, or open after its end) is refused with `409`; turn the setting off or move the time instead |
| `status` (series) | `scheduled` | `scheduled` (active) or `completed` (ended). Each occurrence is in progress while the clock is inside it |
| `rrule` | none (one-off) | `FREQ=DAILY` or `FREQ=WEEKLY;BYDAY=MO,…,SU`, optional `INTERVAL=1..99`. Nothing else (MONTHLY, COUNT, UNTIL, BYHOUR) is accepted |
| Time zone | UTC | Occurrences are computed in UTC (no daylight saving) |
| Public horizon | 7 days | Per series the page shows the occurrence in progress and the next one within 7 days |
| Series history | recorded only | Past occurrences appear only if recorded (today: by the Kener import); nobody's guess is shown after the fact |
| Delete | — | Refused for a series with recorded occurrences; end it with `completed` instead |
| Mail | — | Sent when a window is announced, 60 minutes before it starts, when it starts and when it completes; for a series when announced, rescheduled, re-activated or ended, never per occurrence. Imports mail nobody |

While a public window is in progress (a one-off in `in_progress` or `verifying`, or a series
inside an occurrence), its components show `maintenance` instead of `operational` or
`unknown`. A worse probe result (`degraded` or an outage) and an
[override](/using/override-a-component-status/) still show over it. A hidden window
changes nothing. The daily bars and freshness are not changed; the 90-day bars show
maintenance minutes per day as an annotation.

Automatic changes are audited as `system:automation`. Windows created before these settings
existed keep both off, so they stay under manual control. The [Admin UI](/features/admin-ui/)
shows both settings as checkboxes on a one-off window's create and edit forms.

Rule errors come back as `400` with a code, for example
`rrule_start_not_on_byday: the first window must start on one of the BYDAY days (UTC)` or
`rrule_window_overlaps`.

## Example

A weekly Sunday 02:00–02:30 UTC window:

```json
{ "title": "Weekly database upkeep", "scheduled_start": "2026-11-22T02:00:00Z",
  "scheduled_end": "2026-11-22T02:30:00Z", "rrule": "FREQ=WEEKLY;BYDAY=SU",
  "component_ids": ["<component-id>"] }
```
