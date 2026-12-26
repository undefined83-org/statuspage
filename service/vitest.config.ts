import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts', '../core/test/notify.test.ts'],
    testTimeout: 15000,
    hookTimeout: 30000,
    maxWorkers: 2,
    minWorkers: 1,
  },
});
