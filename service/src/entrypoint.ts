import { createPool } from '../../core/src/db.ts';
import { run_migrations, migrates_on_start } from '../../core/src/migrate.ts';
import { supervise } from './supervise.ts';
import { installJobs } from './jobs.ts';
import { fileURLToPath } from 'node:url';
const [command = 'web', ...args] = process.argv.slice(2);
const known = ['web', 'service', 'migrate', 'status-admin', 'import-monitors'];
if (!known.includes(command)) {
  console.error(`unknown command: ${command}; expected ${known.join(', ')}`);
  process.exitCode = 2;
} else {
  // Only the deploy step (`migrate`, the init container) changes the schema.
  // web and service never migrate on start: their readiness stays 503 until the
  // schema is current. Administrative commands own their own migration semantics.
  if (migrates_on_start(command)) {
    // Index builds and backfills may run long: no statement cap here.
    const pool = createPool(undefined, { statementTimeoutMs: 0 });
    try {
      await run_migrations(pool);
    } finally {
      await pool.end();
    }
    // The pg-boss schema and queues, after the app schema (status-page#32).
    await installJobs(process.env.DATABASE_URL!);
  }
  if (command !== 'migrate' && process.env.MIGRATE_ONLY !== '1') {
    const target =
      command === 'service'
        ? './main.ts'
        : command === 'status-admin'
          ? '../../core/src/bin/status-admin.ts'
          : command === 'import-monitors'
            ? '../../core/src/bin/import-monitors.ts'
            : '../../web/build/index-http.js';
    process.exitCode = await supervise(
      process.execPath,
      [
        '--experimental-strip-types',
        fileURLToPath(new URL(target, import.meta.url)),
        ...args,
      ],
      process.env,
      40000,
      command === 'status-admin' || command === 'import-monitors',
    );
  }
}
