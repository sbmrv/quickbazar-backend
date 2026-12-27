# Delivery system: reliability and logging plan

Goal: every shipment ends in a known final state, money is always correct, nothing gets stuck without someone being told, and any incident can be reconstructed from logs.

This plan builds on what exists (`riders`, `shipments`, `jobs/assignment.js`, ledger, payments, sockets) and on the fixes in commit `72f87db`. Sizes: S ≈ under 1 day, M ≈ 1–3 days, L ≈ 3+ days.

## Design principles

1. **Every side effect is idempotent and re-runnable.** Ledger posts, refunds, notifications and queue enqueues can run twice or not at all without harm.
2. **A watchdog repairs what a crash left behind.** We cannot make every step atomic across Mongo, Redis, BullMQ and Razorpay, so a sweeper finds anything stuck and finishes or escalates it.
3. **Conditional writes over read-then-save.** State changes use compare-and-set (`updateOne({ _id, status: from })`), as the rider claim already does.
4. **Failures are first-class states.** A failed delivery, an unassigned shipment or a rider who vanished each have a defined path to a final state, a money outcome and a log entry.
5. **Nothing silent.** No `.catch(() => {})` on a step that matters. Failures are logged, counted and retried.

## Phase 0: Correctness and money bugs (do first)

Found while reading the code. These lose or misplace money, so they come before new features.

| # | Problem | Where | Fix | Size |
|---|---------|-------|-----|------|
| 0.1 | Cancelling or rejecting **one** shipment of a multi-shipment order refunds the **whole** order (`refundIfPaid` is called without an amount). | `shipments/service.js`, `payments/service.js` | Refund only that shipment's share (items + delivery fee + proportional handling/discount). Store the per-shipment refundable amount at order time. | M |
| 0.2 | `DELIVERY_FAILED` never refunds an online payment, and never restocks. | `transitionShipment` | Define the policy (see Open questions), then refund or retain accordingly and restock only if goods return sealed. | M |
| 0.3 | A late `payment.captured` webhook on an order already cancelled or expired sets the order to `PLACED`/`paid` while its shipments stay cancelled. Money taken, nothing delivered. | `capturePayment` | If the order is `CANCELLED`/`expired`, mark the payment `captured_late` and auto-refund. Log it as a money event. | S |
| 0.4 | Ledger posting errors are swallowed (`.catch(() => {})`). A delivered shipment can have no seller, commission or rider entries, and nobody knows. | `transitionShipment` | Stop swallowing. Log `LEDGER_FAILED`, and add a reconciler (Phase 2) that posts missing entries. | S |
| 0.5 | `cashInHandPaise` is incremented outside the idempotent `once()`. A retry double-counts cash. `recordRemittance` is a read-modify-write on the same field. | `ledger/service.js` | Increment only when the ledger row was actually inserted. Make remittance a conditional `$inc` with a `cashInHandPaise >= amount` filter. | S |
| 0.6 | `deriveOrderStatus` has no terminal state for mixed outcomes (one delivered, one failed). The order stays `IN_PROGRESS` forever. | `shipments/machine.js`, `orders/model.js` | Add `PARTIALLY_DELIVERED` and `DELIVERY_FAILED`/`FAILED` order states. | S |
| 0.7 | Two concurrent calls to `deliver` (or any transition) can both pass the state check. | `transitionShipment` | Make the status write a compare-and-set on the previous status, and return the current state when the request is a harmless retry. | M |
| 0.8 | `manualAssign`, rider approve and suspend, and remittances are not written to the audit log. | `riders/service.js`, `admin/routes.js` | Call `writeAudit` on each. | S |

Acceptance: a regression test per row (see Phase 6), and the ledger always balances: for every `DELIVERED` shipment there are exactly the expected entries.

### Phase 0 status (branch `udit-fix`)

| # | Status | Notes |
|---|--------|-------|
| 0.1 | Done | Each shipment is refunded only its share. Shares add up to the exact amount paid (`payments/split.js`). Refunds are reserved with one conditional write that also caps the total at the amount paid, then sent to Razorpay (`payments/refunds.js`). A failed refund is marked `failed` and retried by the new reconcile job. The refund fallback no longer invents a refund in production. |
| 0.2 | Done | A failed delivery refunds the buyer that shipment's full share, delivery fee included. The reconcile job covers a refund that never ran. Stock stays reserved until the seller confirms the goods are back (`POST /seller/shipments/:id/goods-returned`), then it is restocked once. COD failures move no money. |
| 0.3 | Done | The first capture is claimed atomically. A capture on a cancelled order is recorded as `payment.captured_late` and refunded in full. |
| 0.4 | Done | Failures in the ledger, refund and queue steps after a transition are logged, not swallowed. A reconcile job (every 5 minutes) posts any delivery ledger that is missing and retries failed refunds. |
| 0.5 | Done | COD cash is counted in the same transaction as its ledger row, once per shipment. Remittances use one conditional write, validate the amount, and commit with their ledger and record. |
| 0.6 | Done | New order states `PARTIALLY_DELIVERED`, `FAILED` and `RETURNED`. Orders no longer stay `IN_PROGRESS` after every shipment has settled. |
| 0.7 | Done | A status change is one conditional write on the previous status. A racing request gets 409 and none of the follow-up steps run twice. Rider steps that repeat are no-ops. |
| 0.8 | Done | Audit entries for manual rider assignment, rider approve/suspend, COD remittances, admin refunds, and payout batches and payments. |

Also fixed while doing this:
- **The rider API returned the delivery OTP and pickup code.** Rider responses now use a view without them (`toShipmentView(..., 'rider')`), so a rider can no longer read the OTP from the API and skip the customer.
- **Seller payouts were under-paid.** `createPayoutBatch` subtracted paid payouts a second time even though the ledger balance already excludes them. It now holds back only payouts still pending or approved.

Refund, ledger and remittance transactions are covered by the scenario suite against a real replica set. Razorpay itself is faked there and still needs a test-key run.

### Phase 1 and 2.1 status (branch `udit-fix`)

| # | Status | Notes |
|---|--------|-------|
| 1.1 | Done | `DeliveryEvent` model, `recordEvent` (never throws, secrets scrubbed), admin endpoints `GET /admin/shipments/:id/events` and `GET /admin/delivery-events`. Events cover transitions, assignment, rider claim and release, handover-code failures, COD, ledger, refunds, late capture, reconcile, watchdog and ops actions. Money events never expire. `RIDER_OFFLINE_MIDTRIP` and `LOCATION_REJECTED` are not built. |
| 1.3 | Partly done | `GET /metrics` (needs `METRICS_TOKEN`): open and unassigned shipments, riders by availability, failures in the last hour, queue depths. Alerts go to the log through `reportError` and to the `admin:ops` socket room. **Waiting on you:** alert channel and log stack. Timing metrics are not built. |
| 1.2 | Done | `X-Request-Id` on every response, one access-log line per request (route pattern only, no query strings), log redaction for OTPs, codes, tokens, auth headers and phones. The request id and user id are attached to every log line and event. morgan removed. |
| 1.4 | Done | `GET /health/live` answers while the process is up. `GET /health/ready` (also `GET /health`) checks Mongo, Redis, each queue's connection and worker, with a 2 second limit per check, and returns 503 if any is down. The load balancer still has to be pointed at `/health/ready`. |
| 2.1 | Done | All queues retry 5 times with exponential backoff. Workers log failures, record `JOB_FAILED` after the last retry and `JOB_STALLED` on stalls, and have an `error` listener. |

### Phase 2 to 6 status (branch `udit-fix`)

| Item | Status | Notes |
|------|--------|-------|
| 2.2 Watchdog | Mostly done | Runs every minute, thresholds in the `watchdog` setting. Rejects silent sellers, closes unpaid orders and restarts lost rider searches. Anything older than 24 hours is only flagged. Late pickup, late delivery and unanswered door raise one alert each; it does **not** unassign or fail them by itself. |
| 2.3 Reconcilers | Partly done | Ledger posts, failed refunds and missing cancellation refunds (last 7 days). Restock and notification reconcilers are not built: there is no record of what already ran. |
| 2.4 Redis loss | Partly done | The watchdog recovers lost jobs. Persistence and failover are a deployment choice. |
| 3 Failure flows | Started | Rider can `release` before pickup. **Waiting on you:** failed-delivery refund, return to store, seller cancel after accept, COD cap. |
| 4 Rider app | Mostly done | 5-attempt limit on pickup code and OTP, pending offer in `GET /rider/current` with pickup and drop-off addresses and phone numbers for the active trip, `rider:trip:cancelled`, optional `Idempotency-Key` on rider actions, `POST /rider/location` for buffered points, and a `HANDOVER_FAR` event when pickup or delivery is over 250 m from the shop or door (it does not block). Not built: push (needs a provider), proof of delivery, blocking geofence with ops override. |
| 5 Ops tooling | Started | `GET /admin/ops/stuck`, `POST /admin/shipments/:id/unassign-rider` and `/reset-codes`. Runbooks are not written. |
| 6 Testing | Mostly done | Unit tests, indexes and 50 end-to-end scenarios against a real MongoDB replica set, Redis and BullMQ (`test-delivery.cmd` or `npm run test:delivery`). A GitHub workflow runs lint and all tests on pull requests; it has not run yet. Not built: checkout in the scenarios, fault injection, load test. |

Before deploying: the new unique index fails to build if a rider already holds two active shipments, and an existing `DeliveryEvent` expiry index must be dropped first.

## Phase 1: Logging and observability (do alongside Phase 0)

Three layers, each with a different audience.

| Layer | Purpose | Store |
|-------|---------|-------|
| `Shipment.timeline` (exists) | Customer-visible status history | Mongo, on the shipment |
| `AuditLog` (exists) | Who changed what in admin tools | Mongo |
| **`DeliveryEvent` (new)** | Full operational trace of a shipment: every offer, claim, release, job run, money step and anomaly | Mongo, append-only |

### 1.1 `DeliveryEvent` collection (M)

Fields: `shipmentId`, `orderId`, `riderId`, `sellerId`, `type`, `severity` (`info`/`warn`/`error`), `actor` (`{ kind: rider|seller|buyer|admin|system|job, id }`), `from`, `to`, `meta`, `requestId`, `jobId`, `at`.

Indexes: `{ shipmentId: 1, at: 1 }`, `{ type: 1, at: -1 }`, `{ severity: 1, at: -1 }`.

Event types to emit:
- **Lifecycle:** `TRANSITION`, `TRANSITION_REJECTED` (illegal move attempted)
- **Assignment:** `OFFER_SENT`, `OFFER_ACCEPTED`, `OFFER_REJECTED`, `OFFER_TIMEOUT`, `OFFER_GONE`, `RIDER_CLAIMED`, `RIDER_RELEASED`, `ASSIGNMENT_EXHAUSTED`, `MANUAL_ASSIGN`
- **Rider:** `RIDER_OFFLINE_MIDTRIP`, `LOCATION_REJECTED`, `OTP_FAILED`, `CODE_FAILED`, `COD_COLLECTED`
- **Money:** `LEDGER_POSTED`, `LEDGER_FAILED`, `REFUND_REQUESTED`, `REFUND_DONE`, `REFUND_FAILED`, `PAYMENT_CAPTURED_LATE`
- **Watchdog:** `WATCHDOG_ACTION` (what it found and what it did)

One helper, `recordEvent(type, fields)`, never throws (a logging failure must not break a delivery) but logs its own failure to pino.

Admin endpoint: `GET /api/v1/admin/shipments/:id/events` returns the whole trace in order. This is the main tool for answering "what happened to this order?".

Retention: info events 90 days (TTL index), warn/error and money events kept long-term or archived.

### 1.2 Structured application logs (M)

- Request ID on every request (`AsyncLocalStorage`), returned as `X-Request-Id`, attached to every pino line, to socket events, and to BullMQ jobs (`jobId`).
- Replace `morgan` with `pino-http` in all environments (today there is no request logging in production).
- **Redaction:** extend pino `redact` beyond headers to `pickupCode`, `deliveryOtp`, `otp`, `code`, `password`, tokens, phone numbers and exact coordinates. Never log OTPs or pickup codes. Add a test that fails if one appears in a log line.
- Log levels by meaning: `info` for lifecycle, `warn` for retries and anomalies, `error` for anything needing a human.
- Child loggers per module with `shipmentId`/`riderId` bound, so one grep follows a shipment.
- Ship logs off the box (stdout JSON into Loki, ELK, Datadog or CloudWatch). Decide the stack (Open questions).
- Wire `reportError` to Sentry (the hook exists).

### 1.3 Metrics and alerts (M)

Expose `/metrics` (internal only) with `prom-client`:
- Assignment: time from `ACCEPTED` to rider assigned, offer accept rate, offers per shipment, `UNASSIGNED` count.
- Shipments stuck per state, delivery time vs promised ETA, failure rate by reason.
- Riders online/busy per city, riders busy with no recent ping.
- Queue depth, failed and stalled jobs per queue.
- Ledger/refund failures, webhook processing lag.

Alerts (page a human):
- A shipment `UNASSIGNED` for more than 2 minutes.
- Any shipment past its stuck threshold (table below).
- Any failed or stalled job after retries are exhausted.
- Any `LEDGER_FAILED` or `REFUND_FAILED`.
- Redis or Mongo unreachable, or readiness check failing.

### 1.4 Health checks (S)

`/health/live` (process up) and `/health/ready` (Mongo, Redis, and each queue connected). Use readiness in the load balancer so a node with no Redis stops taking traffic.

## Phase 2: Reliable jobs and the watchdog (L)

### 2.1 Queue hygiene (S)
- Add `attempts: 5` with exponential backoff to **every** queue. Today a job fails once and is gone.
- Failed-after-retries jobs go to a dead-letter queue and raise an alert, never vanish.
- Handle `failed` and `stalled` events on every worker with an event log entry.
- `removeOnComplete` on all queues (done for `assignment`; do `seller-accept`, `payment-hold`, `stale-riders`).
- Set a worker `lockDuration` that suits job length so slow jobs are not marked stalled.

### 2.2 The watchdog job (M)

A repeating job (every 30–60 s) that finds shipments stuck beyond a threshold and repairs or escalates. Thresholds live in settings so ops can tune them without a deploy.

| State | Stuck when | Automatic action | Escalation |
|-------|-----------|------------------|------------|
| `PAYMENT_PENDING` | past payment hold | expire and cancel (exists), verify it ran | alert if still present |
| `PLACED` | past seller accept timeout | reject with `Seller did not accept in time` | alert if repeated for a store |
| `ACCEPTED`/`PACKING`/`READY_FOR_PICKUP`, no rider, no live offer | 60 s with no pending offer and no queue job | re-enqueue assignment | after N cycles mark `UNASSIGNED`, alert |
| `UNASSIGNED` | 2 min | widen radius, retry, add incentive (Phase 5) | ops alert; at the hard limit cancel and refund |
| `READY_FOR_PICKUP`, rider assigned | rider has not picked up in 10 min | ping rider, then unassign and reassign | ops alert |
| `PICKED_UP` | past ETA + buffer, or rider silent 3 min | notify buyer of delay, ping rider | ops alert, call rider |
| `ARRIVED` | buyer not answering 10 min | start the no-show flow | ops alert |
| `DELIVERED` | missing ledger entries | post them (idempotent) | alert |
| Any terminal with a captured payment and no refund when one is due | any | create the refund | alert |

Every action writes a `WATCHDOG_ACTION` event.

### 2.3 Idempotent side-effect reconcilers (M)

For each post-transition effect, a reconciler compares state with what should exist and fills the gap: ledger entries for delivered shipments, refunds for cancelled paid shipments, restock for cancelled ones, notifications for status changes. This makes crashes between the status write and the side effect harmless, without needing cross-system transactions.

### 2.4 Recovery from Redis loss (S)
Redis holds the rider GEO index, rider location keys and all BullMQ jobs. If it restarts or is flushed:
- GEO and location keys rebuild within seconds as riders ping.
- Lost delayed jobs (seller timeout, offer expiry, payment hold) are recovered by the watchdog.
- Enable AOF persistence and use managed or Sentinel Redis in production.

## Phase 3: Failure handling flows (L)

Each row needs a state-machine path, a money outcome, buyer/seller/rider notifications and event-log entries.

### Seller side
| Failure | Handling |
|---------|----------|
| Seller does not respond | Auto-reject after timeout (exists), full refund, strike counter on the store |
| Seller rejects | Refund and restock (exists); require a reason from a fixed list |
| Seller accepts then cannot fulfil (out of stock) | **New:** seller cancel from `ACCEPTED`/`PACKING` with a reason, refund, release rider if assigned, seller penalty |
| Packing takes too long | Watchdog warns, ETA updates, then ops alert |
| Wrong item handed over / pickup code mismatch | Rider can flag; ops resolves; pickup code attempts are limited |

### Rider side
| Failure | Handling |
|---------|----------|
| No rider available | Widening radius, retries, incentive, then `UNASSIGNED` alert, then hard cancel + refund |
| Rider rejects or ignores offer | Next rider (exists); track acceptance rate; cool-down after repeated timeouts |
| Rider accepts then cannot go | **New:** `release` action before pickup, which returns the shipment to the assignment queue with that rider excluded |
| Rider waits at store, order not ready | Wait timer, notify seller, compensation rule |
| Rider's app dies or goes offline **before** pickup | Watchdog unassigns and reassigns |
| Rider's app dies or goes offline **after** pickup | Ops alert, call rider, manual reassign or return flow; buyer notified of delay |
| Accident, breakdown or emergency | **New:** SOS / `incident` action, which pauses the trip, alerts ops, and supports reassigning picked-up goods |
| GPS spoofing, impossible jumps | Reject pings with implausible speed between samples (extend the existing checks), flag the rider, log `LOCATION_REJECTED` |
| Rider suspended mid-trip | Finish or reassign explicitly; never leave `busy` |
| Rider holds too much COD cash | Cap on `cashInHandPaise`; block new COD offers above the cap |

### Customer side
| Failure | Handling |
|---------|----------|
| Customer unreachable at door | No-show timer (10 min), call attempts logged, then `DELIVERY_FAILED` with reason `CUSTOMER_UNREACHABLE` |
| Wrong or unfindable address | Rider flag with reason, ops contact, retry or fail |
| Customer refuses delivery | `DELIVERY_FAILED` with reason `REFUSED`; refund policy applies |
| Customer cancels | Allowed until `ACCEPTED` today; define the rule after that, including fees |
| Wrong OTP | Attempt limit (5) with lock, resend, and ops override with audit |
| COD amount mismatch or no cash | `DELIVERY_FAILED` with reason, COD strike (only when customer-caused) |

### Failed delivery and return to store (RTO)
Today `DELIVERY_FAILED` is terminal with nothing after it. Add:
`DELIVERY_FAILED → RETURNING → RETURNED_TO_STORE` (rider confirms with the seller's pickup-style code), then restock if sealed and settle the money per policy. Rider is paid for the attempt and the return. Seller sees the return.

### System failures
| Failure | Handling |
|---------|----------|
| Process crashes mid-transition | Watchdog + reconcilers finish the job |
| Redis down | Readiness fails; enqueue errors are logged and retried, never swallowed; watchdog recovers |
| Mongo failover | Retryable writes on, transaction retries for checkout, idempotent keys |
| Razorpay webhook missing, late or duplicate | Poll Razorpay for pending payments; dedup after success (SECURITY_TODO); late capture auto-refunds |
| Refund API fails | Retry with backoff, `REFUND_FAILED` alert, manual queue for ops |
| Notification/push fails | Retry, fall back to socket + in-app; never block the transition |
| Duplicate requests (rider on bad network) | Idempotency keys on rider actions; repeating a completed action returns success with current state |

## Phase 4: Rider app reliability (M)

- **Idempotency keys** on `/rider/shipments/:id/:action`; replays return the original result.
- **Resync endpoint:** `GET /rider/current` returns everything the app needs after a reconnect (active shipment, pending offer, state).
- **HTTP location fallback** (`POST /rider/location`, batch up to N points) for when the socket is down, plus client-side buffering.
- **Push notifications (FCM)** for offers and cancellations so a backgrounded app still gets them.
- **OTP and pickup-code attempt limits**, expiry, and resend.
- **Proof of delivery:** photo (and optionally signature) uploaded before `DELIVERED` for high-value or COD orders.
- **Geofence checks:** pickup only near the store, delivery only near the address, with an ops override that is audited.
- **Cancellation notice:** emit `rider:trip:cancelled` when an assigned shipment is cancelled so the app stops the trip.

## Phase 5: Ops tooling and audit (M)

- Ops endpoints: stuck-shipments list, shipment trace (`DeliveryEvent`), force unassign/reassign, mark failed, trigger refund, release a stuck rider. Every one writes `AuditLog` and a `DeliveryEvent`.
- Live ops snapshot (exists as `snapshotCity`) extended with stuck counts and rider health.
- Smarter dispatch once stable: score by distance, load, rating and acceptance rate; surge or incentive when `UNASSIGNED` repeats.
- Runbooks (`docs/runbooks/`) for each alert: what it means, how to check, how to fix, who to call.

## Phase 6: Testing and hardening (L, runs through all phases)

- **Integration tests** with `supertest` and an in-memory MongoDB **replica set** (`mongodb-memory-server`) plus a real or mocked Redis, covering full flows: checkout → accept → assign → pickup → deliver; reject; cancel; failed delivery; RTO; partial multi-shipment; COD and online.
- **Money invariants** as tests: ledger balances, no double refund, no refund above paid, COD cash equals collected minus remitted.
- **Fault injection:** kill the process between each pair of writes in `transitionShipment`, drop Redis mid-assignment, fail Razorpay calls, replay webhooks, run duplicate and concurrent requests. Assert the watchdog heals every case.
- **State-machine tests:** every (state, actor, target) combination is either allowed with a defined effect or rejected, with no unreachable or dead-end states.
- **Concurrency tests:** two riders accepting at once, accept racing cancel, deliver racing deliver.
- **Load test** (`scripts/load-discovery.js` exists as a base): hundreds of riders pinging, burst of orders, assignment latency under load.
- **Database safety nets:** a partial unique index so one rider cannot have two active shipments; indexes on `Shipment {status, updatedAt}`, `{riderId, status}` and `Rider {city, availability}`; validation of status enums at the schema level.
- **CI** runs lint, tests and the invariants on every PR.

## Suggested order

1. **Week 1:** Phase 0 (money bugs) + 1.1/1.2 (event log, request IDs, redaction) + 2.1 (queue retries).
2. **Week 2:** Phase 2.2/2.3 (watchdog and reconcilers) + 1.3/1.4 (metrics, alerts, health) + Phase 6 integration test harness.
3. **Week 3:** Phase 3 seller, rider and customer flows + RTO.
4. **Week 4:** Phase 4 rider app reliability + Phase 5 ops tooling + fault-injection and load testing.

## Open questions (your call)

1. **Failed delivery refund policy (decided: full refund online):** who bears the cost when the customer is unreachable or refuses? Full refund, refund minus delivery fee, or no refund? Does it differ for COD vs online?
2. **RTO:** do goods always go back to the store? Is perishable stock written off instead of restocked?
3. **Seller cancel after accept:** allowed? What penalty?
4. **Log stack:** Datadog, Grafana/Loki, ELK, or cloud-native (CloudWatch)? This decides how we ship logs and build alerts.
5. **Alert channel:** Slack, PagerDuty, SMS, email?
6. **Push provider:** FCM for Android/iOS?
7. **COD cap:** maximum cash a rider may hold before COD offers stop?
8. **Process layout:** run workers and the watchdog in a separate process from the API so a slow job cannot hurt API latency?
9. **Retention:** how long to keep operational events and rider location history (currently 7 days for locations)?
10. **Redis in production:** managed with persistence and failover? Everything in assignment depends on it.
