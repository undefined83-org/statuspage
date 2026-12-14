---
title: Releases
description: "Build a standalone release and prepare for rollback."
sidebar:
  order: 3
---

## Build

Choose a tested commit on `main`. Record its revision with `git rev-parse HEAD`.
Build from the repository root with `docker build -t statuspage:$(git rev-parse --short HEAD) .`.
Use the same image for the web process and the background service.

## Promote

Back up PostgreSQL and record the current image and configuration before deploying.
Run the migrations for the release. Check `/readyz` and the configured status page
after starting the new web and service processes.

## Roll back

Check schema compatibility before switching both processes to the previous image.
Review the down migrations for data loss before making any schema changes.
Keep the database volume and backup intact. Verify readiness and incident history.
