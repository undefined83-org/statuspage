---
title: Email notifications
description: "Double opt-in email subscriptions and the outbox that delivers them; switched off in production."
sidebar:
  order: 7
---

:::caution[Off in production]
Public subscription is switched off (`STATUS_PAGE_PUBLIC_SUBSCRIBE` is not `1`) and the
service runs mail in **test mode**: only a loopback relay and reserved test domains are
allowed, so nothing reaches a real inbox. It stays that way until a production sender and
provider are chosen; the page must not promise mail that goes nowhere.
:::

## What it does

Visitors can subscribe by email to a page, to chosen components or to one incident, confirm
through a signed link, manage their choices and unsubscribe. Incidents and maintenance
changes queue a message per confirmed subscriber in `notification_outbox`; the `service`
process sends them over SMTP with retries.
An admin can list subscribers, read one and unsubscribe one through the
[admin API](/reference/api/); unsubscribing keeps the address and its choices on record.

## When to use it

Once a real mail relay is configured and the operator decides to offer subscriptions.

## How it behaves

| Setting or limit | Default | Effect |
|---|---|---|
| `STATUS_PAGE_PUBLIC_SUBSCRIBE` | unset (off) | `1` shows the subscribe form and links on the public page. The flag only hides the UI: `POST /api/v1/subscribe` itself still accepts requests, and test mode keeps their mail from leaving |
| Double opt-in | always | A subscription counts only after the confirm link is opened |
| Delivery | at least once | Stable `Message-ID` per outbox row; a crash after the relay accepted but before the commit can resend |
| Attempts | 5 (`STATUS_PAGE_MAIL_MAX_ATTEMPTS`, 1–50) | Then the row is `failed` |
| Backoff | 60 s doubling to 1 h | Between attempts |
| Batch / lease | 20 rows / 120 s | A crashed sender's rows are picked up again |
| Poll | 5 s (`STATUS_PAGE_MAIL_POLL_SECONDS`) | When the outbox is idle |
| Recipient guard | none, or `STATUS_PAGE_MAIL_RECIPIENT_DOMAINS` | Only listed domains receive mail; test mode allows only reserved test domains |
| Subscribe rate limit | 5 per minute per IP, shared by all server instances | On `/api/v1/subscribe` and confirm links |

Operators see the outbox per page in the admin UI (**Notifications**) and through
`GET /api/v1/pages/<page-id>/notifications`; failed rows can be retried
(`…/notifications/retry-failed`, `/api/v1/notifications/<id>/retry`) or cancelled.

## Example

```sh
curl -s -X POST https://<host>/api/v1/subscribe -H "content-type: application/json" \
  -d '{"page":"<slug>","email":"<address>"}'
# 202, then a confirm mail with a link to /api/v1/subscribe/confirm/<token>
```
