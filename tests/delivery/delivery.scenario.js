/**
 * End-to-end delivery scenarios against a real MongoDB replica set, Redis and BullMQ, through the
 * real HTTP API. Only the payment gateway is faked. Run with `npm run test:delivery`.
 * Add a scenario here whenever delivery behaviour changes.
 */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const gateway = vi.hoisted(() => ({ refund: vi.fn() }));
vi.mock('../../src/config/razorpay.js', () => ({
  razorpayClient: () => ({ payments: { refund: gateway.refund }, orders: { create: vi.fn() } }),
  razorpayKeyId: () => 'rzp_test_scenario',
}));

const h = await import('./harness.js');
const { OTP, PICKUP_CODE, RESERVED, RESTOCKED, SOLD, SHIPMENT_TOTAL } = h;
const { age, get, makeRider, offerFor, ok, placeOrder, post, reload, riderDoes, sellerDoes, stock, toPickedUp, toReady, waitFor } = h;

const { runReconcile } = await import('../../src/jobs/reconcile.js');
const { DeliveryEvent } = await import('../../src/modules/deliveryEvents/model.js');
const { RiderLocationLog } = await import('../../src/modules/riders/model.js');
const { LedgerEntry } = await import('../../src/modules/ledger/model.js');
const { balancePaise, recordRemittance } = await import('../../src/modules/ledger/service.js');
const { Order, Payment, Shipment } = await import('../../src/modules/orders/model.js');
const { capturePayment, expireUnpaidOrder, failPayment } = await import('../../src/modules/payments/service.js');
const { Rider } = await import('../../src/modules/riders/model.js');
const { Setting } = await import('../../src/modules/settings/model.js');
const { buyerCancel } = await import('../../src/modules/shipments/service.js');
const { requestReturn, decideReturn } = await import('../../src/modules/engagement/service.js');
const { runWatchdog } = await import('../../src/modules/watchdog/service.js');

beforeAll(() => h.startStack(), 60_000);
afterAll(() => h.stopStack());
beforeEach(async () => {
  await h.resetData();
  gateway.refund.mockReset();
  gateway.refund.mockImplementation(async () => ({ id: `rfnd_${Math.random().toString(36).slice(2)}` }));
});

const order = (world) => Order.findById(world.order._id).lean();
const payment = (world) => Payment.findById(world.payment._id).lean();
const rider = (who) => Rider.findById(who.rider._id).lean();
const deliver = (who, world, extra = {}) => riderDoes(who, world, 'deliver', { otp: OTP, ...extra });
const fail = (who, world) => riderDoes(who, world, 'fail', { reason: 'Customer unreachable' });
const refunded = () => gateway.refund.mock.calls.map(([, body]) => body.amount);

describe('happy paths', () => {
  it('COD: placed to delivered, with stock, cash, ledger and order status settled', async () => {
    const world = await placeOrder();
    const who = await makeRider();
    await toPickedUp(world, who);
    expect((await riderDoes(who, world, 'arrived')).status).toBe(200);
    expect((await deliver(who, world, { codAmountPaise: SHIPMENT_TOTAL })).status).toBe(200);

    expect((await reload(world.shipment)).status).toBe('DELIVERED');
    expect((await order(world)).status).toBe('COMPLETED');
    expect((await order(world)).paymentStatus).toBe('collected');
    expect(await stock(world.product)).toEqual(SOLD);
    expect(await rider(who)).toMatchObject({ availability: 'online', cashInHandPaise: SHIPMENT_TOTAL });
    expect(await balancePaise('seller', String(world.seller._id))).toBe(18_000);
    expect(gateway.refund).not.toHaveBeenCalled();
  });

  it('online: captured payment places the order and it is delivered without cash', async () => {
    const world = await placeOrder({ method: 'ONLINE', paid: false });
    const who = await makeRider();
    await capturePayment(world.payment.providerOrderId, 'pay_live');
    expect((await reload(world.shipment)).status).toBe('PLACED');

    await toPickedUp(world, who);
    expect((await deliver(who, world)).status).toBe(200);
    expect((await rider(who)).cashInHandPaise).toBe(0);
    expect((await order(world)).status).toBe('COMPLETED');
  });

  it('keeps a full trace of what happened', async () => {
    const world = await placeOrder();
    const who = await makeRider();
    await toPickedUp(world, who);
    await deliver(who, world, { codAmountPaise: SHIPMENT_TOTAL });
    const types = (await get(world.admin, `/admin/shipments/${world.shipment._id}/events`)).body.data.map((row) => row.type);
    for (const type of ['TRANSITION', 'OFFER_SENT', 'OFFER_ACCEPTED', 'RIDER_CLAIMED', 'RIDER_RELEASED', 'COD_COLLECTED', 'LEDGER_POSTED']) {
      expect(types).toContain(type);
    }
  });

  it('never shows the rider the pickup code or the OTP', async () => {
    const world = await placeOrder();
    const who = await makeRider();
    await toReady(world, who);
    const body = JSON.stringify((await get(who.user, '/rider/current')).body);
    expect(body).not.toContain(`"${PICKUP_CODE}"`);
    expect(body).not.toContain(`"${OTP}"`);
  });
});

describe('seller failures', () => {
  it('rejection restocks and refunds', async () => {
    const world = await placeOrder({ method: 'ONLINE' });
    await sellerDoes(world, 'reject', { reason: 'Out of stock' });
    expect(await stock(world.product)).toEqual(RESTOCKED);
    expect(refunded()).toEqual([SHIPMENT_TOTAL]);
    expect((await order(world)).status).toBe('CANCELLED');
  });

  it('silence is rejected by the delayed job', async () => {
    await Setting.create({ key: 'seller', value: { defaultCommissionPct: 10, acceptTimeoutSec: 1 } });
    const world = await placeOrder({ method: 'ONLINE', paid: false });
    await capturePayment(world.payment.providerOrderId, 'pay_silent');
    await waitFor(async () => (await payment(world)).status === 'refunded', { label: 'the auto-reject and refund' });
    expect((await reload(world.shipment)).status).toBe('REJECTED');
    expect(await stock(world.product)).toEqual(RESTOCKED);
  });

  it('silence is also caught by the watchdog if the job was lost', async () => {
    const world = await placeOrder();
    await age(world.shipment, 10);
    await runWatchdog();
    expect((await reload(world.shipment)).status).toBe('REJECTED');
  });

  it('rejecting one shop of a two-shop order refunds only that share', async () => {
    const world = await placeOrder({ method: 'ONLINE', shops: 2 });
    await sellerDoes(world, 'reject', { reason: 'Out of stock' });
    expect(refunded()).toEqual([SHIPMENT_TOTAL]);
    expect((await payment(world)).status).toBe('partially_refunded');
    expect((await reload(world.parts[1].shipment)).status).toBe('PLACED');
  });
});

describe('payment failures', () => {
  it('an unpaid order expires and restocks', async () => {
    const world = await placeOrder({ method: 'ONLINE', paid: false });
    await expireUnpaidOrder(String(world.order._id));
    expect((await reload(world.shipment)).status).toBe('CANCELLED');
    expect(await stock(world.product)).toEqual(RESTOCKED);
  });

  it('the watchdog expires an unpaid order whose job was lost', async () => {
    const world = await placeOrder({ method: 'ONLINE', paid: false });
    await age(world.shipment, 60);
    await runWatchdog();
    expect((await reload(world.shipment)).status).toBe('CANCELLED');
  });

  it('a failed payment cancels and restocks', async () => {
    const world = await placeOrder({ method: 'ONLINE', paid: false });
    await failPayment(world.payment.providerOrderId);
    expect((await reload(world.shipment)).status).toBe('CANCELLED');
    expect(await stock(world.product)).toEqual(RESTOCKED);
  });

  it('money that arrives after cancellation is refunded once, even if reported twice', async () => {
    const world = await placeOrder({ method: 'ONLINE', paid: false });
    await expireUnpaidOrder(String(world.order._id));
    await Promise.all([capturePayment(world.payment.providerOrderId, 'pay_late'), capturePayment(world.payment.providerOrderId, 'pay_late')]);
    expect(refunded()).toEqual([SHIPMENT_TOTAL]);
  });
});

describe('cancellation', () => {
  it('buyer cancels before acceptance', async () => {
    const world = await placeOrder({ method: 'ONLINE' });
    await buyerCancel(String(world.buyer._id), String(world.order._id), 'Changed my mind');
    expect(await stock(world.product)).toEqual(RESTOCKED);
    expect(refunded()).toEqual([SHIPMENT_TOTAL]);
  });

  it('buyer cannot cancel once the goods are on the way', async () => {
    const world = await placeOrder();
    await toPickedUp(world, await makeRider());
    await expect(buyerCancel(String(world.buyer._id), String(world.order._id), 'late')).rejects.toMatchObject({ status: 409 });
  });

  it('admin cancel before pickup restocks at once and frees the rider', async () => {
    const world = await placeOrder();
    const who = await makeRider();
    await toReady(world, who);
    await ok(world.admin, `/admin/shipments/${world.shipment._id}/cancel`, { reason: 'Test' });
    expect(await stock(world.product)).toEqual(RESTOCKED);
    expect((await rider(who)).availability).toBe('online');
  });

  it.each(['seller', 'admin'])('admin cancel after pickup keeps stock held until the %s marks it returned', async (by) => {
    const world = await placeOrder({ method: 'ONLINE' });
    await toPickedUp(world, await makeRider());
    await ok(world.admin, `/admin/shipments/${world.shipment._id}/cancel`, { reason: 'Damaged on the way' });
    expect(await stock(world.product)).toEqual(RESERVED);
    expect(refunded()).toEqual([SHIPMENT_TOTAL]);

    const url = by === 'seller' ? `/seller/shipments/${world.shipment._id}/goods-returned` : `/admin/shipments/${world.shipment._id}/goods-returned`;
    const actor = by === 'seller' ? world.user : world.admin;
    await ok(actor, url);
    await ok(actor, url);
    expect(await stock(world.product)).toEqual(RESTOCKED);
  });
});

describe('rider assignment', () => {
  it('a rejected offer goes to the next rider', async () => {
    const world = await placeOrder();
    const first = await makeRider();
    const second = await makeRider({ offsetLat: 0.005 });
    await sellerDoes(world, 'accept');
    await offerFor(world.shipment, first);
    expect((await riderDoes(first, world, 'reject')).status).toBe(200);
    await offerFor(world.shipment, second);
  });

  it('an ignored offer times out and goes to the next rider', async () => {
    await Setting.create({ key: 'rider', value: { offerTimeoutSec: 1, offerRadiusKmSteps: [2, 4, 6], basePayPaise: 2500, perKmPaise: 600 } });
    const world = await placeOrder();
    const first = await makeRider();
    const second = await makeRider({ offsetLat: 0.005 });
    await sellerDoes(world, 'accept');
    await waitFor(async () => (await reload(world.shipment)).assignment?.offers?.some((o) => String(o.riderId) === String(second.rider._id)), { label: 'the second offer' });
    expect((await riderDoes(first, world, 'accept')).status).toBe(409);
  });

  it('with no rider around it is marked unassigned, then an admin assigns one', async () => {
    const world = await placeOrder();
    await sellerDoes(world, 'accept');
    await waitFor(async () => (await reload(world.shipment)).assignment?.state === 'UNASSIGNED', { label: 'UNASSIGNED' });
    const who = await makeRider();
    await ok(world.admin, `/admin/shipments/${world.shipment._id}/assign-rider`, { riderId: String(who.rider._id) });
    expect(String((await reload(world.shipment)).riderId)).toBe(String(who.rider._id));
  });

  it('two riders cannot take the same shipment', async () => {
    const world = await placeOrder();
    await sellerDoes(world, 'accept');
    await waitFor(async () => (await reload(world.shipment)).assignment?.state === 'UNASSIGNED', { label: 'UNASSIGNED' });
    const [a, b] = [await makeRider(), await makeRider()];
    const url = `/admin/shipments/${world.shipment._id}/assign-rider`;
    const results = await Promise.all([post(world.admin, url, { riderId: String(a.rider._id) }), post(world.admin, url, { riderId: String(b.rider._id) })]);
    expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
    expect((await Rider.countDocuments({ availability: 'busy' }))).toBe(1);
  });

  it('a rider who releases before pickup is replaced', async () => {
    const world = await placeOrder();
    const first = await makeRider();
    await toReady(world, first);
    const second = await makeRider({ offsetLat: 0.005 });
    expect((await riderDoes(first, world, 'release', { reason: 'Flat tyre' })).status).toBe(200);
    expect((await riderDoes(first, world, 'release', { reason: 'Flat tyre' })).status).toBe(200);
    expect((await rider(first)).availability).toBe('online');
    await offerFor(world.shipment, second);
  });

  it('a lost rider search is restarted by the watchdog', async () => {
    const world = await placeOrder();
    await Shipment.updateOne({ _id: world.shipment._id }, { status: 'ACCEPTED' });
    const who = await makeRider();
    await age(world.shipment, 5);
    await runWatchdog();
    await offerFor(world.shipment, who);
  });

  it('an admin can take the rider off a stuck shipment', async () => {
    const world = await placeOrder();
    const who = await makeRider();
    await toReady(world, who);
    await ok(world.admin, `/admin/shipments/${world.shipment._id}/unassign-rider`, { reason: 'Not responding' });
    expect((await reload(world.shipment)).riderId).toBeNull();
    expect((await rider(who)).availability).toBe('online');
  });
});

describe('handover mistakes', () => {
  it('a wrong pickup code, OTP or cash amount moves nothing', async () => {
    const world = await placeOrder();
    const who = await makeRider();
    await toReady(world, who);
    expect((await riderDoes(who, world, 'pickup', { code: '0000' })).body.error.code).toBe('BAD_CODE');
    await riderDoes(who, world, 'pickup', { code: PICKUP_CODE });
    expect((await riderDoes(who, world, 'deliver', { otp: '0000', codAmountPaise: SHIPMENT_TOTAL })).body.error.code).toBe('BAD_OTP');
    expect((await deliver(who, world, { codAmountPaise: 1 })).body.error.code).toBe('COD_AMOUNT');
    expect((await reload(world.shipment)).status).toBe('PICKED_UP');
  });

  it('locks after five wrong OTPs, even against parallel guesses, until an admin resets', async () => {
    const world = await placeOrder({ method: 'ONLINE' });
    const who = await makeRider();
    await toPickedUp(world, who);
    const guesses = await Promise.all(Array.from({ length: 12 }, () => riderDoes(who, world, 'deliver', { otp: '0000' })));
    expect(guesses.filter((res) => res.body.error.code === 'BAD_OTP')).toHaveLength(5);
    expect((await deliver(who, world)).body.error.code).toBe('CODE_LOCKED');
    await ok(world.admin, `/admin/shipments/${world.shipment._id}/reset-codes`, { reason: 'Verified by phone' });
    expect((await deliver(who, world)).status).toBe(200);
  });

  it('a double tap on deliver settles only once', async () => {
    const world = await placeOrder();
    const who = await makeRider();
    await toPickedUp(world, who);
    await Promise.all([deliver(who, world, { codAmountPaise: SHIPMENT_TOTAL }), deliver(who, world, { codAmountPaise: SHIPMENT_TOTAL })]);
    expect((await deliver(who, world, { codAmountPaise: SHIPMENT_TOTAL })).status).toBe(200);
    expect(await stock(world.product)).toEqual(SOLD);
    expect((await rider(who)).cashInHandPaise).toBe(SHIPMENT_TOTAL);
    expect(await LedgerEntry.countDocuments({ type: 'seller_earning' })).toBe(1);
  });

  it('a retried accept succeeds instead of saying the offer is gone', async () => {
    const world = await placeOrder();
    const who = await makeRider();
    await sellerDoes(world, 'accept');
    await offerFor(world.shipment, who);
    expect((await riderDoes(who, world, 'accept')).status).toBe(200);
    expect((await riderDoes(who, world, 'accept')).status).toBe(200);
    expect(String((await reload(world.shipment)).riderId)).toBe(String(who.rider._id));
  });

  it('a resent request with the same key is answered once, so a wrong OTP counts once', async () => {
    const world = await placeOrder({ method: 'ONLINE' });
    const who = await makeRider();
    await toPickedUp(world, who);
    const headers = { 'Idempotency-Key': 'scenario-retry-0001' };
    for (let i = 0; i < 8; i += 1) {
      expect((await riderDoes(who, world, 'deliver', { otp: '0000' }, headers)).body.error.code).toBe('BAD_OTP');
    }
    // Eight sends, one attempt: the code is not locked.
    expect((await deliver(who, world)).status).toBe(200);
  });

  it('a step out of order is refused', async () => {
    const world = await placeOrder();
    const who = await makeRider();
    await sellerDoes(world, 'accept');
    await offerFor(world.shipment, who);
    await riderDoes(who, world, 'accept');
    expect((await riderDoes(who, world, 'pickup', { code: PICKUP_CODE })).status).toBe(409);
  });
});

describe('location', () => {
  const at = (ts, offsetLat = 0) => ({ lat: h.STORE_POINT.lat + offsetLat, lng: h.STORE_POINT.lng, ts });
  const farEvents = () => DeliveryEvent.find({ type: 'HANDOVER_FAR' }).lean();

  it('takes points buffered while offline, once, and only the newest moves the rider', async () => {
    const world = await placeOrder();
    const who = await makeRider();
    await toPickedUp(world, who);
    const now = Date.now();
    const points = [at(now - 120_000), at(now - 90_000), at(now - 1000)];
    const first = await ok(who.user, '/rider/location', { points });
    expect(first).toEqual({ live: true, stored: 2 });
    const count = await RiderLocationLog.countDocuments();
    expect((await ok(who.user, '/rider/location', { points })).stored).toBe(0);
    expect(await RiderLocationLog.countDocuments()).toBe(count);
  });

  it('notes a handover made far from the shop or door, without blocking it', async () => {
    const world = await placeOrder();
    const who = await makeRider();
    await toReady(world, who);
    await ok(who.user, '/rider/location', { points: [at(Date.now(), 0.01)] });
    expect((await riderDoes(who, world, 'pickup', { code: PICKUP_CODE })).status).toBe(200);
    expect((await deliver(who, world, { codAmountPaise: SHIPMENT_TOTAL })).status).toBe(200);
    expect((await farEvents()).map((e) => e.meta.step).sort()).toEqual(['deliver', 'pickup']);
  });

  it('notes nothing for a handover in the right place', async () => {
    const world = await placeOrder();
    const who = await makeRider();
    await toPickedUp(world, who);
    await deliver(who, world, { codAmountPaise: SHIPMENT_TOTAL });
    expect(await farEvents()).toEqual([]);
  });
});

describe('what the rider is told', () => {
  const current = async (who) => (await get(who.user, '/rider/current')).body.data;

  it('sees only the shop on an offer', async () => {
    const world = await placeOrder();
    const who = await makeRider();
    await sellerDoes(world, 'accept');
    await offerFor(world.shipment, who);
    const { offer } = await current(who);
    expect(offer.pickup).toMatchObject({ name: 'Store', line1: '1 Road' });
    expect(JSON.stringify(offer)).not.toMatch(/Asha|Buyer street|9111111111|9000000000/);
  });

  it('gets both addresses and phone numbers during the trip, and loses them after', async () => {
    const world = await placeOrder();
    const who = await makeRider();
    await toPickedUp(world, who);
    const { shipment } = await current(who);
    expect(shipment.pickup).toMatchObject({ name: 'Store', phone: '9000000000', line1: '1 Road' });
    expect(shipment.dropoff).toMatchObject({ name: 'Asha', phone: '9111111111', line1: 'Buyer street', pincode: '400002' });
    expect(shipment.dropoff.location.coordinates).toHaveLength(2);
    const delivered = await deliver(who, world, { codAmountPaise: SHIPMENT_TOTAL });
    expect(JSON.stringify(delivered.body)).not.toContain('9111111111');
    expect((await current(who)).shipment).toBeNull();
  });

  it('tells another rider nothing', async () => {
    const world = await placeOrder();
    const who = await makeRider();
    const other = await makeRider({ offsetLat: 0.01 });
    await toReady(world, who);
    expect(JSON.stringify(await current(other))).not.toMatch(/9111111111|Buyer street/);
  });
});

describe('failed delivery', () => {
  it('online: full refund at once, stock only when the shopkeeper says it is back', async () => {
    const world = await placeOrder({ method: 'ONLINE' });
    const who = await makeRider();
    await toPickedUp(world, who);
    expect((await fail(who, world)).status).toBe(200);
    expect(refunded()).toEqual([SHIPMENT_TOTAL]);
    expect(await stock(world.product)).toEqual(RESERVED);
    expect((await rider(who)).availability).toBe('online');
    expect((await order(world)).status).toBe('FAILED');

    await sellerDoes(world, 'goods-returned');
    expect(await stock(world.product)).toEqual(RESTOCKED);
  });

  it('COD: no money moves', async () => {
    const world = await placeOrder();
    const who = await makeRider();
    await toPickedUp(world, who);
    await fail(who, world);
    expect(gateway.refund).not.toHaveBeenCalled();
    expect((await rider(who)).cashInHandPaise).toBe(0);
  });

  it('another shop cannot mark the goods returned', async () => {
    const world = await placeOrder();
    const who = await makeRider();
    await toPickedUp(world, who);
    await fail(who, world);
    const other = await h.makeSeller();
    expect((await post(other.user, `/seller/shipments/${world.shipment._id}/goods-returned`)).status).toBe(404);
    expect(await stock(world.product)).toEqual(RESERVED);
  });

  it('a refund the gateway rejects is retried by the reconcile job', async () => {
    const world = await placeOrder({ method: 'ONLINE' });
    const who = await makeRider();
    await toPickedUp(world, who);
    gateway.refund.mockRejectedValueOnce(new Error('gateway down'));
    await fail(who, world);
    expect((await payment(world)).refunds[0].status).toBe('failed');
    await runReconcile();
    expect((await payment(world)).refunds[0].status).toBe('processed');
    expect((await payment(world)).status).toBe('refunded');
  });
});

describe('returns after delivery', () => {
  it('an approved return refunds the buyer and reverses the seller earning', async () => {
    const world = await placeOrder({ method: 'ONLINE' });
    const who = await makeRider();
    await toPickedUp(world, who);
    await deliver(who, world);
    const asked = await requestReturn(String(world.buyer._id), { shipmentId: String(world.shipment._id), reason: 'Spoilt' });
    await decideReturn(String(asked._id), true, String(world.user._id), 'seller');
    expect((await reload(world.shipment)).status).toBe('RETURNED');
    expect(refunded()).toEqual([SHIPMENT_TOTAL]);
    expect(await balancePaise('seller', String(world.seller._id))).toBe(0);
  });
});

describe('money repair and cash', () => {
  it('posts a ledger that never ran, and refunds a cancellation that never refunded', async () => {
    const delivered = await placeOrder();
    await Shipment.updateOne({ _id: delivered.shipment._id }, { status: 'DELIVERED', deliveredAt: new Date() });
    const cancelled = await placeOrder({ method: 'ONLINE' });
    await Shipment.updateOne({ _id: cancelled.shipment._id }, { status: 'CANCELLED' });
    await runReconcile();
    await runReconcile();
    expect(await balancePaise('seller', String(delivered.seller._id))).toBe(18_000);
    expect(refunded()).toEqual([SHIPMENT_TOTAL]);
  });

  it('a remittance cannot exceed the cash a rider holds', async () => {
    const world = await placeOrder();
    const who = await makeRider();
    await toPickedUp(world, who);
    await deliver(who, world, { codAmountPaise: SHIPMENT_TOTAL });
    const actor = { actorId: String(world.admin._id), ip: '127.0.0.1' };
    await expect(recordRemittance(String(who.rider._id), SHIPMENT_TOTAL + 1, actor, '')).rejects.toBeTruthy();
    await recordRemittance(String(who.rider._id), SHIPMENT_TOTAL, actor, '');
    expect((await rider(who)).cashInHandPaise).toBe(0);
  });
});

describe('rider payouts', () => {
  const PAY = 3100; // base 2500 plus 600 for the one kilometre
  const batch = (world) => post(world.admin, '/admin/payouts', { periodStart: '2026-01-01', periodEnd: '2027-01-01' });
  const riderRows = (res) => res.body.data.filter((row) => row.accountType === 'rider');
  const earnings = async (who) => (await get(who.user, '/rider/earnings')).body.data;

  async function delivered(method = 'ONLINE') {
    const world = await placeOrder({ method });
    const who = await makeRider();
    await toPickedUp(world, who);
    await deliver(who, world, method === 'COD' ? { codAmountPaise: SHIPMENT_TOTAL } : {});
    return { world, who };
  }

  it('owes the rider once, and paying it clears the balance', async () => {
    const { world, who } = await delivered();
    const [payout] = riderRows(await batch(world));
    expect(payout.amountPaise).toBe(PAY);
    expect(riderRows(await batch(world))).toEqual([]);
    await ok(world.admin, `/admin/payouts/${payout._id}/paid`, { utr: 'UTR1' });
    await ok(world.admin, `/admin/payouts/${payout._id}/paid`, { utr: 'UTR1' });
    const mine = await earnings(who);
    expect(mine.balancePaise).toBe(0);
    expect(mine.payouts).toEqual([expect.objectContaining({ amountPaise: PAY, status: 'paid', utr: 'UTR1' })]);
    expect(riderRows(await batch(world))).toEqual([]);
  });

  it('takes undeposited cash off first, and pays once it is handed in', async () => {
    const { world, who } = await delivered('COD');
    expect(riderRows(await batch(world))).toEqual([]);
    await recordRemittance(String(who.rider._id), SHIPMENT_TOTAL, { actorId: String(world.admin._id), ip: '127.0.0.1' }, '');
    expect(riderRows(await batch(world)).map((row) => row.amountPaise)).toEqual([PAY]);
  });

  it('keeps the UPI ID encrypted and shows it in full only to an admin paying it', async () => {
    const { world, who } = await delivered();
    const put = (upiId) => request(h.app).put('/api/v1/rider/payout-method').set('Cookie', h.cookie(who.user)).send({ upiId });
    expect((await put('not-a-upi')).status).toBe(400);
    expect((await put('ravi.k@okbank')).body.data.upiId).toBe('ra***@okbank');
    const stored = await Rider.collection.findOne({ _id: who.rider._id });
    expect(stored.payoutUpiEnc).not.toContain('ravi');

    const [payout] = riderRows(await batch(world));
    const open = riderRows(await get(world.admin, '/admin/payouts'))[0];
    expect(open.payTo.upiId).toBe('ravi.k@okbank');
    await ok(world.admin, `/admin/payouts/${payout._id}/paid`, { utr: 'UTR2' });
    expect(riderRows(await get(world.admin, '/admin/payouts'))[0].payTo).toBeUndefined();

    for (const url of ['/rider/current', '/rider/earnings']) {
      expect(JSON.stringify((await get(who.user, url)).body)).not.toMatch(/ravi|payoutUpiEnc/);
    }
  });

  it('two batches at once never owe the same money twice', async () => {
    const { world, who } = await delivered();
    await Promise.all([batch(world), batch(world)]);
    expect((await earnings(who)).payouts).toHaveLength(1);
  });
});

describe('operations', () => {
  it('lists stuck shipments for admins only', async () => {
    const world = await placeOrder();
    await age(world.shipment, 10);
    const rows = (await get(world.admin, '/admin/ops/stuck')).body.data;
    expect(rows.map((row) => row.rule)).toContain('seller_silent');
    expect((await get(world.buyer, '/admin/ops/stuck')).status).toBe(403);
  });

  it('raises a late alert once', async () => {
    const world = await placeOrder();
    await toPickedUp(world, await makeRider());
    await age(world.shipment, 120);
    await runWatchdog();
    await age(world.shipment, 120);
    await runWatchdog();
    expect(await DeliveryEvent.countDocuments({ type: 'WATCHDOG_ACTION', shipmentId: world.shipment._id })).toBe(1);
  });

  it('reports ready and serves metrics only with the token', async () => {
    const ready = await request(h.app).get('/api/v1/health/ready');
    expect(ready.status, JSON.stringify(ready.body)).toBe(200);
    expect((await request(h.app).get('/metrics')).status).toBe(404);
    const metrics = await request(h.app).get('/metrics').set('Authorization', 'Bearer scenario-metrics-token');
    expect(metrics.text).toContain('queue_jobs');
  });
});
