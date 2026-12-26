import { it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { database } from './support.ts';
import { MIGRATING_COMMANDS, migrates_on_start } from '../../core/src/migrate.ts';

const entrypoint = fileURLToPath(new URL('../src/entrypoint.ts', import.meta.url));
async function run(command: string, url: string): Promise<number | null> {
  // MIGRATE_ONLY stops before the child process, so only the start-up step runs.
  const child = spawn(process.execPath, ['--experimental-strip-types', entrypoint, command], {
    env: { PATH: process.env.PATH, DATABASE_URL: url, MIGRATE_ONLY: '1' },
    stdio: 'ignore',
    timeout: 30_000,
  });
  const [code] = await once(child, 'exit');
  return code as number | null;
}
const ledger = async (db: Awaited<ReturnType<typeof database>>['db']) =>
  (await db.query("SELECT to_regclass('_sqlx_migrations') IS NOT NULL AS present")).rows[0].present;

it('only the migrate command migrates on start', () => {
  expect(MIGRATING_COMMANDS).toEqual(['migrate']);
  for (const command of ['web', 'service', 'status-admin', 'import-monitors'])
    expect(migrates_on_start(command), command).toBe(false);
  expect(migrates_on_start('migrate')).toBe(true);
});

// Three sequential cold starts plus database creation and cleanup on shared runners.
it('web and service start without touching the schema; migrate creates it', async () => {
  const { db, close } = await database(false);
  try {
    const url = db.options.connectionString!;
    for (const command of ['web', 'service']) {
      expect(await run(command, url), command).toBe(0);
      expect(await ledger(db), command).toBe(false);
    }
    expect(await run('migrate', url), 'migrate').toBe(0);
    expect(await ledger(db)).toBe(true);
    // The same step installs the pg-boss schema and its queues (status-page#32).
    expect((await db.query("SELECT name FROM pgboss.queue ORDER BY name")).rows.map((r) => r.name))
      .toEqual(['maintenance-sweep', 'maintenance-sweep-dead', 'rate-limits-prune', 'rate-limits-prune-dead']);
  } finally {
    await close();
  }
}, 105_000);
