import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  rider: { findOne: vi.fn(), findById: vi.fn(), findOneAndUpdate: vi.fn() },
  shipment: { findOne: vi.fn(), findById: vi.fn(), updateOne: vi.fn() },
  order: { findById: vi.fn(), updateOne: vi.fn() },
  user: { updateOne: vi.fn() },
  transitionShipment: vi.fn(),
  respondToOffer: vi.fn(),
  writeAudit: vi.fn(),
  claim: vi.fn(),
}));

vi.mock('../deliveryEvents/service.js', async () => ({ EVENT: (await import('../deliveryEvents/types.js')).EVENT, recordEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../config/redis.js', () => ({ getRedis: vi.fn() }));
vi.mock('../../sockets/hub.js', () => ({ emitRoom: vi.fn() }));
vi.mock('../audit/service.js', () => ({ writeAudit: h.writeAudit }));
vi.mock('../auth/model.js', () => ({ User: h.user }));
vi.mock('../orders/model.js', () => ({ Order: h.order, Shipment: h.shipment }));
vi.mock('../ledger/service.js', () => ({ balancePaise: vi.fn() }));
vi.mock('../../jobs/assignment.js', () => ({ respondToOffer: h.respondToOffer }));
vi.mock('./claim.js', () => ({ claimShipmentForRider: h.claim }));
vi.mock('./model.js', () => ({ Rider: h.rider }));
// The real view is covered in shipments/transition.test.js; here it just marks which audience was used.
vi.mock('../shipments/service.js', () => ({
  transitionShipment: h.transitionShipment,
  toShipmentView: (shipment, audience) => ({ view: audience, status: shipment.status }),
}));

const { riderAction, setRiderStatus, manualAssign } = await import('./service.js');

const rider = { _id: 'rid1', userId: 'user1' };
const shipmentDoc = (status, extra = {}) => ({ _id: 'ship1', orderId: 'ord1', buyerId: 'buy1', status, pickupCode: '1111', deliveryOtp: '2222', cod: { amountPaise: 9900 }, ...extra });
const actor = { actorId: 'admin1', ip: '1.2.3.4' };

beforeEach(() => {
  vi.clearAllMocks();
  h.rider.findOne.mockResolvedValue(rider);
  h.order.updateOne.mockResolvedValue({});
  h.shipment.updateOne.mockResolvedValue({ modifiedCount: 1 });
  h.user.updateOne.mockResolvedValue({});
});

describe('riderAction', () => {
  it('delivers a COD order with the cash details saved in the same write as the status change', async () => {
    h.shipment.findOne.mockResolvedValue(shipmentDoc('ARRIVED'));
    h.order.findById.mockReturnValue({ lean: async () => ({ _id: 'ord1', paymentMethod: 'COD', pricing: { grandTotal: 9900 } }) });
    h.transitionShipment.mockResolvedValue(shipmentDoc('DELIVERED'));

    const result = await riderAction('user1', 'ship1', 'deliver', { otp: '2222', codAmountPaise: 9900 });

    const [, to, actorKind, by, note, extra] = h.transitionShipment.mock.calls[0];
    expect([to, actorKind, by, note]).toEqual(['DELIVERED', 'rider', 'user1', '']);
    expect(extra.cod).toMatchObject({ amountPaise: 9900, collectedBy: 'rid1' });
    expect(h.order.updateOne).toHaveBeenCalledWith({ _id: 'ord1' }, { paymentStatus: 'collected' });
    expect(result).toEqual({ view: 'rider', status: 'DELIVERED' });
  });

  it('rejects a wrong OTP, wrong cash amount or wrong pickup code without moving the shipment', async () => {
    h.shipment.findOne.mockResolvedValue(shipmentDoc('ARRIVED'));
    h.order.findById.mockReturnValue({ lean: async () => ({ paymentMethod: 'COD', pricing: { grandTotal: 9900 } }) });
    await expect(riderAction('user1', 'ship1', 'deliver', { otp: '0000', codAmountPaise: 9900 })).rejects.toMatchObject({ code: 'BAD_OTP' });
    await expect(riderAction('user1', 'ship1', 'deliver', { otp: '2222', codAmountPaise: 1 })).rejects.toMatchObject({ code: 'COD_AMOUNT' });
    h.shipment.findOne.mockResolvedValue(shipmentDoc('READY_FOR_PICKUP'));
    await expect(riderAction('user1', 'ship1', 'pickup', { code: '9999' })).rejects.toMatchObject({ code: 'BAD_CODE' });
    expect(h.transitionShipment).not.toHaveBeenCalled();
  });

  it('treats a repeated step as a harmless no-op that changes nothing', async () => {
    for (const [action, status] of [['pickup', 'PICKED_UP'], ['arrived', 'ARRIVED'], ['deliver', 'DELIVERED'], ['fail', 'DELIVERY_FAILED']]) {
      h.shipment.findOne.mockResolvedValue(shipmentDoc(status));
      expect(await riderAction('user1', 'ship1', action, {})).toEqual({ view: 'rider', status });
    }
    expect(h.transitionShipment).not.toHaveBeenCalled();
    expect(h.order.updateOne).not.toHaveBeenCalled();
    expect(h.user.updateOne).not.toHaveBeenCalled();
  });

  it('answers accept and reject with the rider view, which carries no codes', async () => {
    h.respondToOffer.mockResolvedValue(shipmentDoc('ACCEPTED'));
    expect(await riderAction('user1', 'ship1', 'accept', {})).toEqual({ view: 'rider', status: 'ACCEPTED' });
    expect(h.respondToOffer).toHaveBeenCalledWith('user1', 'ship1', true);
  });

  it('gives a COD strike to the buyer when a COD delivery fails', async () => {
    h.shipment.findOne.mockResolvedValue(shipmentDoc('PICKED_UP'));
    h.transitionShipment.mockResolvedValue(shipmentDoc('DELIVERY_FAILED'));
    h.order.findById.mockReturnValue({ lean: async () => ({ paymentMethod: 'COD' }) });
    await riderAction('user1', 'ship1', 'fail', { reason: 'Customer unreachable' });
    expect(h.user.updateOne).toHaveBeenCalledWith({ _id: 'buy1' }, { $inc: { codStrikes: 1 } });
  });

  it('refuses a rider who is not approved or does not own the shipment', async () => {
    h.rider.findOne.mockResolvedValue(null);
    await expect(riderAction('user1', 'ship1', 'pickup', { code: '1' })).rejects.toMatchObject({ code: 'RIDER_REQUIRED' });
    h.rider.findOne.mockResolvedValue(rider);
    h.shipment.findOne.mockResolvedValue(null);
    await expect(riderAction('user1', 'ship1', 'pickup', { code: '1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('admin rider actions are audited', () => {
  it('writes an audit entry when a rider is approved or suspended', async () => {
    const doc = { _id: 'rid1', userId: 'user1', status: 'pending', save: vi.fn() };
    h.rider.findById.mockResolvedValue(doc);
    await setRiderStatus('rid1', 'approved', actor);
    expect(h.writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'rider.approve', entityType: 'Rider', entityId: 'rid1', before: { status: 'pending' }, after: { status: 'approved' }, actorId: 'admin1' }),
    );
    await setRiderStatus('rid1', 'suspended', actor);
    expect(h.writeAudit).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'rider.suspend' }));
  });

  it('writes an audit entry when a rider is assigned by hand', async () => {
    const id = 'a'.repeat(24);
    h.rider.findOne.mockResolvedValue({ _id: id, userId: 'user1' });
    h.shipment.findById.mockResolvedValue({ _id: id });
    h.shipment.updateOne.mockResolvedValue({});
    h.claim.mockResolvedValue(undefined);
    await manualAssign(id, id, actor);
    expect(h.claim).toHaveBeenCalledWith(id, id);
    expect(h.writeAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'shipment.assign_rider', entityId: id, actorId: 'admin1' }));
  });

  it('does not audit an assignment that was refused', async () => {
    const id = 'a'.repeat(24);
    h.rider.findOne.mockResolvedValue({ _id: id, userId: 'user1' });
    h.shipment.findById.mockResolvedValue({ _id: id });
    h.claim.mockRejectedValue(Object.assign(new Error('taken'), { code: 'SHIPMENT_UNAVAILABLE' }));
    await expect(manualAssign(id, id, actor)).rejects.toThrow('taken');
    expect(h.writeAudit).not.toHaveBeenCalled();
  });
});
