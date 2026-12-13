import { defineConfig } from 'vitest/config';
// Same limits as service/: the real-Postgres suites run on shared CI pods, where a
// sub-second local test can take several seconds.
export default defineConfig({
  test: {
    testTimeout: 15000,
    hookTimeout: 30000,
  },
});
