---
title: CLI
description: "status-admin: tokens, admins, migrations and Kener imports."
sidebar:
  order: 2
---

`status-admin` is the headless admin tool (`core/src/bin/status-admin.ts`). It needs
`DATABASE_URL`. Other commands apply pending migrations first; `migrate status` and
`migrate revert` never do, and `import-kener-history` migrates only after its input
validates and never in a dry run.

| Where | How to run it |
|---|---|
| Checkout | `npm run status-admin -w core -- <command>` |
| Image | `docker run … <image> status-admin <command>` |
| Production pod (no shell) | `kubectl exec <pod> -- node --experimental-strip-types core/src/bin/status-admin.ts <command>` |

Errors print `error: <message>` and exit 1. `status-admin --help` prints the usage.

## `token create`

```text
token create --name <n> --scope <read|admin> [--expires <rfc3339|YYYY-MM-DD>] [--actor <who>]
token create --name <n> --scope read --page <uuid|slug> [--expires …] [--actor <who>]
token create --name <n> --scope incident:write --page <uuid|slug>
             [--reporter-agent-id <id> --reporter-name <name>] [--expires …] [--actor <who>]
```

| Flag | Notes |
|---|---|
| `--name` | Required, non-empty |
| `--scope` | `admin`, `read` or `incident:write` |
| `--page` | Page UUID or slug. Not allowed with `admin`; required with `incident:write` |
| `--reporter-agent-id`, `--reporter-name` | `incident:write` only, both or neither; fixes the attribution of every write |
| `--expires` | RFC3339 instant or a UTC date; default never |
| `--actor` | Who to record in the audit log; default `cli` |

Prints the ident, scope, page and expiry, then the token **once**:

```text
Created token 'sre-local' (ident 8f6639322a2b6430)
  scope:   incident:write
  page:    <page-id>
  expires: never

  TOKEN (shown once — store it now):
  spat_p_…
```

## `token list`, `token revoke`

- `token list [--all]`: ident, scope, name, page, expiry and state; `--all` includes revoked
  and expired tokens.
- `token revoke <ident> [--actor <who>]`: `Revoked token '<ident>'.` or
  `Token '<ident>' was already revoked.`

## `admin grant`, `admin revoke`, `admin list`

- `admin grant <subject>`: lets the OIDC subject use `/admin`; works before their first
  sign-in.
- `admin revoke <subject>`: removes admin and ends live sessions at once.
- `admin list`: subjects, admin flag and email.

## `migrate status`, `migrate revert`

- `migrate status`: applied versions, then
  `this binary embeds up to <N>; revert floor is 5`.
- `migrate revert --to <version>`: runs down migrations above `<version>`, newest first.
  Refuses targets below 5. Stop web and service first. See
  [Database migrations](/operations/database-migrations/).

## `import-monitors`

```text
import-monitors <inventory.json> [--page-slug SLUG] [--page-name NAME]
```

Creates or updates the page, then one component and source per monitor, matched by Kener tag
on re-runs. Always pass `--page-slug` and `--page-name`; the defaults are legacy values.
Also available as the image command `import-monitors`.

## `import-kener-maintenance`

```text
import-kener-maintenance --file <export.json> --page <slug> [--map <tag>=<component>]...
  [--map-file <file>] [--dry-run [--as-of <rfc3339>]] [--actor <who>]
```

Dry run prints the plan and fails if a monitor tag is unmapped. Apply is idempotent and
sends no mail. Contract: `docs/KENER-MAINTENANCE-IMPORT.md`.

## `import-kener-history`

```text
import-kener-history --file <export.ndjson|csv> --page <slug> [--map <tag>=<component>]...
  [--map-file <file>] [--until <rfc3339>] [--dry-run] [--actor <who>]
```

Imports retained Kener observations into the check history; gaps stay gaps. Contract:
`docs/KENER-HISTORY-IMPORT.md`.
