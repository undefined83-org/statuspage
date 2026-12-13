---
title: Metrics
description: Create page metrics and submit time-series data through the admin API.
---

Create a metric with `POST /api/v1/pages/<page-id>/metrics`. Send a `name`
of 1–100 characters and optionally set a `suffix` of up to 20 characters,
`decimal_places` from 0 to 4, and numeric `y_axis_min` and `y_axis_max`.
The minimum must be below the maximum when both are set. Set either bound
to null to clear it.

Use the returned metric ID to submit a point. The timestamp is Unix seconds.

```sh
curl --fail-with-body -X POST "$STATUS_PAGE_URL/api/v1/metrics/$METRIC_ID/data" \
  -H "Authorization: Bearer $STATUS_PAGE_ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  --data "{\"data\":{\"timestamp\":$(date +%s),\"value\":123.4}}"
```

Send an array in `data` to submit up to 3,000 points in one request. Each value
must be a finite number. The server rejects the entire request if a point is
older than 28 days or more than five minutes ahead. A point replaces any
existing value at the same timestamp. For duplicate timestamps within a batch,
the last value wins. The `accepted` count includes all submitted points.

Each successful submission prunes points for that metric that are older than
28 days. To read points, use `GET /api/v1/metrics/<metric-id>/data`. The
default range ends now and starts 24 hours before the end. Pass ISO `from`
and `to` parameters for an inclusive range of up to 28 days. The response
returns at most 10,000 points in ascending timestamp order.

See the [Admin REST API](/reference/api/#admin-rest-api-apiv1) for all routes.

## Show a chart on the public status page

Metrics are private by default. To publish one, send `{"show_on_page":true}`
when creating it or in a `PATCH /api/v1/metrics/<metric-id>` request. Only
publish measurements suitable for anyone to read. The public page shows up
to 12 enabled charts in name order. Send `{"show_on_page":false}` to hide a
chart while retaining its samples. The normal page cache applies.

Each chart shows the last reading in each of the previous 24 one-hour intervals.
The newest interval ends when the page is rendered. Empty hours leave gaps.
Choose **View readings** for exact UTC times and values, including values
outside the configured vertical axis. Reload the page for new measurements.
Rolling back migration 34 retains the readings and removes the publication
settings. After reapplying it, explicitly publish each chart again.
