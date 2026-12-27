// Runs before the app is imported, so it decides which databases the scenarios touch.
// The defaults are the throwaway containers in docker-compose.test.yml.
const mongo = process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27018/qb_delivery_test?replicaSet=rs0&directConnection=true';
const redis = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6390';

// The suite wipes both, so refuse anything that is not clearly a test database.
if (!new URL(mongo).pathname.includes('test')) throw new Error('TEST_MONGO_URI must name a database containing "test".');

Object.assign(process.env, {
  NODE_ENV: 'test',
  // Quiet by default so the result is readable; set LOG_LEVEL=debug to investigate a failure.
  LOG_LEVEL: process.env.LOG_LEVEL || 'silent',
  MONGO_URI: mongo,
  REDIS_URL: redis,
  JWT_ACCESS_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
  DATA_ENCRYPTION_KEY: 'c'.repeat(64),
  ADMIN_SEED_PASSWORD: 'scenario-only-password',
  METRICS_TOKEN: 'scenario-metrics-token',
  PAYMENT_HOLD_MINUTES: '15',
  // Set to blank so a local .env can never send a scenario to the real payment gateway.
  RAZORPAY_KEY_ID: '',
  RAZORPAY_KEY_SECRET: '',
  RAZORPAY_WEBHOOK_SECRET: '',
});
