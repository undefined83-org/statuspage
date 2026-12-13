---
title: FAQ
description: "Questions that come up about the status page, with direct answers."
sidebar:
  order: 4
---

These come from the questions recorded in the repository's docs and merge request history.

## Which branch is production?

`ts/service`. `main` holds the retired Rust implementation and is not deployed. Base merge
requests on `ts/service`. See [Overview](/getting-started/overview/).

## Are the Rust crates still deployed?

No. `ts/service` has no Rust code. The retired Rust implementation stays on the `main`
branch for reference. Production and [local Compose](/developer/local-development/) use the
Node image built from `core/`, `service/`, `web/`, `admin/` and `db/migrations/`.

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

In `infra/apps-gitops`, directory `status-page/`, owned by `@devops`. This repository's CI only
builds and pushes the image.
