---
title: HTTP assertions
description: "Decide a component's status from a response body, a JSON field, or Contabo's status page."
sidebar:
  order: 2
---

## What it does

An `http` source can carry an `assertion` that reads the response body and maps it to
`operational`, `degraded` or `major_outage`. Four kinds exist:

| `kind` | Reads | Typical use |
|---|---|---|
| [`body_contains`](#body_contains) | A substring of the body | A health page that prints `OK` |
| [`json_equals`](#json_equals) | One JSON string field, compared to a value | `{"status":"ok"}` health endpoints |
| [`json_string_status`](#json_string_status) | One JSON string field, mapped through a table | Another product's Statuspage-style `status.json` |
| [`contabo_status_page`](#contabo_status_page) | `https://contabo-status.com/` (HTML) | Our hosting provider's incidents and maintenance |

## When to use it

When "the URL answers" is not enough: the service can answer 200 while reporting itself
degraded, or the thing we depend on is a provider that publishes its own status page.

## How it behaves

The assertion runs **after** the HTTP status check (`expect_status`, `expect_status_in`, or
by default 2xx, 3xx and 429) and the plain `body_contains` config field. If either of those
fails the result is `major_outage` and the assertion is not evaluated. Unknown fields in an
assertion, a missing required field or an invalid status value make the check
`major_outage` with `detail.error: "bad http assertion: …"`. The result's `detail` always
carries `http_status` and `assertion` (the kind).

JSON paths are arrays of object keys (`["status","indicator"]`); array indexes are not
supported, and a value that is not a string counts as missing.

### `body_contains`

| Field | Required | Default | Effect |
|---|---|---|---|
| `value` | yes | — | Non-empty substring that must appear in the body |
| `on_mismatch` | no | `major_outage` | Status when the substring is missing |

### `json_equals`

| Field | Required | Default | Effect |
|---|---|---|---|
| `path` | yes | — | Non-empty list of non-empty keys |
| `value` | yes | — | The string the field must equal |
| `on_mismatch` | no | `major_outage` | Status when the field differs or is missing |
| `on_invalid` | no | `major_outage` | Status when the body is not JSON |

### `json_string_status`

| Field | Required | Default | Effect |
|---|---|---|---|
| `path` | yes | — | Non-empty list of non-empty keys |
| `statuses` | yes | — | Non-empty map from field value to status |
| `on_unknown` | no | `degraded` | Status for a value not in `statuses`, or a missing field |
| `on_invalid` | no | `major_outage` | Status when the body is not JSON |

`detail` adds `path` and `observed` (and `expected` for `json_equals`).

### `contabo_status_page`

Shipped with status-page#39 (!85, released in `adbcd704`). The public page's **Contabo**
component in the Dependencies group uses it.

Reads Contabo's static status page and reports on the regions we use:

- **Degraded** while an interruption that concerns our regions was posted or updated within
  `recent_hours`, or while a maintenance that concerns our regions is running.
- **Operational** otherwise, including when the page lists only old or other-region entries.
- **Down** only when the page cannot be fetched: connection failure, timeout, a status that
  fails the HTTP status check, or a body that stalls or aborts after the headers
  (`detail.reason: "body read failed"`).
- A page that downloads but is not recognisable (its interruption and running-maintenance
  sections are missing, or it is over 1 MB) gives `on_invalid`, which may not be
  `major_outage`.
- **Scheduled Maintenances** are not read. They do not change the status and are not shown
  as maintenance windows on our page.

| Field | Required | Default | Effect |
|---|---|---|---|
| `region_terms` | yes | — | Non-empty list of words that name our regions, for example `["EU"]` |
| `other_region_terms` | yes | — | Non-empty list of words that name other regions, for example `["Singapore", "US"]` |
| `recent_hours` | no | `24` | How recent an interruption's latest post must be, in hours; more than 0, at most 720 |
| `on_invalid` | no | `degraded` | `operational` or `degraded` for an unrecognisable page |

How an entry is judged:

- **Time.** An interruption's time is the latest of its header time and its
  `[UPDATE DD.MM.YYYY hh:mm am (UTC+1)]` lines. "Next update: …" prose does not count, and a
  time in the future is ignored. An entry with no readable time counts as recent.
- **Region.** An entry concerns us when it mentions one of `region_terms`, or mentions none of
  `other_region_terms`. Interruptions are read as a whole entry, so an update that extends
  an outage to our region counts. Maintenance entries are read from their "Affected
  systems" line when it names a region. Terms match whole words; all-caps terms (`EU`, `US`)
  match case-sensitively so the word "us" in a sentence is not a region.
- HTML comments on the page are ignored.

`detail` adds `reason` (`recent interruption`, `maintenance running`, `unrecognised status
page`, `page too large`) and the matching `interruptions` and `running` entries, each with
`id`, `title` and `updated`.

## Example

```json
{
  "kind": "http",
  "interval_seconds": 300,
  "config": {
    "url": "https://contabo-status.com/",
    "expect_status": 200,
    "assertion": {
      "kind": "contabo_status_page",
      "region_terms": ["EU"],
      "other_region_terms": ["Singapore", "US"]
    }
  }
}
```

A JSON health check that is degraded unless it says `ok`:

```json
{
  "kind": "http",
  "config": {
    "url": "https://<service>/healthz",
    "assertion": { "kind": "json_equals", "path": ["status"], "value": "ok", "on_mismatch": "degraded" }
  }
}
```
