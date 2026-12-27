import mongoose from 'mongoose';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  shipment: { updateOne: vi.fn(), findById: vi.fn(), findOne: vi.fn(), find: vi.fn() },
  seller: { findById: vi.fn(), findOne: vi.fn() },
  order: { updateOne: vi.fn() },
  restockLine: vi.fn(),
  settleLine: vi.fn(),
  notifyUser: vi.fn(),
  refundShipmentIfPaid: vi.fn(),
  releaseRider: vi.fn(),
  postDeliveryLedger: vi.fn(),
  reverseDeliveryLedger: vi.fn(),
  enqueueAssignment: vi.fn(),
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
  recordEvent: vi.fn(),
}));

vi.mock('../deliveryEvents/service.js', async () => {
  const { EVENT } = await import('../deliveryEvents/types.js');
  return { EVENT, recordEvent: h.recordEvent };
});

vi.mock('../../utils/logger.js', () => ({ logger: h.logger }));
vi.mock('../audit/service.js', () => ({ writeAudit: vi.fn() }));
vi.mock('../cart/service.js', () => ({ restockLine: h.restockLine, settleLine: h.settleLine }));
vi.mock('../notifications/service.js', () => ({ notifyUser: h.notifyUser }));
vi.mock('../orders/model.js', () => ({ Shipment: h.shipment, Order: h.order }));
vi.mock('../sellers/model.js', () => ({ Seller: h.seller }));
vi.mock('../../sockets/hub.js', () => ({ emitRoom: vi.fn() }));
vi.mock('../payments/refunds.js', () => ({ refundShipmentIfPaid: h.refundShipmentIfPaid }));
vi.mock('../riders/model.js', () => ({ Rider: { findById: () => ({ select: () => ({ lean: async () => ({ userId: 'user9' }) }) }) } }));
vi.mock('../riders/claim.js', () => ({ releaseRider: h.releaseRider }));
vi.mock('../ledger/service.js', () => ({ postDeliveryLedger: h.postDeliveryLedger, reverseDeliveryLedger: h.reverseDeliveryLedger }));
vi.mock('../settings/service.js', () => ({ getSetting: vi.fn() }));
vi.mock('../../jobs/sellerAccept.js', () => ({ scheduleSellerAccept: vi.fn() }));
vi.mock('../../jobs/assignment.js', () => ({ enqueueAssignment: h.enqueueAssignment }));

const { adminMarkGoodsReturned, awaitsReturn, markGoodsReturned, transitionShipment, toShipmentView } = await import('./service.js');

const saved = (status, extra = {}) => ({
  _id: 'ship1',
  orderId: 'ord1',
  storeId: 'store1',
  sellerId: 'sel1',
  buyerId: 'buy1',
  riderId: 'rid1',
  shipmentNumber: 'QB1-1',
  items: [{ productId: 'p1', sku: 's1', qty: 2 }],
  status,
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.shipment.updateOne.mockResolvedValue({ modifiedCount: 1 });
  h.shipment.find.mockReturnValue({ select: () => ({ lean: async () => [{ status: 'DELIVERED' }] }) });
  h.order.updateOne.mockResolvedValue({ modifiedCount: 1 });
  h.postDeliveryLedger.mockResolvedValue(undefined);
  h.refundShipmentIfPaid.mockResolvedValue(null);
  h.enqueueAssignment.mockResolvedValue(undefined);
  h.recordEvent.mockResolvedValue(undefined);
});

describe('transitionShipment', () => {
  it('moves the shipment with one conditional write and returns the saved document', async () => {
    const fresh = saved('DELIVERED');
    h.shipment.findById.mockResolvedValue(fresh);

    const result = await transitionShipment({ _id: 'ship1', status: 'PICKED_UP' }, 'DELIVERED', 'rider', 'user1', '', { cod: { amountPaise: 500 } });

    const [filter, update] = h.shipment.updateOne.mock.calls[0];
    expect(filter).toEqual({ _id: 'ship1', status: 'PICKED_UP' });
    expect(update.$set).toMatchObject({ status: 'DELIVERED', cod: { amountPaise: 500 } });
    expect(update.$set.deliveredAt).toBeInstanceOf(Date);
    expect(update.$push.timeline).toMatchObject({ status: 'DELIVERED', by: 'user1' });
    expect(result).toBe(fresh);
    expect(h.order.updateOne).toHaveBeenCalledWith({ _id: 'ord1' }, { status: 'COMPLETED' });
  });

  it('refunds a failed delivery in full for that shipment, without restocking', async () => {
    const failed = saved('DELIVERY_FAILED');
    h.shipment.findById.mockResolvedValue(failed);
    await transitionShipment({ _id: 'ship1', status: 'PICKED_UP' }, 'DELIVERY_FAILED', 'rider', 'user1', 'Customer unreachable');
    expect(h.refundShipmentIfPaid).toHaveBeenCalledWith(failed, 'Customer unreachable');
    expect(h.restockLine).not.toHaveBeenCalled();
    expect(h.reverseDeliveryLedger).not.toHaveBeenCalled();
  });

  it('records a TRANSITION event on success and TRANSITION_REJECTED when it loses or is illegal', async () => {
    h.shipment.findById.mockResolvedValue(saved('DELIVERED'));
    await transitionShipment({ _id: 'ship1', orderId: 'ord1', status: 'PICKED_UP' }, 'DELIVERED', 'rider', 'user1');
    expect(h.recordEvent).toHaveBeenCalledWith('TRANSITION', expect.objectContaining({ shipmentId: 'ship1', from: 'PICKED_UP', to: 'DELIVERED' }));

    h.recordEvent.mockClear();
    h.shipment.updateOne.mockResolvedValue({ modifiedCount: 0 });
    await expect(transitionShipment({ _id: 'ship1', status: 'PICKED_UP' }, 'DELIVERED', 'rider', 'user1')).rejects.toBeTruthy();
    expect(h.recordEvent).toHaveBeenCalledWith('TRANSITION_REJECTED', expect.objectContaining({ severity: 'warn' }));

    h.recordEvent.mockClear();
    await expect(transitionShipment({ _id: 'ship1', status: 'PLACED' }, 'DELIVERED', 'rider', 'user1')).rejects.toBeTruthy();
    expect(h.recordEvent).toHaveBeenCalledWith('TRANSITION_REJECTED', expect.objectContaining({ meta: { reason: 'illegal' } }));
  });

  it('frees the rider, settles stock and posts the ledger on delivery', async () => {
    h.shipment.findById.mockResolvedValue(saved('DELIVERED'));
    await transitionShipment({ _id: 'ship1', status: 'PICKED_UP' }, 'DELIVERED', 'rider', 'user1');
    expect(h.releaseRider).toHaveBeenCalledWith('rid1', 'ship1');
    expect(h.settleLine).toHaveBeenCalledWith({ productId: 'p1', sku: 's1', qty: 2 });
    expect(h.postDeliveryLedger).toHaveBeenCalledTimes(1);
  });

  it('loses cleanly when another request already moved the shipment: 409 and no follow-up steps', async () => {
    h.shipment.updateOne.mockResolvedValue({ modifiedCount: 0 });

    await expect(transitionShipment({ _id: 'ship1', status: 'PICKED_UP' }, 'DELIVERED', 'rider', 'user1')).rejects.toMatchObject({
      code: 'ILLEGAL_TRANSITION',
      status: 409,
    });

    expect(h.postDeliveryLedger).not.toHaveBeenCalled();
    expect(h.refundShipmentIfPaid).not.toHaveBeenCalled();
    expect(h.releaseRider).not.toHaveBeenCalled();
    expect(h.settleLine).not.toHaveBeenCalled();
    expect(h.order.updateOne).not.toHaveBeenCalled();
  });

  it('rejects a move the state machine does not allow without writing anything', async () => {
    await expect(transitionShipment({ _id: 'ship1', status: 'PLACED' }, 'DELIVERED', 'rider', 'user1')).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
    expect(h.shipment.updateOne).not.toHaveBeenCalled();
  });

  it('logs a failed ledger post instead of hiding it, and the delivery still stands', async () => {
    h.shipment.findById.mockResolvedValue(saved('DELIVERED'));
    h.postDeliveryLedger.mockRejectedValue(new Error('db blip'));

    await expect(transitionShipment({ _id: 'ship1', status: 'PICKED_UP' }, 'DELIVERED', 'rider', 'user1')).resolves.toBeTruthy();

    expect(h.logger.error).toHaveBeenCalledWith(expect.objectContaining({ shipmentId: 'ship1', to: 'DELIVERED' }), 'delivery ledger post failed');
  });

  it('logs a failed refund and a failed assignment enqueue instead of hiding them', async () => {
    h.shipment.findById.mockResolvedValueOnce(saved('CANCELLED'));
    h.refundShipmentIfPaid.mockRejectedValue(new Error('gateway'));
    await transitionShipment({ _id: 'ship1', status: 'PLACED' }, 'CANCELLED', 'buyer', 'buy1', 'Changed my mind');
    expect(h.logger.error).toHaveBeenCalledWith(expect.objectContaining({ to: 'CANCELLED' }), 'shipment refund failed');

    h.shipment.findById.mockResolvedValueOnce(saved('ACCEPTED'));
    h.enqueueAssignment.mockRejectedValue(new Error('redis down'));
    await transitionShipment({ _id: 'ship1', status: 'PLACED' }, 'ACCEPTED', 'seller', 'sel1');
    expect(h.logger.error).toHaveBeenCalledWith(expect.objectContaining({ to: 'ACCEPTED' }), 'could not enqueue rider assignment');
  });

  it('refunds only this shipment and puts the stock back when an early shipment is cancelled', async () => {
    const current = saved('CANCELLED');
    h.shipment.findById.mockResolvedValue(current);
    await transitionShipment({ _id: 'ship1', status: 'PLACED' }, 'CANCELLED', 'buyer', 'buy1', 'Changed my mind');
    expect(h.restockLine).toHaveBeenCalledWith(null, { productId: 'p1', sku: 's1', qty: 2 });
    expect(h.refundShipmentIfPaid).toHaveBeenCalledWith(current, 'Changed my mind');
    expect(h.releaseRider).toHaveBeenCalled();
  });
});

describe('toShipmentView', () => {
  const full = { ...saved('PICKED_UP'), pickupCode: '1111', deliveryOtp: '2222', cod: { amountPaise: 9900 }, deliveryMode: 'EXPRESS' };

  it('never shows the rider the pickup code or the delivery OTP, but shows the cash to collect', () => {
    const view = toShipmentView(full, 'rider');
    expect(view.pickupCode).toBeUndefined();
    expect(view.deliveryOtp).toBeUndefined();
    expect(view.codAmountPaise).toBe(9900);
    expect(JSON.stringify(view)).not.toMatch(/1111|2222/);
  });

  it('still shows each party only its own code', () => {
    expect(toShipmentView(full, 'buyer').deliveryOtp).toBe('2222');
    expect(toShipmentView(full, 'buyer').pickupCode).toBeUndefined();
    expect(toShipmentView(full, 'seller').pickupCode).toBe('1111');
    expect(toShipmentView(full, 'seller').deliveryOtp).toBeUndefined();
    expect(toShipmentView(full, 'buyer').codAmountPaise).toBeUndefined();
  });
});

describe('markGoodsReturned', () => {
  const session = { withTransaction: async (work) => work(), endSession: vi.fn() };
  const id = 'a'.repeat(24);

  beforeEach(() => {
    vi.spyOn(mongoose, 'startSession').mockResolvedValue(session);
    h.seller.findOne.mockReturnValue({ lean: async () => ({ _id: 'sel1' }) });
    h.shipment.findById.mockResolvedValue(saved('DELIVERY_FAILED'));
  });

  it('restocks once the seller confirms, inside one transaction', async () => {
    h.shipment.findOne.mockResolvedValue(saved('DELIVERY_FAILED'));
    await markGoodsReturned('user1', id);
    expect(h.restockLine).toHaveBeenCalledWith(session, { productId: 'p1', sku: 's1', qty: 2 });
  });

  it('does not restock a second time', async () => {
    h.shipment.findOne.mockResolvedValue(saved('DELIVERY_FAILED'));
    h.shipment.updateOne.mockResolvedValue({ modifiedCount: 0 });
    await markGoodsReturned('user1', id);
    expect(h.restockLine).not.toHaveBeenCalled();
  });

  it('lets an admin restore stock for a shipment cancelled after pickup', async () => {
    h.shipment.findById.mockResolvedValue(saved('CANCELLED', { timeline: [{ status: 'PICKED_UP' }, { status: 'CANCELLED' }] }));
    await adminMarkGoodsReturned(id, { actorId: 'admin1', ip: '1.1.1.1' });
    expect(h.restockLine).toHaveBeenCalledTimes(1);
  });

  it('only counts goods that left the shop unsold', () => {
    const trail = (status, ...statuses) => ({ status, timeline: statuses.map((s) => ({ status: s })) });
    expect(awaitsReturn(trail('REJECTED', 'PICKED_UP', 'REJECTED'))).toBe(true);
    expect(awaitsReturn(trail('CANCELLED', 'READY_FOR_PICKUP', 'CANCELLED'))).toBe(false);
    expect(awaitsReturn(trail('CANCELLED', 'PICKED_UP', 'DELIVERED', 'CANCELLED'))).toBe(false);
  });

  it('refuses a shipment that did not fail delivery', async () => {
    h.shipment.findOne.mockResolvedValue(saved('PICKED_UP'));
    await expect(markGoodsReturned('user1', id)).rejects.toMatchObject({ code: 'NOTHING_TO_RETURN' });
    expect(h.restockLine).not.toHaveBeenCalled();
  });
});
