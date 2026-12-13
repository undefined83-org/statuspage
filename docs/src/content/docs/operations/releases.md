---
title: Releases
description: "How images are built, promoted and rolled back, and who does each step."
sidebar:
  order: 3
---

There are no version numbers: a release is **an image digest** built from a commit on
`ts/service`.

## Build

Every pipeline on a merge request, on `ts/service` (and other `ts/` branches) and on tags
runs the test jobs (`core`, `service`, `web-api`, `docs`), then `build:image` builds
the Dockerfile with BuildKit (rootless) and pushes `:<commit-sha>`, with
`BUILD_SHA=<commit-sha>` baked into the image label. `trivy:image:release` scans that digest
and `public:browser` runs the image's own `migrate`, `web` and `service` commands and the
browser suite against it. A merge request that touches only `docs/` runs `docs` and secret
detection, not the image jobs.

## Promote

1. The merge request is reviewed and merged into `ts/service`.
2. The `promote` job on the `ts/service` pipeline publishes the release evidence: the commit
   and its scanned image digest.
3. The Status Page promotion schedule in `infra/apps-gitops` (every 10 minutes,
   apps-gitops#368) pins that digest for both Deployments and their `migrate` init containers
   (`status-page/web.yaml`, `status-page/service.yaml`) in a `status-page: promote <commit>`
   commit with a `Promotion-Source` trailer. It never moves the pin to an older commit.
4. Flux applies; the init containers migrate, then web and service start. They never migrate themselves and stay unready (`503 schema behind`) until the schema is current.
5. Verify: `/readyz` is `ready`, the page renders, the page's freshness is current, and the
   changed behaviour works on the live page.

## Roll back

Roll back by merging a revert into `ts/service`: the schedule promotes the new build like
any release. A previous digest pinned by hand in `infra/apps-gitops` lasts only until the
next scheduled run promotes the newest release again, so `@devops` pauses the Status Page
promotion schedule first and resumes it once `ts/service` holds the fix. If the release added a migration, decide first:

- **Roll forward** (preferred): fix and release a newer image; the database keeps its data.
- **Revert the schema**: with web and service stopped, run
  `status-admin migrate revert --to <previous-version>` from the new image, then pin the old
  digest. Migrations 1–5 cannot be reverted; some down migrations refuse while data depends
  on them (for example 0013 while an incident is withdrawn). See
  [Database migrations](/operations/database-migrations/).

| Step | Done by |
|---|---|
| Tests, image build, push, scan, image acceptance | GitLab CI on the merge request and on `ts/service` |
| Review and merge | Product owner (full-stack) and reviewer |
| Digest pin, rollout | The apps-gitops promotion schedule, applied by Flux |
| Post-rollout verification | Product owner |
| Schema revert, if needed | Operator, with `status-admin` in a pod |
