---
title: Contabo status page
description: "Reading our hosting provider's public status page as a component."
sidebar:
  order: 4
---

## What it does

A component whose status follows Contabo's own status page at `https://contabo-status.com/`:
degraded while an interruption in our region was updated in the last 24 hours or a
maintenance is running there, operational otherwise, down only when the page cannot be
fetched. It is an `http` source with the `contabo_status_page` assertion; all rules are on
[HTTP assertions](/features/http-assertions/#contabo_status_page).

Shipped with status-page#39 (!85, released in `adbcd704`). On the public page it is the
**Contabo** component in the Dependencies group, next to Claude (Anthropic).

## Set it up

Create a component (for example "Hosting provider") and attach the source from the
[example](/features/http-assertions/#example) with `region_terms` naming our region and
`other_region_terms` naming the others. A 300-second interval is plenty.

## What it needs

| Need | Detail |
|---|---|
| Permissions | None: the page is public |
| Secrets | None |
| Network access | service → `contabo-status.com:443` |

## How to tell it's working

The latest check's `detail` has `assertion: "contabo_status_page"`, no
`reason: "unrecognised status page"`, and lists any matching `interruptions` and `running`
entries. If Contabo changes its page layout, the source turns `degraded` (the default
`on_invalid`) with that reason: update the parser in `core/src/contabo_status.ts`.
