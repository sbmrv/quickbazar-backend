# QuickBazaar backend

REST and WebSocket API for QuickBazaar, a hyperlocal quick-commerce marketplace. Buyers order from nearby stores, sellers pack and hand over, and riders deliver, with live tracking, cash on delivery and online payments.

## Stack

- **Node.js** (ESM) with **Express 5**
- **MongoDB** via Mongoose. It must run as a **replica set**, because checkout uses transactions.
- **Redis** for the rider GEO index, rider locations, BullMQ queues and the Socket.IO adapter
- **BullMQ** workers for timeouts, rider assignment and cleanup
- **Socket.IO** for live order status, rider offers and rider tracking
- **Zod** for validation, **pino** for logs, **Vitest** for tests
- **Razorpay** (payments), **Cloudinary** (images, optional), **Nominatim** (geocoding in dev)

## Getting started

Requirements: Node 22 or newer, a MongoDB replica set, and Redis.

```bash
npm install
cp .env.example .env     # then edit the values
npm run check            # verifies MongoDB (replica set) and Redis connectivity
npm run seed             # admin user, service areas, settings, stores and products
npm run dev              # API on http://localhost:4000 with auto-reload
```

On Windows PowerShell use `Copy-Item .env.example .env` instead of `cp`.

The example config points at a local MongoDB replica set named `rs0` on `127.0.0.1:27017` and Redis on `127.0.0.1:6379`. For Atlas, paste your `mongodb+srv://` string into `MONGO_URI`.

### Environment

All variables are validated at startup in `src/config/env.js`; the server exits with a list of problems if any are invalid. See `.env.example` for the full list. The important ones:

| Variable | Notes |
|----------|-------|
| `MONGO_URI`, `REDIS_URL` | Required |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | At least 32 random characters each |
| `DATA_ENCRYPTION_KEY` | 64 hex characters. Replace the all-zero example value outside local development |
| `OTP_PROVIDER` | `console` prints OTPs in the server terminal (development only); `msg91` for SMS |
| `ADMIN_SEED_EMAIL`, `ADMIN_SEED_PASSWORD` | Used by `npm run seed`; change before any shared deployment |
| `RAZORPAY_*` | Optional until online payments are used. Use test keys in development |
| `CLOUDINARY_*` | Optional. Empty means images are stored on local disk in `uploads/` |

Never commit a real `.env`; it is gitignored.

## Scripts

| Command | What it does |
|---------|--------------|
| `npm run dev` | Start with nodemon |
| `npm start` | Start with node |
| `npm run check` | Smoke test MongoDB (replica set) and Redis |
| `npm run seed` | Seed admin, master data, catalog and a test rider |
| `npm run seed:heavy` | Add 10,000 extra products for load testing (run `npm run seed` first) |
| `npm run load:discovery` | Time 50 requests against the discovery endpoint |
| `npm run simulate:rider -- --shipment <id>` | Replay GPS pings for a shipment that already has a rider |
| `npm test` | Run the Vitest suite |
| `npm run lint` | ESLint |
| `npm run format` | Prettier |

Some tests import modules that read the environment, so they need a valid `.env`.

## Project layout

```
src/
  app.js, server.js      Express app, HTTP server, workers and shutdown
  config/                env validation, Mongo, Redis, Razorpay
  middlewares/           auth, roles, validation, rate limits, error handler
  modules/               feature modules (routes, service, model, validation)
  jobs/                  BullMQ workers: seller-accept, payment-hold, assignment, stale-riders
  sockets/               Socket.IO setup, rooms and the emit helper
  seeds/                 seed data
  utils/                 logger, money, geo, crypto, error types
scripts/                 service check, seeding, load and rider simulation
docs/                    workflow diagrams and architecture decision records
```

Main modules: `auth`, `addresses`, `cart`, `checkout`/`orders`, `shipments`, `riders`, `payments`, `ledger`, `sellers`, `stores`, `products`, `categories`, `discovery`, `serviceAreas`, `settings`, `coupons`, `notifications`, `admin`, `audit`.

## API

All routes are under `/api/v1`. Authentication uses httpOnly cookies. Roles are buyer, seller, rider and admin.

| Prefix | Purpose |
|--------|---------|
| `/health` | `/health/live` (process up), `/health/ready` (Mongo, Redis and queues; 503 if any is down) |
| `/auth` | OTP login, admin login, refresh, roles |
| `/discovery`, `/categories`, `/geo` | Browse products and stores, serviceability, geocoding |
| `/addresses`, `/cart`, `/checkout`, `/orders`, `/payments`, `/returns`, `/coupons`, `/wishlist`, `/notifications` | Buyer flow |
| `/seller` | Store, product and shipment management |
| `/rider` | Apply, go online, accept offers, pick up, deliver, earnings |
| `/admin` | Approvals, orders, shipments, riders, ledger, settings, audit |
| `/webhooks/razorpay` | Signed payment webhook (raw body) |

Real-time events use Socket.IO on the same port, authenticated with the same cookie.

## How delivery works

A shipment (one per store in an order) moves through `PLACED → ACCEPTED → PACKING → READY_FOR_PICKUP → PICKED_UP → ARRIVED → DELIVERED`, with rejection, cancellation, failed-delivery and return paths. After the seller accepts, a worker offers the shipment to the nearest online rider (2, 4, then 6 km), who has 25 seconds to accept. The rider picks up with the seller's code and delivers with the buyer's OTP, collecting cash on COD orders. Riders stream GPS over a socket for live tracking.

Diagrams are in [docs/DELIVERY_WORKFLOW.md](docs/DELIVERY_WORKFLOW.md).

## Documentation

- [docs/DELIVERY_WORKFLOW.md](docs/DELIVERY_WORKFLOW.md): system, state machine, assignment and failure-recovery diagrams
- [docs/adr/](docs/adr/README.md): architecture decision records
- [DELIVERY_PLAN.md](DELIVERY_PLAN.md): plan to make delivery reliable, with logging and failure handling
- [SECURITY_TODO.md](SECURITY_TODO.md): security work still to do

## Known gaps

This is work in progress. The delivery plan lists the money-handling bugs to fix first, and the security list covers rate limiting, webhook handling and production config checks. Review both before deploying.

## Delivery regression tests

Start Docker Desktop, then double-click `test-delivery.cmd` (or run `npm run test:delivery`). It starts throwaway MongoDB and Redis containers on ports 27018 and 6390, runs the end-to-end scenarios in `tests/delivery/`, and removes the containers. The first run downloads the `mongo:7` and `redis:7-alpine` images.

Checkout, sockets, push and the real Razorpay API are not covered. When delivery behaviour changes, add or update a scenario in the same commit.
