import { defineConfig } from 'vitest/config';

/** End-to-end delivery scenarios. They need MongoDB and Redis, so `npm test` does not run them. */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/delivery/**/*.scenario.js'],
    setupFiles: ['tests/delivery/setup.js'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
