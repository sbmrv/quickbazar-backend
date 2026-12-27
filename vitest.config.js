import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.js'],
    // Placeholders so modules that read the environment load without a .env file (for example in CI).
    // Unit tests never connect to anything.
    env: {
      MONGO_URI: 'mongodb://127.0.0.1:1/unit_test',
      REDIS_URL: 'redis://127.0.0.1:1',
      JWT_ACCESS_SECRET: 'a'.repeat(64),
      JWT_REFRESH_SECRET: 'b'.repeat(64),
      DATA_ENCRYPTION_KEY: 'c'.repeat(64),
      ADMIN_SEED_PASSWORD: 'unit-test-password',
    },
  },
});
