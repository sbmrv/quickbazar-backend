# Architecture Decision Records

Short records of decisions that shape the delivery system, why they were made, and what they cost. One file per decision; a decision is replaced by a new ADR, never edited away.

| # | Decision | Status |
|---|----------|--------|
| [0001](0001-shipment-state-machine.md) | One state machine per shipment; the order status is derived | Accepted (implemented) |
| [0002](0002-conditional-writes-for-assignment.md) | Claim riders and shipments with conditional writes | Accepted (implemented in `72f87db`) |
| [0003](0003-idempotent-side-effects-and-watchdog.md) | Idempotent side effects repaired by a watchdog, not cross-system transactions | Proposed |
| [0004](0004-delivery-event-log.md) | Append-only `DeliveryEvent` log alongside timeline and audit | Proposed |

Status values: Proposed, Accepted, Superseded by NNNN, Rejected.

## Template

```markdown
# NNNN. Title

- Status:
- Date:

## Context
What forces are at play.

## Decision
What we will do.

## Consequences
What gets easier, what gets harder, what we must watch.
```
