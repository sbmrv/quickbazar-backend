# 0003. Idempotent side effects repaired by a watchdog, not cross-system transactions

- Status: Proposed
- Date: 2026-12-06

## Context
A shipment transition writes to Mongo, then triggers a ledger post, a refund, restocking, notifications, socket events and queue jobs. These span Mongo, Razorpay, Redis and BullMQ. A crash or outage between steps leaves a shipment in a new state with some effects missing, and several of these steps currently swallow errors (`.catch(() => {})`), so nobody notices. Examples: a delivered shipment with no ledger entries, an assignment job never enqueued, a lost seller-timeout job.

Distributed transactions across these systems are not available. A transactional outbox is possible but adds a new subsystem.

## Decision
1. Every side effect must be **idempotent** (safe to run twice) and keyed so duplicates are ignored, as `once()` already does for the ledger.
2. No side effect that matters may swallow errors. Failures are logged, counted and retried with backoff; jobs that exhaust retries go to a dead-letter queue and alert.
3. A **watchdog** job and per-effect **reconcilers** periodically compare actual state with required state (for example "delivered shipment has ledger entries", "cancelled paid shipment has a refund", "accepted shipment without a rider has an assignment job") and repair or escalate. Stuck thresholds are settings, not constants.
4. Lost Redis state (delayed jobs, GEO index) is treated as recoverable by the same mechanism.

## Consequences
- Crashes between steps become delays, not data loss.
- Detection latency equals the sweep interval (30–60 s); acceptable for delivery, not for payments confirmation, which keeps its own immediate path.
- Reconcilers add load and must use indexed queries (`Shipment {status, updatedAt}`).
- Every effect needs an idempotency key and a test that runs it twice; this is extra discipline for each new feature.
- An outbox can still be adopted later behind the same effect interfaces if the sweep proves too slow.
