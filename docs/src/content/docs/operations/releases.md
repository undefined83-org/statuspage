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

## GitHub mirror

GitHub Actions runs **Mirror standalone main** on Mondays at 08:00 UTC.
Use **Actions → Mirror standalone main → Run workflow** for an immediate sync.
The job checks the exact GitLab `main` commit for a successful pipeline and
fast-forwards only GitHub `main`. It skips matching revisions. If the branches
diverge, reconcile their history in GitLab before running the workflow again.

Store a project token for the standalone GitLab repository with Reporter access
and `read_api` and `read_repository` scopes in the GitHub Actions secret
`STANDALONE_READ_TOKEN`. Rotate it before its GitLab expiration date.
The job uses GitHub's temporary token for the push. Changes to workflow files
require a maintainer to publish the tested commit with workflow permission.

## GitLab container builds

The container job uses rootless BuildKit on a runner tagged `ci-k3s-rootless`.
Set this tag to match your runner if you operate your own fork.
Merge requests build the container after tests. Only the default branch pushes
to the project registry under the full commit SHA. Read `containerimage.digest`
from the job's `buildkit-metadata.json` artifact and pin that digest when deploying.
The pipeline does not connect to a running site or change its database.
