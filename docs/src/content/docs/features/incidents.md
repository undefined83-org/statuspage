---
title: Incidents
description: "Incidents with impact, affected components and a timeline of updates."
sidebar:
  order: 3
---

## What it does

An incident tells visitors about a problem in words: a title, an impact, the components it
affects and a timeline of updates. Unresolved incidents sit at the top of the page;
resolved ones move to the history.

## When to use it

Whenever visitors should know something a status colour cannot say: what is wrong, what we
are doing, when it is fixed. Operators post through the admin UI or admin REST
([Report an incident](/using/report-an-incident/)); agents through the incident API
([Post incidents from an agent](/using/post-incidents-from-an-agent/)).

## How it behaves

```mermaid
stateDiagram-v2
    [*] --> investigating
    investigating --> identified
    identified --> monitoring
    monitoring --> resolved
    investigating --> resolved
    resolved --> investigating: reopen with a new update
    investigating --> withdrawn: withdraw (posted by mistake)
```

| Setting or limit | Default | Effect |
|---|---|---|
| `status` | `investigating` | The incident takes the status of its latest update |
| `impact` | `minor` | `none`, `minor`, `major` or `critical`; sets the incident's colour |
| `component_ids` | none | Components linked to the incident, all on the same page |
| `components` (admin) | none | Component id → status (`operational`, `degraded`, `partial_outage`, `major_outage`, `maintenance`, or `null` to hand it back to its probes), set with the incident or update and linked to it; the status stays after the incident resolves until it is set again |
| Title / body (incident API) | — | 1–300 / 1–16000 characters after trimming |
| `started_at`, `resolved_at` (incident API) | publication times | Observed times, at most 30 days old and not in the future |
| `observed_window` (incident API) | none | Approximate bounds `started_after`, `started_before`, `resolved_after`, `resolved_before`, same limits; reopening clears the resolution bounds. Not shown on the public page |
| Withdraw | — | Removes the incident from the public page, feeds and API; data and audit stay |
| Public JSON | last 50 | `/api/v2/incidents.json` lists the newest 50; `incidents/unresolved.json` all open ones |

An incident changes component status only through `components` on an admin write; the
incident API never does. In the admin UI, tick each affected component and pick its status
in the create and update forms. Each update in the public JSON lists the status changes
it made in `affected_components` (`code`, `name`, `old_status`, `new_status`, in
Statuspage's status names), or `null` when it changed none; updates written before this
was recorded show `null`. Every write goes to the audit log with its
actor (`token:<ident>`, the admin's subject, or `token:service` for
`STATUS_PAGE_ADMIN_TOKEN`).

Mail: admin REST writes queue mail to confirmed subscribers; incident API writes queue mail
only with `"deliver_notifications": true`. See [Email notifications](/features/email-notifications/).

## Templates

For an incident that recurs, such as a planned failover or a provider outage, store its title,
first update, status, impact and components once as an incident template, then create each
incident with the template's `template_id`, changing only what differs this time. See the
[API reference](/reference/api/) for the fields. In the [Admin UI](/features/admin-ui/), pick
the template on the new-incident form; components the page no longer has are left out.

## Example

```json
{ "title": "Git hosting slow for pushes", "body": "We are investigating slow pushes.",
  "impact": "minor", "component_ids": ["<component-id>"] }
```

## Postmortems

After an incident, an administrator writes a postmortem through the
[admin REST API](/reference/api/): save a draft with `PUT …/postmortem`, then publish
it once the incident is resolved. A draft never reaches the public page. A published
postmortem appears on the incident's page and keeps its first publication date when it
is edited; unpublishing takes it down and keeps the text as a draft. Publishing sends no
mail and no webhook. Saving or deleting a draft leaves the incident's public modification
time unchanged. A withdrawn incident shows no postmortem and refuses edits (`409`). Every save, publish, unpublish and delete is in the audit
log with the text before and after.

## Outbound webhooks

An administrator can configure one HTTPS receiver per page through the
[admin REST API](/reference/api/). Incident writes from either API
queue a delivery on commit, independently of email and `deliver_notifications`.
The event is `incident_created`, `incident_updated`, or `incident_resolved` when an open
incident transitions to resolved. Component-link edits emit `incident_updated`.
Withdrawal cancels pending and failed deliveries for the incident.

### Slack, Discord and Telegram

Give the address of a chat as `url`, and each incident event arrives there as a readable message:

| Service | `url` | Where it comes from |
|---|---|---|
| Slack | `https://hooks.slack.com/services/…` | An [incoming webhook](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/) for the channel |
| Discord | `https://discord.com/api/webhooks/…` | Channel settings, **Integrations**, **Webhooks**, **Copy Webhook URL** |
| Telegram | `https://api.telegram.org/bot<token>/sendMessage?chat_id=<chat id>` | A bot from [BotFather](https://core.telegram.org/bots/features#botfather) that is a member of the chat |

```sh
curl -X PUT https://status.example.com/api/v1/pages/<page-id>/webhook \
  -H "authorization: Bearer <admin-token>" -H "content-type: application/json" \
  -d '{"url":"https://discord.com/api/webhooks/…"}'
```

This replaces the page's existing receiver. The address itself is the credential: keep it private.
A `signing_secret` is not needed, and these services receive no signature headers.

The message has the page, event, incident title, status, impact and the latest update when present.
Long texts are shortened. Text from an incident is shown as it is: a mention such as `@everyone` calls
nobody. Test on a staging page with a sample incident, and check the chat for its creation and
resolution. Retrying after a timeout may produce duplicates.

### Standard JSON receivers

Each POST contains a delivery `id`, an `event`, a `page` with `id`, `name` and `slug`,
and an `incident` snapshot. The snapshot includes the incident ID, page ID
(`organization_id`), name, status, impact, timestamps, linked component IDs and
`incident_updates`. That array contains the timeline entry for this event, or
is empty for a component-link edit. The page and incident objects follow the
[Statuspage incident webhook format](https://support.atlassian.com/statuspage/docs/enable-webhook-notifications/).

Deliveries follow [Standard Webhooks](https://www.standardwebhooks.com/): each POST
carries `webhook-id`, `webhook-timestamp` and `webhook-signature`. `webhook-id` is the
delivery `id` from the body and stays the same across retries, so deduplicate on it.
`webhook-timestamp` is the attempt time in Unix seconds. Verify with a Standard Webhooks
library, for example `new Webhook(secret).verify(rawBody, headers)` from the
[`standardwebhooks`](https://www.npmjs.com/package/standardwebhooks) npm package. It rejects
a bad signature and a timestamp more than five minutes from now.

Use a random `signing_secret` and keep it private. A `whsec_…` secret is used as Standard
Webhooks key material. Any other secret is used as its UTF-8 bytes, so a receiver verifies it
with `whsec_` followed by the base64 of the secret.

To rotate the secret, `PUT` the same `url` with a new `signing_secret`. For the next 24 hours
`webhook-signature` holds two signatures, `v1,<new> v1,<old>`, and either key verifies, so the
receiver can switch keys without losing deliveries. Changing the `url` ends the overlap at once.

The `X-Status-Timestamp`, `X-Status-Signature` and `X-Status-Signature-256` headers have been
removed. Receivers that checked them must switch to `webhook-signature`.

Return a 2xx within five seconds. The sender uses public addresses only and
does not follow redirects. Failed attempts use the notification worker's
maximum attempt count (five by default) and exponential backoff with jitter.
The page's notifications API and admin UI show the delivery state and last
error. Removing or changing the receiver prevents outstanding deliveries to
that configuration on subsequent attempts.
