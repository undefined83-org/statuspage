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

## Public releases and GitHub mirror

Public releases are published as sanitized source snapshots on GitHub:

1. Add `release-notes/vX.Y.Z.md` for the release.
2. Push a protected semantic version tag `vX.Y.Z`.
3. The export job copies only the files listed in `.github-mirror/manifest`,
   applies `.github-mirror/overlay/`, and blocks the build on any match against
   `.github-mirror/deny.txt` or secret scanning.
4. The publish job pushes that sanitized tree to GitHub as one release commit
   and annotated tag (`vX.Y.Z`), without copying internal Git history.
5. GitHub Actions (`.github/workflows/release.yml`) builds the container image
   from the public tree, pushes it to `ghcr.io`, and creates the GitHub Release
   with checksums and `release-notes/vX.Y.Z.md`.

## Container builds

The container build uses rootless BuildKit. Set the runner tag to match your
environment if you operate your own CI pipeline. Merge requests validate the
container build after tests; default-branch pipelines publish the image digest
for deployment pinning without connecting to a running site or database.
