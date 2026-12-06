# 0002. Claim riders and shipments with conditional writes

- Status: Accepted (implemented in commit `72f87db`)
- Date: 2026-12-06

## Context
Assignment involves two documents (a rider and a shipment) that must change together, with several actors racing: riders accepting offers, admins assigning manually, buyers cancelling, and workers expiring offers. The original code loaded documents, changed them in memory and saved, in separate writes. That allowed double assignment, a rider holding two trips, accepting an offer that was already gone, and riders left `busy` after a crash or cancellation.

Mongo transactions across the whole flow were considered, but the flow also touches Redis, BullMQ, sockets and notifications, which a transaction cannot roll back.

## Decision
- `claimShipmentForRider` does two conditional `updateOne` calls: rider `online → busy` (only if approved and online), then shipment `riderId: null → rider` (only if the status is assignable). If the second fails, the rider is released and the caller gets 409.
- `releaseRider` frees a rider only if they are still on that shipment, and is called centrally from `transitionShipment` for every move that ends a trip.
- `reconcileBusyRiders` runs in the stale-rider sweep and frees riders whose trip is missing, finished or owned by someone else. It skips a claim younger than two minutes.
- Accepting an offer that no longer exists returns 409 `OFFER_GONE` instead of 200.

## Consequences
- Races resolve safely without locks, and a crash leaves at worst a recoverable state.
- There is a short window between the two writes in which a rider is busy and the shipment is not yet assigned; the reconciler tolerates it.
- Same pattern must be used for any new rider/shipment change. A DB-level partial unique index (one active shipment per rider) is planned as a backstop (DELIVERY_PLAN.md, Phase 6).
- Transitions themselves are still read-then-save and need the same treatment (item 0.7).
