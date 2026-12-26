---
title: Add a monitored component
description: "Create a component and attach a probe so its status follows the real service."
sidebar:
  order: 1
---

## What you'll achieve

A new component on a page whose status is set by a scheduled check, with no one clicking.

## What you need first

- An account that is a [global admin](/features/page-roles/).
- What to check: a URL, a `host:port`, a TLS endpoint or a DNS name. See
  [Status probes](/features/status-probes/) for each kind's settings.

## On screen

1. Open `/admin`, choose the page, and under **Components** open **Add component**. Give it a
   name, and a group if you want one.
2. Open **No checks yet** under the new component and choose **Add check**.
3. Pick what to check (a website or API, a port, a certificate's expiry or a DNS name), enter
   the address and how often to check, and save.

The first result arrives within a few seconds, under the check. **Edit** changes its address or
interval and checks again at once. **Stop** ends it and keeps its history.

## With the API

You need an `admin`-scope token from
[`status-admin token create`](/reference/cli/#token-create), or `STATUS_PAGE_ADMIN_TOKEN` in
local development, and the page id: `GET /api/v1/pages` lists `id`, `slug` and `name`.

1. **Create the component.** `group` is optional; a group with that name is created on the
   page if it does not exist.

   ```sh
   curl -s -X POST https://status.example.org/api/v1/pages/<page-id>/components \
     -H "authorization: Bearer <admin-token>" -H "content-type: application/json" \
     -d '{"name":"Status API","group":"Platform","description":"Public JSON API"}'
   # 201 {"id":"<component-id>"}
   ```

2. **Attach a source.** `interval_seconds` defaults to 60 and `timeout_ms` to 5000. This one
   reads a JSON status field with an [HTTP assertion](/features/http-assertions/).

   ```sh
   curl -s -X POST https://status.example.org/api/v1/components/<component-id>/sources \
     -H "authorization: Bearer <admin-token>" -H "content-type: application/json" \
     -d '{"kind":"http","interval_seconds":60,"timeout_ms":5000,
          "config":{"url":"https://<service>/api/v2/status.json","expect_status":200,
            "assertion":{"kind":"json_string_status","path":["status","indicator"],
              "statuses":{"none":"operational","minor":"degraded","critical":"major_outage"}}}}'
   # 201 {"id":"<source-id>"}
   ```

   The API checks `kind` but **not** the shape of `config`. A bad config is reported by the
   first check, as a `major_outage` result with `detail.error` such as `bad http config` or
   `bad http assertion: …`.

3. **Wait one interval.** The service enqueues the source within 5 seconds of it being due,
   probes it and reconciles the component.

## Check that it worked

- The component appears on the page with a status other than unknown.
- `GET /api/v2/components.json` on the page lists it with its Statuspage-style status.
- `GET /api/v1/pages/<page-id>/sources` lists every check with its latest result.
- For older results, query the history (from a pod with database access):

  ```sql
  SELECT status, latency_ms, detail FROM component_checks_history
  WHERE source_id = '<source-id>' ORDER BY observed_at DESC LIMIT 1;
  ```

  `detail` names the probe kind, the HTTP status and, for assertions, the observed value.

## What to do next

- [HTTP assertions](/features/http-assertions/): decide status from a body or JSON field.
- [Override a component status](/using/override-a-component-status/) while a check is wrong.

## Remove a component added by mistake

`DELETE /api/v1/components/<component-id>` removes the component and its probes. It is refused
with `409 component_has_history` once the component has uptime or check history, incidents,
maintenance or subscribers, so history is never lost. Such a component stays; rename it or move
it with `PATCH` instead.
