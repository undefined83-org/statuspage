import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import { readdirSync } from 'node:fs';

// The build ships with db/migrations; /readyz compares the database against the
// newest up-migration known at build time (status-page#47).
const latestMigration = readdirSync(new URL('../db/migrations/', import.meta.url))
  .filter((name) => /^\d+_.*\.sql$/.test(name) && !name.endsWith('.down.sql'))
  .map((name) => BigInt(/^\d+/.exec(name)![0]))
  .reduce((max, v) => (v > max ? v : max), 0n);

export default defineConfig({
  plugins: [sveltekit()],
  define: { __STATUS_PAGE_LATEST_MIGRATION__: JSON.stringify(latestMigration.toString()) },
  ssr: { noExternal: ['@status-page/core'] },
  test: {
    // SCOPED TO tests/. Vitest's default include is
    // `**/*.{test,spec}.?(c|m)[jt]s?(x)`, which also matches the Playwright
    // specs under e2e/ -- and importing `@playwright/test` inside a vitest
    // worker throws "Playwright Test did not expect test.describe() to be
    // called here".
    //
    // The failure is loud in CI and nearly silent locally: vitest still runs
    // and reports the unit tests it did collect, so `npm test` prints
    // `Tests 20 passed (20)` and exits 1. I read that line and not the exit
    // code, and shipped it.
    include: ['tests/**/*.{test,spec}.ts'],
    // The CI pod shares a busy cluster with its PostgreSQL service: with one
    // worker per core, hooks timed out at 10 s waiting for connections
    // (status-page#42, #58). Timeouts as in service/vitest.config.ts.
    testTimeout: 15000,
    hookTimeout: 30000,
    maxWorkers: 3,
    minWorkers: 1,
  },
});
