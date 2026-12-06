# Security TODO

Items to address later, ordered by priority. Found during an initial read of the codebase (config, app/server setup, payments, auth middleware, rate limiting). Not yet verified by tests; the order, checkout, assignment, ledger and socket code has not been reviewed.

## High priority

- [ ] **Rate-limit OTP and auth endpoints properly.**
  - Add strict per-phone and per-IP limits on OTP send and verify to prevent SMS abuse and brute force.
  - Confirm where `authRateLimit` and `publicReadLimit` (`src/middlewares/rateLimit.js`) are actually applied.
  - Move the limiter store to Redis (`rate-limit-redis`) so limits hold across multiple instances.
- [ ] **Make payment capture atomic.** `capturePayment` (`src/modules/payments/service.js`) updates `Payment`, `Order` and each `Shipment` separately. A crash midway leaves a captured payment with an unpaid order. Wrap in a Mongo transaction (the replica set already supports them).
- [ ] **Fix webhook dedup ordering.** `handleWebhook` records the event ID before processing. If processing throws, Razorpay's retry is dropped as a duplicate and the payment is never applied. Record the event only after success, or delete the record on failure.
- [ ] **Guard `failPayment` against stale events.** A late `payment.failed` for an earlier attempt could cancel an order that was later paid by a retry. Check the payment ID or attempt before cancelling.
- [ ] **Never fabricate refunds.** `refundIfPaid` records a `local_<timestamp>` refund as `processed` when there is no Razorpay client. Fail hard when `NODE_ENV=production` instead.

## Medium priority

- [ ] **Production guards in env validation** (`src/config/env.js`). In production, reject:
  - the all-zero `DATA_ENCRYPTION_KEY`,
  - the default `ADMIN_SEED_PASSWORD`,
  - `OTP_PROVIDER=console` (it logs OTPs),
  - missing Razorpay secrets when online payments are enabled.
- [ ] **Harden shutdown and crash handling** (`src/server.js`).
  - Close the BullMQ workers and queues on shutdown.
  - Add a shutdown timeout and close idle and keep-alive connections.
  - Add `unhandledRejection` and `uncaughtException` handlers that log and exit.
- [ ] **Stop serving uploads from local disk in production.** `/uploads` is static and not shared across instances. Require Cloudinary (or object storage) in production, validate file type and size in `multer`, and serve with `X-Content-Type-Options: nosniff`.
- [ ] **Review the CSP and CORS setup** (`src/app.js`).
  - Drop CSP entries for Razorpay and OpenStreetMap if the API serves no pages.
  - Switch CORS to an origin allowlist before adding admin or seller apps on other domains.
- [ ] **Audit token and cookie handling.**
  - Check `cookies.js` and `tokens.js` for `httpOnly`, `secure`, `sameSite` and path flags.
  - Add refresh-token rotation and reuse detection, and revoke on logout and password change.
  - Add CSRF protection if `sameSite` is not `strict`, since auth is cookie-based.
- [ ] **Authorization review of every route.** Check object-level ownership (buyer, seller, rider, admin) on orders, shipments, addresses, and store and product edits. The payments code does this correctly (`buyerId` is checked); verify the other modules do the same.
- [ ] **Socket.IO auth.** Verify connections authenticate with the same cookie and role checks, and that rooms (rider, seller, order) cannot be joined by other users.

## Hygiene

- [ ] **Add integration tests for the money and order paths** with `supertest` (already installed): checkout, payment verify, webhook replay, refund, order state transitions, and role access.
- [ ] **Run `npm audit`** and add Dependabot or Renovate. Several dependencies are on very new major versions.
- [ ] **Add CI** that runs lint, tests and `npm audit`, plus secret scanning (for example gitleaks).
- [ ] **Log redaction.** Configure pino to redact cookies, authorization headers, OTPs, phone numbers and payment fields.
- [ ] **Pin the Node version** with `engines` in `package.json` and add a Dockerfile that runs as a non-root user.
- [ ] **Move the dynamic `import()` out of the webhook handler** (`src/app.js:49`) to a top-level import.
- [ ] **Rotate secrets** (JWT, encryption key, Razorpay, Cloudinary) before the first production deploy, and document the rotation process. `DATA_ENCRYPTION_KEY` needs a key-versioning plan.
