import { describe, it, expect } from 'vitest';
import { readdir } from 'node:fs/promises';
import { database } from './database.ts';
import { run_migrations, latest_version, schema_pending, MIGRATIONS_DIR } from '../src/migrate.ts';

const fresh = database(false);
describe.sequential('schema_pending (real Postgres)', () => {
  it('latest_version is the newest up-migration file', async () => {
    const ups = (await readdir(MIGRATIONS_DIR)).filter(f => /^\d+_.*\.sql$/.test(f) && !f.endsWith('.down.sql'));
    expect(await latest_version()).toBe(BigInt(Math.max(...ups.map(f => Number(f.split('_')[0])))));
  });
  it('is pending without a ledger, current after migrating, and pending when behind or dirty', async () => {
    const latest = (await latest_version())!;
    expect(await schema_pending(fresh.pool, latest)).toBe(true);
    await run_migrations(fresh.pool);
    expect(await schema_pending(fresh.pool, latest)).toBe(false);
    // A schema ahead of this build (a newer release migrated first) is not behind.
    expect(await schema_pending(fresh.pool, latest - 1n)).toBe(false);
    expect(await schema_pending(fresh.pool, latest + 1n)).toBe(true);
    expect(await schema_pending(fresh.pool, null)).toBe(false);
    await fresh.pool.query(`INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time)
      VALUES (999999, 'broken', false, '\\x00', 0)`);
    expect(await schema_pending(fresh.pool, latest)).toBe(true);
  });
});
