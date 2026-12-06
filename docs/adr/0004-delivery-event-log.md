# 0004. Append-only `DeliveryEvent` log alongside timeline and audit

- Status: Proposed
- Date: 2026-12-06

## Context
There are two records today. `Shipment.timeline` holds status changes shown to customers and has no detail on offers, retries or failures. `AuditLog` records admin mutations only. Application logs (pino) have no request id, no shipment context, no request logging in production, and redact only auth headers. After an incident (a rider never received an offer, a refund went missing) there is no way to reconstruct what happened.

## Decision
Add a `DeliveryEvent` collection, append-only, written through one helper `recordEvent()` that never throws:
- Fields: `shipmentId`, `orderId`, `riderId`, `sellerId`, `type`, `severity`, `actor { kind, id }`, `from`, `to`, `meta`, `requestId`, `jobId`, `at`.
- Emitted for transitions (including rejected ones), every assignment step, rider claims and releases, anomalies (rejected GPS, failed OTP), money steps (ledger, refund, late capture) and every watchdog action.
- Indexed by `{ shipmentId, at }`, `{ type, at }`, `{ severity, at }`. Info events expire after about 90 days; warnings, errors and money events are retained long-term.
- Exposed as `GET /admin/shipments/:id/events`.
- Alongside it, pino gets a per-request id (`AsyncLocalStorage`), `pino-http` in all environments, child loggers bound to `shipmentId`/`riderId`, and redaction of OTPs, pickup codes, phone numbers and exact coordinates. Logs ship to an external store, and `reportError` forwards to an error tracker.

The three records stay separate on purpose: timeline is customer-facing, audit is admin accountability, events are operational truth.

## Consequences
- One query answers "what happened to this shipment?"; alerts and metrics can be built from event types.
- Extra write per step. Writes are small, and failure to log never blocks delivery, at the cost of occasional gaps (which are themselves logged).
- Storage grows with order volume; retention and indexes must be managed.
- Risk of leaking secrets into `meta`; a test must assert OTPs and codes never appear in events or logs.
