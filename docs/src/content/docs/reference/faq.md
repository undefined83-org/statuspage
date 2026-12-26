---
title: FAQ
description: "Questions that come up about the status page, with direct answers."
sidebar:
  order: 4
---

## Which branch should I use?

Use `main`. The [local Compose setup](/developer/local-development/) builds a Node image from source.

## Why don't subscribers get email?

Public subscription is switched off (`STATUS_PAGE_PUBLIC_SUBSCRIBE` unset) and the service
runs mail in test mode until a production sender is chosen. See
[Email notifications](/features/email-notifications/).

## Does a maintenance window mark its components as under maintenance?

Yes, while a public window is in progress, unless a probe reports something worse or an
[override](/using/override-a-component-status/) is set. See
[Scheduled maintenance](/features/maintenance/).

## Does posting an incident change the component colour?

No. Component status comes from probes or an override; incidents are the words next to it.

## A new component shows as unknown, or as degraded in the JSON API. Why?

It has not been checked yet, so its status is `unknown`. The page shows it as unknown; the
Statuspage-compatible API has no unknown state and reports `degraded_performance`, so it
never looks healthy by accident. It changes after its first check.

## Why did the Contabo component turn degraded?

Contabo's page lists an interruption in our region updated in the last 24 hours, or a
maintenance running there, or the page layout changed (`reason: "unrecognised status page"`).
See [HTTP assertions](/features/http-assertions/#contabo_status_page).

## Can I roll the database back to any version?

To any version from 5 up, with web and service stopped, using
`status-admin migrate revert --to <N>`. Some down migrations refuse while data depends on
them. See [Database migrations](/operations/database-migrations/).

## How does an agent get write access to incidents?

An operator mints an `incident:write` token bound to one page. It cannot reach the admin API.
See [Post incidents from an agent](/using/post-incidents-from-an-agent/).

## Where is the deployment configured?

In your deployment manifests (Kubernetes, Docker Compose, or another orchestrator). This repository's CI only
builds and publishes the image.
