# Rider app plan

A mobile app for riders, built on the rider endpoints already in this backend.

## Recommendation

| Choice | Pick | Why |
|--------|------|-----|
| Framework | React Native with Expo | One JavaScript codebase for Android and iOS |
| Platform first | Android | One store and one set of background rules to get right |
| Push | Firebase Cloud Messaging | Offers must reach a locked phone |
| Maps | Open the phone's maps app for directions | No map SDK or key needed for version 1 |
| Repository | A new one, `quickbazar-rider` | Separate releases from the backend |

A web app is not enough: it cannot reliably send location or ring for an offer while the phone is locked.

## Screens

| Screen | Does | Uses |
|--------|------|------|
| Login | Phone number and OTP | `POST /auth/otp/request`, `/auth/otp/verify`, `/auth/refresh` |
| Apply | City, vehicle, then "waiting for approval" | `POST /rider/apply`, `GET /auth/me` |
| Home | Online or offline switch | `PATCH /rider/availability` |
| Offer | Shop, distance, countdown, accept or reject | socket `rider:offer`, `GET /rider/current`, `.../accept`, `.../reject` |
| Trip to shop | Address, call, directions, enter pickup code | `.../pickup`, `.../release` |
| Trip to customer | Address, call, directions, arrived, OTP and cash | `.../arrived`, `.../deliver`, `.../fail` |
| Earnings | Balance, cash in hand, past payouts, set UPI ID | `GET /rider/earnings`, `PUT /rider/payout-method` |

Action paths are under `POST /api/v1/rider/shipments/:id/`. All paths start with `/api/v1`.

## Rules the app must follow

1. **The server is the source of truth.** On start, on reconnect and after every action, call `GET /rider/current` and draw the screen from it. Socket events only say "look again".
2. **One `Idempotency-Key` per tap.** Reuse it for automatic resends of that tap. On `409 REQUEST_IN_PROGRESS`, wait and resend.
3. **Location:** while online, send `rider:location` over the socket every few seconds. A rider silent for 30 seconds is taken offline after a short grace period. When the socket is down, buffer points and send them to `POST /rider/location`.
4. **Never store customer details** on the phone after the trip.
5. **Events to handle:** `rider:offer`, `rider:offer:expired`, `rider:assigned`, `rider:trip:cancelled`.

## Payments

### What the backend does today

| Money | How it works |
|-------|--------------|
| Customer pays online | Razorpay, at checkout. Refunds are automatic. Not yet tried with real test keys. |
| Customer pays cash | The rider enters the amount at delivery. It must match the amount due, and is added to the rider's cash in hand. |
| Rider pay | ₹25 plus ₹6 per km (a setting), recorded when a shipment is delivered |
| Cash deposit | An admin records what the rider hands in (`POST /admin/cod-remittances`) |
| Paying out | `POST /admin/payouts` creates payouts for sellers and riders. A rider is owed pay minus cash not yet deposited. An admin pays outside the system and records the reference. The rider sets a UPI ID with `PUT /rider/payout-method` and sees payouts in `GET /rider/earnings`. `GET /admin/payouts` shows the UPI ID on unpaid rider payouts. |

### Gaps

| Gap | Effect |
|-----|--------|
| Changing a UPI ID needs only a logged-in session | Someone with a rider's session could redirect their pay. The change is audited and the rider is notified, but there is no fresh OTP check. |
| No cash limit | A rider can collect any amount before depositing |
| No trip history | The app can show balance, cash in hand and past payouts, but not what each trip paid |
| No UPI at the door | A cash order can only be paid in cash |
| A customer return reverses the rider's pay | The rider loses money for a delivery they completed |
| No pay for a failed delivery or a return trip | The rider travels unpaid |

### In the app

Version 1 shows balance, cash in hand and past payouts, and collects the cash amount at delivery. The app never takes card or bank details.

### Decisions on money

- Pay riders weekly or daily?
- What is the cash limit?
- Should a rider keep the pay when the customer returns the goods?
- What does a rider get for a failed delivery?

## Backend work needed

| Item | Needed for | Notes |
|------|-----------|-------|
| Register a device token, send push | Phase 2 | Offers, assignments and cancellations |
| Login without browser cookies | Phase 1, if cookies prove awkward | React Native can keep cookies, so try them first. The socket reads the login cookie from the connection headers. |
| Real OTP delivery | Before riders use it | `OTP_PROVIDER` defaults to `console`, which sends nothing |
| Trip history | Phase 3 | Payouts are listed already |
| Licence and ID upload | Phase 3 | Admin approval has nothing to check today |
| Delivery photo | Phase 3 | Needs your decision on which orders |

## Phases

**Phase 1: deliver one order.** Login, apply, online switch, offer, trip, codes, earnings. Location while the app is open.
Done when a rider can complete a cash and an online order on a real phone against a test server.

**Phase 2: usable on the road.** Location in the background, push for offers and cancellations, offline buffering, automatic resends.
Done when an offer rings on a locked phone and a trip survives losing signal.

**Phase 3: ready for more riders.** Documents, history, delivery photo, SOS, crash reporting.

## Risks

- **Background location** needs a persistent notification on Android, and Google Play reviews apps that ask for it. It also needs a development build, since Expo Go does not support it.
- **Battery savers** on some Android phones stop background apps. Test on the phones your riders carry.
- **Offers last 25 seconds.** A slow push leaves little time, so consider a longer timeout once measured.
- **Customer phone numbers** are shown to riders. Hiding them needs a call-masking provider.

## Decisions for you

- Android only at first, or iOS too?
- Is Firebase acceptable for push?
- Is there a design, or should the screens be plain and functional to start?
