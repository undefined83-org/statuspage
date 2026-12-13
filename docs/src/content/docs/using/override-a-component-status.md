---
title: Override a component status
description: "Pin a component's status by hand, and hand control back to the probes."
sidebar:
  order: 4
---

## What you'll achieve

A component that shows the status you choose, regardless of what its checks report, until
you clear it.

## What you need first

- Admin access (admin UI **Components**, or an `admin` token).
- The component id.

## Steps

1. **Set the override.** Allowed values: `operational`, `degraded`, `partial_outage`,
   `major_outage`, `maintenance`.

   ```sh
   curl -s -X POST https://status.undefined83.org/api/v1/components/<component-id>/status \
     -H "authorization: Bearer <admin-token>" -H "content-type: application/json" \
     -d '{"status":"maintenance"}'
   # {"status":"maintenance"}
   ```

   The response is the component's new effective status, applied at once.

2. **Clear it** by sending `null`. The probes take over again and the response shows the
   status they report.

   ```sh
   curl -s -X POST https://status.undefined83.org/api/v1/components/<component-id>/status \
     -H "authorization: Bearer <admin-token>" -H "content-type: application/json" \
     -d '{"status":null}'
   # {"status":"major_outage"}
   ```

## Check that it worked

The page and `GET /api/v2/components.json` show the overridden status. Every change is in
the audit log as `set_status_override`, with the old and new value.

## What to do next

- If a check is wrong rather than the service, fix its source config: see
  [Troubleshooting](/operations/troubleshooting/#a-component-shows-down-but-the-service-works).
