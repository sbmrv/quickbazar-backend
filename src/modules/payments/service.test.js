import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  payment: { findOne: vi.fn(), findOneAndUpdate: vi.fn(), updateOne: vi.fn() },
  order: { findById: vi.fn(), updateOne: vi.fn() },
  shipment: { find: vi.fn() },
  transitionShipment: vi.fn(),
  refundIfPaid: vi.fn(),
  writeAudit: vi.fn(),
}));

vi.mock('../deliveryEvents/service.js', async () => ({ EVENT: (await import('../deliveryEvents/types.js')).EVENT, recordEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../config/env.js', () => ({ env: { NODE_ENV: 'test' } }));
vi.mock('../../config/razorpay.js', () => ({ razorpayClient: () => null, razorpayKeyId: () => 'key' }));
vi.mock('../../utils/logger.js', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('../audit/service.js', () => ({ writeAudit: h.writeAudit }));
vi.mock('../orders/model.js', () => ({ Payment: h.payment, Order: h.order, Shipment: h.shipment }));
vi.mock('../shipments/service.js', () => ({ transitionShipment: h.transitionShipment }));
vi.mock('./refunds.js', () => ({
  CAPTURED_STATES: ['captured', 'partially_refunded', 'refunded'],
  refundIfPaid: h.refundIfPaid,
  refundShipmentIfPaid: vi.fn(),
  retryFailedRefunds: vi.fn(),
}));

const { capturePayment, failPayment, adminRefund } = await import('./service.js');

const pending = { _id: 'pay1', orderId: 'ord1', status: 'captured' };

beforeEach(() => {
  vi.clearAllMocks();
  h.payment.updateOne.mockResolvedValue({ modifiedCount: 1 });
  h.order.updateOne.mockResolvedValue({ modifiedCount: 1 });
});

describe('capturePayment', () => {
  it('claims the payment once and moves the unpaid shipments to PLACED', async () => {
    h.payment.findOneAndUpdate.mockResolvedValue(pending);
    h.order.findById.mockResolvedValue({ _id: 'ord1', status: 'PENDING_PAYMENT' });
    const shipments = [{ status: 'PAYMENT_PENDING' }, { status: 'PLACED' }];
    h.shipment.find.mockResolvedValue(shipments);

    await capturePayment('order_rzp', 'pay_rzp');

    const [filter] = h.payment.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ providerOrderId: 'order_rzp', status: { $nin: ['captured', 'partially_refunded', 'refunded'] } });
    expect(h.transitionShipment).toHaveBeenCalledTimes(1);
    expect(h.transitionShipment).toHaveBeenCalledWith(shipments[0], 'PLACED', 'system', 'system', 'Payment captured');
    expect(h.order.updateOne).toHaveBeenCalledWith({ _id: 'ord1' }, { paymentStatus: 'paid' });
    expect(h.order.updateOne).toHaveBeenCalledWith({ _id: 'ord1', status: 'PENDING_PAYMENT' }, { status: 'PLACED' });
    expect(h.refundIfPaid).not.toHaveBeenCalled();
  });

  it('does nothing when the capture was already handled', async () => {
    h.payment.findOneAndUpdate.mockResolvedValue(null);
    h.payment.findOne.mockResolvedValue({ ...pending, status: 'refunded' });

    const result = await capturePayment('order_rzp', 'pay_rzp');

    expect(result.status).toBe('refunded');
    expect(h.order.findById).not.toHaveBeenCalled();
    expect(h.transitionShipment).not.toHaveBeenCalled();
    expect(h.refundIfPaid).not.toHaveBeenCalled();
  });

  it('refunds a capture that arrives after the order was cancelled, and does not mark it paid', async () => {
    h.payment.findOneAndUpdate.mockResolvedValue(pending);
    h.order.findById.mockResolvedValue({ _id: 'ord1', status: 'CANCELLED' });

    await capturePayment('order_rzp', 'pay_rzp');

    expect(h.refundIfPaid).toHaveBeenCalledWith('ord1', expect.stringContaining('cancelled'), undefined, { key: 'late-capture' });
    expect(h.payment.updateOne.mock.calls[0][1].$push.events.type).toBe('payment.captured_late');
    expect(h.order.updateOne).not.toHaveBeenCalled();
    expect(h.transitionShipment).not.toHaveBeenCalled();
  });

  it('survives a failed late-capture refund so the webhook still succeeds', async () => {
    h.payment.findOneAndUpdate.mockResolvedValue(pending);
    h.order.findById.mockResolvedValue({ _id: 'ord1', status: 'CANCELLED' });
    h.refundIfPaid.mockRejectedValue(new Error('gateway down'));

    await expect(capturePayment('order_rzp', 'pay_rzp')).resolves.toBeTruthy();
  });

  it('returns null for an unknown provider order', async () => {
    h.payment.findOneAndUpdate.mockResolvedValue(null);
    h.payment.findOne.mockResolvedValue(null);
    expect(await capturePayment('nope', 'pay')).toBeNull();
  });
});

describe('failPayment', () => {
  it('leaves an already captured or refunded payment alone', async () => {
    for (const status of ['captured', 'partially_refunded', 'refunded']) {
      h.payment.findOne.mockResolvedValue({ status, save: vi.fn() });
      await failPayment('order_rzp');
    }
    expect(h.order.updateOne).not.toHaveBeenCalled();
    expect(h.transitionShipment).not.toHaveBeenCalled();
  });
});

describe('adminRefund', () => {
  it('refunds what is left and writes an audit entry', async () => {
    h.refundIfPaid.mockResolvedValue({ refundedPaise: 500, status: 'partially_refunded' });
    await adminRefund('ord1', 'Goodwill', { actorId: 'admin1', ip: '1.2.3.4' });
    expect(h.refundIfPaid).toHaveBeenCalledWith('ord1', 'Goodwill');
    expect(h.writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: 'admin1', action: 'payment.refund', entityType: 'Order', entityId: 'ord1', ip: '1.2.3.4' }),
    );
  });
});
