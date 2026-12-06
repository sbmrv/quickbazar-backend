# QuickBazaar backend: workflow diagrams

Diagrams are Mermaid, so they render on GitHub and in most editors. They describe the code as it is today (after commit `72f87db`). Items marked **planned** come from [DELIVERY_PLAN.md](../DELIVERY_PLAN.md) and do not exist yet.

## 1. System overview

```mermaid
flowchart LR
  subgraph Clients
    B[Buyer app]
    S[Seller dashboard]
    R[Rider app]
    A[Admin console]
  end

  subgraph API["Express API (src/app.js)"]
    direction TB
    RT[Routes + Zod validation + requireAuth/requireRole]
    MOD["Modules: auth, cart, checkout/orders,<br/>shipments, riders, payments, ledger,<br/>sellers, stores, discovery, admin"]
    SK[Socket.IO hub<br/>rooms: user, store, shipment, admin:ops]
    RT --> MOD
  end

  subgraph Workers["BullMQ workers (src/jobs)"]
    W1[seller-accept<br/>timeout reject]
    W2[payment-hold<br/>expire unpaid]
    W3[assignment<br/>offer / expire]
    W4[stale-riders<br/>sweep + reconcile]
    W6[reconcile<br/>missing ledgers, failed refunds]
    W5[watchdog for stuck shipments<br/>planned]:::planned
  end

  M[(MongoDB<br/>replica set)]
  RD[(Redis<br/>GEO index, rider location,<br/>BullMQ, socket adapter)]
  RZ[Razorpay]
  CL[Cloudinary]

  B & S & R & A -->|HTTPS + cookies| RT
  B & S & R & A <-->|WebSocket| SK
  MOD <--> M
  MOD <--> RD
  SK <--> RD
  Workers <--> RD
  Workers --> M
  RZ -->|webhook, signed| RT
  MOD -->|orders, refunds| RZ
  MOD -->|images| CL

  classDef planned stroke-dasharray: 5 5,color:#888;
```

## 2. Shipment state machine

Who may make each move is defined in `src/modules/shipments/machine.js`. Admin can force the moves listed in the note.

```mermaid
stateDiagram-v2
  [*] --> PAYMENT_PENDING: online order
  [*] --> PLACED: cash on delivery

  PAYMENT_PENDING --> PLACED: payment captured (system)
  PAYMENT_PENDING --> CANCELLED: failed or expired (system)

  PLACED --> ACCEPTED: seller
  PLACED --> REJECTED: seller, or timeout (system)
  PLACED --> CANCELLED: buyer

  ACCEPTED --> PACKING: seller
  ACCEPTED --> CANCELLED: buyer
  PACKING --> READY_FOR_PICKUP: seller

  READY_FOR_PICKUP --> PICKED_UP: rider + pickup code
  PICKED_UP --> ARRIVED: rider
  PICKED_UP --> DELIVERED: rider + delivery OTP
  ARRIVED --> DELIVERED: rider + delivery OTP
  PICKED_UP --> DELIVERY_FAILED: rider
  ARRIVED --> DELIVERY_FAILED: rider

  DELIVERED --> RETURN_REQUESTED: buyer or admin
  RETURN_REQUESTED --> RETURN_APPROVED: seller or admin
  RETURN_REQUESTED --> RETURN_REJECTED: seller or admin
  RETURN_APPROVED --> RETURNED: seller or admin

  REJECTED --> [*]
  CANCELLED --> [*]
  DELIVERY_FAILED --> [*]
  RETURN_REJECTED --> [*]
  RETURNED --> [*]
  DELIVERED --> [*]

  note right of DELIVERY_FAILED
    Terminal today. Planned: DELIVERY_FAILED
    to RETURNING to RETURNED_TO_STORE
  end note
```

Side effects of a transition (`transitionShipment`):

| Move | Effect |
|------|--------|
| every move | One conditional write on the previous status; a racing request gets 409 and no follow-up repeats |
| any → `DELIVERED` / `DELIVERY_FAILED` / `CANCELLED` / `REJECTED` | Rider is released (`releaseRider`) |
| `PLACED` | Notify seller, schedule the seller-accept timeout |
| `ACCEPTED` | Enqueue rider assignment |
| `REJECTED` / `CANCELLED` / `RETURNED` | Restock (early states), refund this shipment's share if paid, reverse ledger if it was delivered |
| `DELIVERED` | Settle stock, post ledger (seller net, commission, rider pay, COD cash) |
| every move | Update the order status, push to store, buyer, shipment and admin rooms |

## 3. Order to delivery, end to end

```mermaid
sequenceDiagram
  autonumber
  actor Buyer
  participant API
  participant DB as MongoDB
  participant Q as BullMQ + Redis
  actor Seller
  actor Rider

  Buyer->>API: POST checkout (Idempotency-Key)
  API->>DB: transaction: reserve stock, create order, shipments, payment
  alt online payment
    API->>Buyer: Razorpay order (shipment PAYMENT_PENDING)
    Buyer->>API: verify signature / Razorpay webhook
    API->>DB: capture payment, shipment to PLACED
  end
  API->>Q: schedule seller-accept timeout
  API-->>Seller: socket shipment:new + notification
  Seller->>API: accept
  API->>DB: shipment ACCEPTED
  API->>Q: enqueue assignment
  Note over Q,Rider: see section 4
  Q-->>Rider: rider:offer
  Rider->>API: accept offer
  Seller->>API: PACKING then READY_FOR_PICKUP
  Rider->>API: pickup (pickup code from seller)
  API->>DB: PICKED_UP
  loop while on trip
    Rider-->>API: socket rider:location
    API-->>Buyer: socket rider:location (live tracking)
  end
  Rider->>API: deliver (OTP from buyer, COD amount if cash)
  API->>DB: DELIVERED, release rider, post ledger
  API-->>Buyer: notification
```

## 4. Rider assignment

```mermaid
flowchart TD
  A([Shipment ACCEPTED]) --> E[enqueueAssignment]
  E --> O{offerNext<br/>step = 2, 4, 6 km}
  O -->|no candidate in radius| N{more steps?}
  N -->|yes| O
  N -->|no| U[assignment = UNASSIGNED<br/>alert admin:ops]
  O -->|nearest online, approved,<br/>not yet offered| F[send rider:offer<br/>schedule expire in 25 s]
  F --> D{rider responds?}
  D -->|accept| C[claimShipmentForRider]
  D -->|reject| O
  D -->|timeout| O
  C --> C1{rider online<br/>and free?}
  C1 -->|no| X[409 RIDER_UNAVAILABLE]
  C1 -->|yes, now busy| C2{shipment still<br/>unassigned and assignable?}
  C2 -->|no| REL[release rider<br/>409 OFFER_GONE]
  C2 -->|yes| OK([ASSIGNED])
  U -.-> M[Admin manual assign<br/>same claim, 409 if taken]
  M -.-> OK
```

## 5. Rider and shipment lifecycle guards

```mermaid
flowchart LR
  subgraph Rider availability
    OFF[offline] -->|go online| ON[online]
    ON -->|go offline| OFF
    ON -->|claimed for a shipment| BUSY[busy]
    BUSY -->|trip ends: delivered, failed,<br/>cancelled, rejected| ON
    BUSY -.->|watchdog: trip missing or finished| ON
    ON -->|no location ping for 30 s<br/>after 60 s grace| OFF
  end
```

## 6. Failure recovery (planned)

```mermaid
flowchart TD
  subgraph Detect
    W[Watchdog every 30-60 s]
    J[Failed / stalled jobs]
    H[Health + metrics]
  end
  subgraph Repair
    RE[Re-enqueue assignment]
    RJ[Reject / cancel + refund]
    LG[Post missing ledger entries]
    RR[Release stuck rider]
  end
  subgraph Record
    EV[(DeliveryEvent log)]
    AU[(AuditLog)]
    AL[Alert to ops]
  end
  W --> RE & RJ & LG & RR
  J --> AL
  H --> AL
  RE & RJ & LG & RR --> EV
  RE & RJ & LG & RR -->|if still stuck| AL
  AL --> OPS[Ops tools: reassign, mark failed, refund]
  OPS --> AU
  OPS --> EV
```
