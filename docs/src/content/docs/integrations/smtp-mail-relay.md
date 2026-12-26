---
title: SMTP mail relay
description: "How the service sends subscriber mail, and why production runs it in test mode."
sidebar:
  order: 3
---

## What it does

The `service` process sends subscriber mail (confirmations and incident and maintenance
notifications) from the outbox through one SMTP relay.

:::note[Production today]
Production runs in **test mode** against a loopback port with no listener: sends fail and
are retried, and nothing is delivered. A production sender and provider have not been
chosen; that decision is open. See [Email notifications](/features/email-notifications/).
:::

## Set it up

| Setting | Value |
|---|---|
| `STATUS_PAGE_SMTP_HOST` | The relay host |
| `STATUS_PAGE_SMTP_TLS` | `starttls` (default, upgrade required), `tls` (implicit TLS) or `none` (loopback only) |
| `STATUS_PAGE_SMTP_PORT` | Defaults 587, 465 or 25 by TLS mode |
| `STATUS_PAGE_SMTP_USERNAME` with `STATUS_PAGE_SMTP_PASSWORD_FILE` or `_ENV` | Optional; both or neither |
| `STATUS_PAGE_MAIL_FROM` | Sender mailbox, `Name <address>` |
| `STATUS_PAGE_PUBLIC_URL` | HTTPS origin used in mail links |
| `STATUS_PAGE_SUBSCRIBER_TOKEN_KEY_FILE` or `_ENV` | At least 32 bytes; signs confirm and unsubscribe links. Keep it stable or old links stop working |

Secrets are never accepted as literal values: `STATUS_PAGE_SMTP_PASSWORD` and
`STATUS_PAGE_SUBSCRIBER_TOKEN_KEY` themselves are rejected; point `_FILE` at a mounted file
or `_ENV` at the name of an injected variable.

## What it needs

| Need | Detail |
|---|---|
| Permissions | A sending account at the relay, allowed to send as `STATUS_PAGE_MAIL_FROM` |
| Secrets | SMTP password and subscriber token key, mounted into the service pod |
| Network access | service → relay on the configured port |

## How to tell it's working

`GET /api/v1/pages/<page-id>/notifications` (admin) shows outbox counts by state: rows move
from `pending` to `sent`. Rows in `failed` carry `last_error`.
