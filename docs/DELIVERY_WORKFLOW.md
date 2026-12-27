# QuickBazaar delivery: workflows and scenarios

Diagrams are Mermaid, so they render on GitHub. They describe the code on this branch. Anything not built yet is listed in [section 12](#12-not-built-yet).

**Contents:** [system](#1-system) · [states](#2-shipment-states) · [happy path](#3-happy-path) · [payment](#4-payment) · [seller](#5-seller-stage) · [rider search](#6-finding-a-rider) · [handover](#7-pickup-and-delivery) · [cancel and stock](#8-cancellation-refunds-and-stock) · [returns](#9-return-after-delivery) · [safety nets](#10-safety-nets) · [scenario list](#11-scenario-list)

## 1. System

```mermaid
flowchart LR
  subgraph Clients
    B[Buyer]
    S[Seller]
    R[Rider]
    A[Admin]
  end
  API["Express API<br/>+ Socket.IO"]
  subgraph Jobs["BullMQ jobs"]
    J1[seller-accept]
    J2[payment-hold]
    J3[assignment]
    J4["stale-riders, every 1 min"]
    J5["watchdog, every 1 min"]
    J6["reconcile, every 5 min"]
  end
  M[(MongoDB)]
  RD[(Redis)]
  RZ[Razorpay]
  B & S & R & A --> API
  API <--> M
  API <--> RD
  API <--> RZ
  Jobs <--> RD
  Jobs --> M
```

## 2. Shipment states

One shipment per shop. Admin can also force `CANCELLED`, `REJECTED`, `DELIVERED` and the preparation states from any state that is not final.

```mermaid
stateDiagram-v2
  [*] --> PAYMENT_PENDING: online order
  [*] --> PLACED: cash on delivery
  PAYMENT_PENDING --> PLACED: payment captured
  PAYMENT_PENDING --> CANCELLED: failed or expired
  PLACED --> ACCEPTED: seller
  PLACED --> REJECTED: seller or timeout
  PLACED --> CANCELLED: buyer
  ACCEPTED --> PACKING: seller
  ACCEPTED --> CANCELLED: buyer
  PACKING --> READY_FOR_PICKUP: seller
  READY_FOR_PICKUP --> PICKED_UP: rider with pickup code
  PICKED_UP --> ARRIVED: rider
  PICKED_UP --> DELIVERED: rider with OTP
  ARRIVED --> DELIVERED: rider with OTP
  PICKED_UP --> DELIVERY_FAILED: rider
  ARRIVED --> DELIVERY_FAILED: rider
  DELIVERED --> RETURN_REQUESTED: buyer
  RETURN_REQUESTED --> RETURN_APPROVED: seller or admin
  RETURN_REQUESTED --> RETURN_REJECTED: seller or admin
  RETURN_APPROVED --> RETURNED: seller or admin
```

The order's status is worked out from its shipments: all delivered is `COMPLETED`, some delivered is `PARTIALLY_DELIVERED`, and otherwise `RETURNED`, `FAILED` or `CANCELLED`.

## 3. Happy path

```mermaid
sequenceDiagram
  autonumber
  actor Buyer
  participant API
  actor Seller
  actor Rider
  Buyer->>API: checkout
  API->>API: reserve stock, create shipments
  API-->>Seller: new order
  Seller->>API: accept
  API-->>Rider: offer (nearest free rider)
  Rider->>API: accept offer
  Seller->>API: packing, then ready
  Rider->>API: pickup with the seller's code
  loop on the way
    Rider-->>API: location
    API-->>Buyer: live tracking
  end
  Rider->>API: arrived
  Rider->>API: deliver with the buyer's OTP, plus cash if COD
  API->>API: settle stock, post ledger, free rider
  API-->>Buyer: delivered
```

## 4. Payment

```mermaid
flowchart TD
  A([Online order]) --> P[PAYMENT_PENDING, stock reserved]
  P --> Q{what happens?}
  Q -->|captured| OK([PLACED])
  Q -->|payment failed| C[CANCELLED, restock]
  Q -->|15 min pass| C
  C --> L{money arrives later?}
  L -->|yes| RF([refund in full, once])
  L -->|no| E([closed])
  OK --> D{capture reported twice?}
  D -->|yes| SAME([second report ignored])
```

## 5. Seller stage

```mermaid
flowchart TD
  A([PLACED]) --> Q{seller}
  Q -->|accepts| ACC([ACCEPTED, rider search starts])
  Q -->|rejects with a reason| REJ[REJECTED]
  Q -->|silent for 3 min| REJ
  REJ --> S[restock]
  S --> F{paid online?}
  F -->|yes| RF([refund this shop's share only])
  F -->|no, COD| N([no money moves])
```

## 6. Finding a rider

```mermaid
flowchart TD
  A([ACCEPTED]) --> O{"nearest free rider not yet offered<br/>(2, then 4, then 6 km)"}
  O -->|none left| U[UNASSIGNED]
  O -->|found| F[offer, 25 s to answer]
  F --> D{answer}
  D -->|reject or timeout| O
  D -->|accept| C{shipment still free<br/>and rider still free?}
  C -->|no| G([409, offer gone])
  C -->|yes| AS([assigned, rider busy])
  U --> M[admin assigns a rider]
  M --> AS
  AS -->|rider releases before pickup| O
  AS -->|admin takes the rider off| O
  AS -->|shipment cancelled| X([rider told to stop, then freed])
```

Two riders, or a rider and an admin, can never get the same shipment, and one rider can never hold two.

Rider availability:

```mermaid
stateDiagram-v2
  offline --> online: goes online
  online --> offline: goes offline, or no ping for 30 s
  online --> busy: takes a shipment
  busy --> online: delivered, failed, cancelled or released
```

## 7. Pickup and delivery

```mermaid
flowchart TD
  A([READY_FOR_PICKUP]) --> P{pickup code}
  P -->|wrong| PW[attempt counted]
  PW -->|under 5| P
  PW -->|5th wrong| LK[locked]
  P -->|right| PU([PICKED_UP])
  PU --> AR([ARRIVED, optional])
  AR --> Q{outcome}
  Q -->|hands over| O{OTP}
  O -->|wrong| OW[attempt counted]
  OW -->|under 5| O
  OW -->|5th wrong| LK
  O -->|right| CD{COD?}
  CD -->|cash differs from amount due| ERR([refused, try again])
  CD -->|cash matches, or paid online| DONE([DELIVERED])
  LK --> RS([admin resets the attempts])
  Q -->|cannot deliver| FAIL[DELIVERY_FAILED]
  FAIL --> R1{paid online?}
  R1 -->|yes| RF([full refund at once])
  R1 -->|no| ST([COD strike for the buyer])
  FAIL --> H[stock stays reserved]
  H --> GR{seller or admin marks<br/>goods returned}
  GR --> RST([restock, once])
```

Repeating a step that already happened (a double tap on a weak network) returns success and changes nothing, including accepting an offer already accepted. The app can also send an `Idempotency-Key` header (8 to 128 characters, a new one for each attempt the rider makes, the same one for automatic resends). A resend then gets the first answer back, so a wrong code counts once. While the first is still running the resend gets `409 REQUEST_IN_PROGRESS`.

When the socket is down the app can send buffered points to `POST /api/v1/rider/location` (up to 50, none older than 15 minutes). A pickup or delivery more than 250 m from the shop or door goes through and is logged as `HANDOVER_FAR` for ops to review.

`GET /api/v1/rider/current` gives the rider the shop's address on an offer. Once assigned it gives the shop's and customer's addresses and phone numbers, until the shipment is delivered, failed or cancelled.

## 8. Cancellation, refunds and stock

The buyer can cancel while the shipment is `PLACED` or `ACCEPTED`. Admin can cancel at any point.

```mermaid
flowchart TD
  A([cancel or reject]) --> W{where are the goods?}
  W -->|still in the shop, before pickup| R([restock at once])
  W -->|with the rider, after pickup| H[stock stays reserved]
  H --> G{seller or admin marks<br/>goods returned}
  G --> R2([restock, once])
  W -->|already delivered, admin only| L([reverse the ledger, no restock])
  A --> M{paid online?}
  M -->|yes| RF[refund this shipment's share]
  M -->|no| N([no money moves])
  RF --> OK{gateway accepts?}
  OK -->|yes| D([refunded])
  OK -->|no| RT([marked failed, retried every 5 min])
```

## 9. Return after delivery

```mermaid
flowchart TD
  A([DELIVERED]) --> W{inside the product's<br/>return window?}
  W -->|no| X([refused])
  W -->|yes| Q([RETURN_REQUESTED])
  Q --> D{seller or admin}
  D -->|rejects| RJ([RETURN_REJECTED, sale stands])
  D -->|approves| AP([RETURNED])
  AP --> M([refund the buyer, reverse seller, platform and rider earnings])
```

Stock is **not** restored after a customer return. That is still to be decided.

## 10. Safety nets

The watchdog runs every minute. Times come from the `watchdog` setting and can be changed without a deploy.

| What is stuck | After | What happens |
|---------------|-------|--------------|
| Unpaid order | 15 min hold + 2 | Cancelled and restocked |
| Seller has not answered | 3 min + 2 | Rejected, restocked, refunded |
| No rider and no live offer | 1 min | Search restarted, up to 3 times, then `UNASSIGNED` and alert |
| `UNASSIGNED` | 2 min | Alert |
| Rider has not picked up | 10 min | Rider reminded, alert |
| Still on the way | 60 min | Buyer told of the delay, alert |
| Buyer not answering at the door | 10 min | Alert |
| Anything older than 24 h | | Alert only, nothing changed automatically |

```mermaid
flowchart LR
  W[watchdog] -->|fixes| X[reject, cancel, restart search]
  W -->|cannot fix| AL[alert ops]
  RC[reconcile] --> L[post missing ledger]
  RC --> FR[retry failed refunds]
  RC --> MR[issue missing refunds]
  SR[stale-riders] --> OFF[silent riders go offline]
  SR --> BF[free riders stuck as busy]
  AL --> OPS["admin: stuck list, assign, unassign,<br/>reset codes, goods returned, cancel"]
  X & L & FR & MR & OPS --> EV[(delivery event log)]
```

Every order's history is at `GET /admin/shipments/:id/events`. Health is at `/health/live` and `/health/ready`, and numbers at `/metrics`.

## 11. Scenario list

Each group is covered by [the delivery scenarios](../tests/delivery/delivery.scenario.js) (`test-delivery.cmd`).

| Group | Scenarios |
|-------|-----------|
| Happy paths | COD delivery, online delivery, full event trace, rider never sees the codes |
| Seller | rejects, silent (job), silent (watchdog), one shop of two rejects |
| Payment | expires, job lost, payment fails, money arrives late |
| Cancellation | buyer before acceptance, buyer too late, admin before pickup, admin after pickup (seller or admin restocks) |
| Rider search | rejects, ignores, nobody around, two riders at once, releases, lost search, admin unassigns |
| Handover | wrong code, OTP or cash, lock after 5, double tap, retried accept, resent request with the same key, step out of order |
| Location | buffered points sent twice, handover far away, handover in the right place |
| Rider details | shop only on an offer, contacts during the trip only, nothing for another rider |
| Failed delivery | online refund and later restock, COD, wrong shop refused, gateway down |
| Returns | approved return |
| Money | missing ledger and refund repaired, remittance limit, rider paid once, undeposited cash taken off, two batches at once, UPI ID kept private |
| Operations | stuck list, alert once, health and metrics |

Not covered by a scenario: checkout itself, a rejected return, sockets, and the real Razorpay API.

## 12. Not built yet

- **Waiting on a decision:** seller cancel after accepting, cash limit per rider, restocking after a customer return, alert channel, log service, push provider.
- **To build:** return-to-store trip for the rider, no-show timer, rider SOS, push notifications, delivery photo, blocking location checks, automatic reassignment of late riders.
