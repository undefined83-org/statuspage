import { defineConfig, devices } from '@playwright/test';

/**
 * Browser acceptance for the migrated public page.
 *
 * NO `webServer` BLOCK ON PURPOSE. The workload under test is two processes
 * behind Rust — and in CI it is the release image running under its own
 * launcher. Playwright starting a bare `node build/index.js` would be a third
 * arrangement that exists nowhere else, and passing against it would say
 * nothing about what ships. The stack is stood up outside; this points at it.
 *
 * `PUBLIC_BASE_URL` is required rather than defaulted. A default silently
 * points the suite at whatever is listening on some conventional port, which
 * is how a green run against the wrong server happens.
 */
const baseURL = process.env.PUBLIC_BASE_URL;
if (!baseURL) {
  throw new Error(
    'PUBLIC_BASE_URL is required — the suite runs against an externally started stack, ' +
      'and defaulting it risks grading a server nobody meant to test.',
  );
}

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  outputDir: 'test-results',
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ],
});
