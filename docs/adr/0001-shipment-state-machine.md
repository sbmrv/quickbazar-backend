# 0001. One state machine per shipment; the order status is derived

- Status: Accepted (implemented in `src/modules/shipments/machine.js`)
- Date: 2026-12-06 (records an existing decision)

## Context
An order can contain items from several stores. Each store prepares and hands over its own items, and each can have its own rider, pickup code, delivery OTP, and outcome. A single order-level status cannot describe "one parcel delivered, one still being packed".

## Decision
- The unit of fulfilment is the **shipment**, one per store. Each has its own status, timeline, rider, `pickupCode` and `deliveryOtp`.
- Allowed moves are a table keyed by actor (seller, buyer, rider, system, admin) in `machine.js`. Everything goes through `transitionShipment`, which checks `canTransition`, writes the timeline, and runs side effects.
- The **order status is derived** from its shipments (`deriveOrderStatus`) and never set directly by users.
- Terminal states cannot be left.

## Consequences
- Easy to reason about and test: the table is the specification.
- Partial outcomes are natural, but `deriveOrderStatus` has no terminal state for a mix of delivered and failed shipments, so such orders stay `IN_PROGRESS`. Fix is in DELIVERY_PLAN.md item 0.6.
- Money must be tracked per shipment, not per order. Today a refund for one shipment refunds the whole order (item 0.1).
- Every new failure path needs an explicit state and an explicit owner (who may trigger it).
