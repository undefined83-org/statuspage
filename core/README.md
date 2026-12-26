# @status-page/core

The TypeScript port of `db/src` and `status-admin`, based on `origin/ts/skeleton`
(`7fae09b`). Node 22+, native type stripping, and `pg`; no ORM. Existing Rust code
and migration SQL remain unchanged.

```sh
npm ci --prefix core --workspaces=false
npm run check --workspace core
TEST_DATABASE_URL=postgres://status@localhost:5432/status_test npm test --workspace core
DATABASE_URL=postgres://status@localhost:5432/status node --experimental-strip-types core/src/bin/status-admin.ts --help
```

Tests require Postgres **16** and a role allowed to create databases. They create
uniquely named disposable databases and drop them afterwards. CI uses
`postgres:16-alpine`. A manually started pipeline with `CORE_PARITY_ONLY=1` runs
core plus secret detection without building images or running other packages.
Local tests default to `postgres://status@127.0.0.1:55426/postgres` when
`TEST_DATABASE_URL` is unset.

## Imports and contracts for sibling workers

`core/src/index.ts` exports the shared database entry point, domain vocabulary,
migrations, recurrence classes, observation and daily queries, and namespaces:
`api_token`, `admin_identity`, `audit`, `freshness`, `daily`, `maintenance`,
`monitor_import`, `maintenance_import`, and `http_assertion`.

The names follow Rust's snake_case functions and row fields. Enum values are
plain database/JSON strings, with const objects such as
`ComponentStatus.Operational`. UUIDs are strings. Internal timestamps are UTC
`Date` objects; calendar dates are `YYYY-MM-DD` strings. Recurrence durations and
horizons are milliseconds. Daily maps are `Map<UUID, DailyPoint[]>`.

Every domain query takes `Queryable` from `db.ts`, a `pg.Pool` or pinned
`pg.PoolClient`. Use `createPool` and `tx`; nested operations on an existing
transaction use savepoints. Database exceptions retain Postgres SQLSTATE `code`.
`RowNotFound` corresponds to SQLx's missing required row. Domain errors expose
`code`; recurrence codes match Rust's `rrule_*` vocabulary. Migration error
versions are bigint.

`lib.rs` contains vocabulary and migrations; its other code is migration tests.
HTTP page/component/incident CRUD stays with the web worker. Subscription and
notification operations in `notify.rs`, and reconciliation in `reconcile.rs`,
stay with the service worker; those files are deliberately not created here.

## Parity

- Migration SQL is loaded unchanged from `db/migrations` relative to this module,
  independently of the working directory. SHA-384 checksum bytes, SQLx's lock ID,
  `_sqlx_migrations` schema, dirty/missing-version checks, ordering, transaction
  boundaries, and reversible pairs are preserved. The runner adopts existing
  SQLx rows without rewriting them. An old migration set rejects version 5 with
  `VersionMissing`; recovery is roll-forward. Downgrades refuse targets below 5.
  Node always releases its session lock on errors instead of reproducing SQLx's
  early-error lock retention.
- Freshness withholds the timestamp if any active component is unobserved. Daily
  coverage comes from the same trigger-maintained rollups, with explicit gaps,
  99% coverage, worst observed status, and independent maintenance annotations.
- Recurrence uses UTC, ISO Monday anchor weeks, half-open windows, the original
  400-day scan bound and 7-day public horizon, and all Rust error codes.
- Monitor import preserves stable tags, per-monitor transactions, operator notes,
  exact-status body assertions, resolver settings, and registry 401 allowlists.
- Maintenance import preserves dry-run reports, mapping precedence, idempotency,
  never-closed history, atomic page-locked application, drift refusal, audits,
  and a single transactional page notification. It never enqueues mail.
  Kener signed-i64 IDs survive JSON parsing and audit encoding without rounding.
  Import audit timestamps keep the Rust `time` crate's Serde tuple shape.
- API tokens retain the existing token family, random ident/secret sizes, SHA-256
  hashes, constant-time comparison, revocation, expiry and best-effort last use.
  Admin identity preserves profile upserts and session-epoch invalidation.
- Both CLI entry points run with `node --experimental-strip-types`. The combined
  CLI adds `import-monitors` from the separate Rust prober binary. Migration
  status and revert never apply migrations first; other database commands do.

## Remaining representational differences

- JavaScript `Date` has millisecond precision; Rust/time and Postgres retain finer
  fractions. Internal comparisons and CLI timestamp display cannot preserve
  sub-millisecond fractions. RFC3339 leap seconds follow Rust's clamp to the last
  instant of second 59, limited to Date's precision.
- JSON syntax/type diagnostics use Node/TypeScript messages rather than Serde's
  exact prose and line/column formatting. Required fields and integer bounds are
  validated, and domain/RRULE errors keep their codes/messages.
- CLI truncation preserves UTF-8 characters at its byte bound; Rust can panic
  when slicing a long non-ASCII name through a code point. The port prints a
  valid truncated name instead.
