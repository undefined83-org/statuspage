import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { withClient, tx, type Queryable } from './db.ts';

export const REVERT_FLOOR = 5;
export const MIGRATIONS_DIR = fileURLToPath(new URL('../../db/migrations/', import.meta.url));
export interface Migration {
  version: bigint; description: string; sql: string; checksum: Buffer;
  direction: 'up' | 'down'; no_tx: boolean;
}
export class MigrateError extends Error {
  readonly code: string;
  readonly version: bigint;
  constructor(code: string, version: bigint, cause?: unknown) {
    const messages: Record<string, string> = {
      VersionMissing: `migration ${version} was previously applied but is missing in the resolved migrations`,
      VersionMismatch: `migration ${version} was previously applied but has been modified`,
      Dirty: `migration ${version} is partially applied; fix and remove row from \`_sqlx_migrations\` table`,
      ExecuteMigration: `while executing migration ${version}`,
      BelowFloor: `cannot revert to version ${version}: migrations at or below ${REVERT_FLOOR} have no down migration`,
    };
    super(messages[code] ?? code, { cause });
    this.name = 'MigrateError'; this.code = code; this.version = version;
  }
}
export { MigrateError as RevertError };
export async function load_migrations(directory = MIGRATIONS_DIR): Promise<Migration[]> {
  const out: Migration[] = [];
  for (const name of await readdir(directory)) {
    const match = /^([+-]?\d+)_(.*?)(\.up|\.down)?\.sql$/.exec(name);
    if (!match) continue;
    const sql = await readFile(path.join(directory, name), 'utf8');
    out.push({ version: BigInt(match[1]), description: match[2].replaceAll('_', ' '), sql,
      direction: match[3] === '.down' ? 'down' : 'up',
      checksum: createHash('sha384').update(sql).digest(), no_tx: sql.startsWith('-- no-transaction') });
  }
  return out.sort((a, b) => a.version < b.version ? -1 : a.version > b.version ? 1 : 0);
}
/** Statements of a `-- no-transaction` file: split at a semicolon that ends a line, comments dropped. */
export function statements(sql: string): string[] {
  return sql.split(/;\s*$/m).map(s => s.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean);
}
const NO_TX_LOCK_TIMEOUT = '5s';
/**
 * Postgres runs a multi-statement query as one implicit transaction, where CREATE INDEX
 * CONCURRENTLY is refused, so a `-- no-transaction` file runs one statement at a time.
 * A failed concurrent build leaves an INVALID index that IF NOT EXISTS would keep; it is
 * dropped and built again (safe-migrations rule 2).
 */
async function run_outside_transaction(conn: Queryable, sql: string): Promise<void> {
  await conn.query(`SET lock_timeout = '${NO_TX_LOCK_TIMEOUT}'`);
  try {
    for (const statement of statements(sql)) {
      const built = /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+(\w+)/i.exec(statement);
      if (built) {
        const { rows } = await conn.query(`SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
          WHERE c.relname = $1 AND c.relnamespace = current_schema()::regnamespace AND NOT i.indisvalid`, [built[1]]);
        if (rows.length) await conn.query(`DROP INDEX CONCURRENTLY IF EXISTS ${built[1]}`);
      }
      await conn.query(statement);
    }
  } finally {
    await conn.query('RESET lock_timeout');
  }
}
// This is SQLx's Postgres lock ID, so Rust and Node boot cannot race each other.
export function migration_lock_id(database: string): bigint {
  let crc = 0xffffffff;
  for (const byte of Buffer.from(database)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return 0x3d32ad9en * BigInt((crc ^ 0xffffffff) >>> 0);
}
async function migrate(db: Queryable, migrations: Migration[], target?: bigint): Promise<void> {
  await withClient(db, async client => {
    const { rows: [database] } = await client.query('SELECT current_database() AS name');
    const lock = migration_lock_id(database.name).toString();
    await client.query('SELECT pg_advisory_lock($1)', [lock]);
    try {
      await client.query(`CREATE TABLE IF NOT EXISTS _sqlx_migrations (
        version BIGINT PRIMARY KEY, description TEXT NOT NULL,
        installed_on TIMESTAMPTZ NOT NULL DEFAULT now(), success BOOLEAN NOT NULL,
        checksum BYTEA NOT NULL, execution_time BIGINT NOT NULL)`);
      const { rows: dirty } = await client.query('SELECT version FROM _sqlx_migrations WHERE success = false ORDER BY version LIMIT 1');
      if (dirty.length) throw new MigrateError('Dirty', BigInt(dirty[0].version));
      const { rows } = await client.query('SELECT version, checksum FROM _sqlx_migrations ORDER BY version');
      const applied = new Map<bigint, Buffer>(rows.map(r => [BigInt(r.version), r.checksum]));
      // Validate every previously applied version before executing any new SQL.
      for (const version of applied.keys()) {
        if (!migrations.some(m => m.version === version)) throw new MigrateError('VersionMissing', version);
      }
      const selected = target === undefined ? migrations.filter(m => m.direction === 'up')
        : [...migrations].reverse().filter(m => m.direction === 'down' && m.version > target && applied.has(m.version));
      for (const migration of selected) {
        const { version, sql } = migration;
        if (target === undefined && applied.has(version)) {
          if (!migration.checksum.equals(applied.get(version)!)) throw new MigrateError('VersionMismatch', version);
          continue;
        }
        const began = process.hrtime.bigint();
        const execute = async (conn: Queryable) => {
          try {
            if (migration.no_tx) await run_outside_transaction(conn, sql); else await conn.query(sql);
          } catch (cause) { throw new MigrateError('ExecuteMigration', version, cause); }
          if (target !== undefined) await conn.query('DELETE FROM _sqlx_migrations WHERE version = $1', [version.toString()]);
          else await conn.query(`INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time)
            VALUES ($1, $2, TRUE, $3, -1)`, [version.toString(), migration.description, migration.checksum]);
        };
        if (migration.no_tx) await execute(client); else await tx(client, execute);
        if (target === undefined) await client.query('UPDATE _sqlx_migrations SET execution_time = $1 WHERE version = $2',
          [(process.hrtime.bigint() - began).toString(), version.toString()]);
      }
    } finally {
      // Unlike SQLx's early-error path, return an unlocked session to the pool.
      await client.query('SELECT pg_advisory_unlock($1)', [lock]);
    }
  });
}
export async function run_migrations(db: Queryable, directory = MIGRATIONS_DIR): Promise<void> {
  await migrate(db, await load_migrations(directory));
}
export async function revert_migrations(db: Queryable, target: number | bigint, directory = MIGRATIONS_DIR): Promise<void> {
  const version = BigInt(target);
  if (version < BigInt(REVERT_FLOOR)) throw new MigrateError('BelowFloor', version);
  await migrate(db, await load_migrations(directory), version);
}
// Only the `migrate` command changes the schema; web and service start without it.
export const MIGRATING_COMMANDS: readonly string[] = ['migrate'];
export const migrates_on_start = (command: string): boolean => MIGRATING_COMMANDS.includes(command);
/** Newest up-migration version shipped with this build, or null when there is none. */
export async function latest_version(directory = MIGRATIONS_DIR): Promise<bigint | null> {
  const ups = (await load_migrations(directory)).filter(m => m.direction === 'up');
  return ups.length ? ups[ups.length - 1].version : null;
}
/**
 * True while the database lacks a migration this build ships: no ledger, a failed
 * (dirty) row, or a highest successful version below `latest`. A schema ahead of
 * the build (a newer release already migrated) is not behind.
 */
export async function schema_pending(db: Queryable, latest: bigint | null): Promise<boolean> {
  if (latest === null) return false;
  try {
    const { rows: [row] } = await db.query(`SELECT max(version) FILTER (WHERE success) AS version,
      coalesce(bool_or(NOT success), false) AS dirty FROM _sqlx_migrations`);
    return row.dirty || row.version === null || BigInt(row.version) < latest;
  } catch (error) {
    if ((error as { code?: string }).code === '42P01') return true;
    throw error;
  }
}
export const runMigrations = run_migrations;
export const revertMigrations = revert_migrations;
