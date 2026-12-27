import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  env: { NODE_ENV: 'test' },
  client: null,
  payment: {
    findOne: vi.fn(),
    findById: vi.fn(),
    find: vi.fn(),
    updateOne: vi.fn(),
  },
  order: { updateOne: vi.fn() },
  shipment: { find: vi.fn() },
}));

vi.mock('../deliveryEvents/service.js', async () => ({ EVENT: (await import('../deliveryEvents/types.js')).EVENT, recordEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../config/env.js', () => ({ env: h.env }));
vi.mock('../../config/razorpay.js', () => ({ razorpayClient: () => h.client }));
vi.mock('../../utils/logger.js', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('../orders/model.js', () => ({ Payment: h.payment, Order: h.order, Shipment: h.shipment }));

const { refundShipmentIfPaid, refundIfPaid, reconcileCancelledRefunds, retryFailedRefunds, refundedPaise } = await import('./refunds.js');

const siblings = (...fees) => ({
  sort: () => ({ select: () => ({ lean: async () => fees.map(([id, items, delivery]) => ({ _id: id, fees: { itemsPaise: items, deliveryPaise: delivery } })) }) }),
});

function paid(overrides = {}) {
  return {
    _id: 'pay1',
    orderId: 'ord1',
    provider: 'razorpay',
    status: 'captured',
    providerPaymentId: 'pay_123',
    amountPaise: 1000,
    refunds: [],
    ...overrides,
  };
}

/** Make findOne/findById serve `payment`, then `after` for the re-read at the end. */
function serve(payment, after = payment) {
  h.payment.findOne.mockResolvedValue(payment);
  h.payment.findById.mockResolvedValueOnce(payment).mockResolvedValue(after);
}

beforeEach(() => {
  vi.clearAllMocks();
  h.env.NODE_ENV = 'test';
  h.client = { payments: { refund: vi.fn().mockResolvedValue({ id: 'rfnd_1' }) } };
  h.payment.updateOne.mockResolvedValue({ modifiedCount: 1 });
  h.order.updateOne.mockResolvedValue({ modifiedCount: 1 });
});

describe('refundShipmentIfPaid', () => {
  it('refunds only that shipment’s share, not the whole order', async () => {
    serve(paid(), paid({ refunds: [{ key: 'shipment:b', amountPaise: 250, status: 'processed' }] }));
    h.shipment.find.mockReturnValue(siblings(['a', 500, 100], ['b', 150, 50]));

    await refundShipmentIfPaid({ _id: 'b', orderId: 'ord1' }, 'Seller rejected');

    expect(h.client.payments.refund).toHaveBeenCalledTimes(1);
    expect(h.client.payments.refund).toHaveBeenCalledWith('pay_123', expect.objectContaining({ amount: 250 }));
    const reserve = h.payment.updateOne.mock.calls[0];
    expect(reserve[0]['refunds.key']).toEqual({ $ne: 'shipment:b' });
    expect(reserve[1].$push.refunds).toMatchObject({ key: 'shipment:b', amountPaise: 250, status: 'pending' });
    expect(reserve[1].$inc).toEqual({ refundedPaise: 250 });
  });

  it('still refunds a second shipment after the first was partially refunded', async () => {
    const afterFirst = paid({ status: 'partially_refunded', refunds: [{ key: 'shipment:b', amountPaise: 250, status: 'processed' }] });
    serve(afterFirst, paid({ status: 'partially_refunded', refunds: [...afterFirst.refunds, { key: 'shipment:a', amountPaise: 750, status: 'processed' }] }));
    h.shipment.find.mockReturnValue(siblings(['a', 500, 100], ['b', 150, 50]));

    const result = await refundShipmentIfPaid({ _id: 'a', orderId: 'ord1' }, 'Cancelled');

    expect(h.client.payments.refund).toHaveBeenCalledWith('pay_123', expect.objectContaining({ amount: 750 }));
    expect(result.status).toBe('refunded');
    expect(h.order.updateOne).toHaveBeenCalledWith({ _id: 'ord1' }, { paymentStatus: 'refunded' });
  });

  it('does nothing the second time for the same shipment', async () => {
    serve(paid({ refunds: [{ key: 'shipment:a', amountPaise: 750, status: 'processed' }] }));
    h.shipment.find.mockReturnValue(siblings(['a', 500, 100], ['b', 150, 50]));

    await refundShipmentIfPaid({ _id: 'a', orderId: 'ord1' }, 'Cancelled');

    expect(h.payment.updateOne).not.toHaveBeenCalled();
    expect(h.client.payments.refund).not.toHaveBeenCalled();
  });

  it('skips COD and unpaid payments without touching anything', async () => {
    h.payment.findOne.mockResolvedValue(paid({ provider: 'cod' }));
    expect(await refundShipmentIfPaid({ _id: 'a', orderId: 'ord1' }, 'x')).toBeNull();
    h.payment.findOne.mockResolvedValue(paid({ status: 'pending' }));
    expect(await refundShipmentIfPaid({ _id: 'a', orderId: 'ord1' }, 'x')).toBeNull();
    h.payment.findOne.mockResolvedValue(null);
    expect(await refundShipmentIfPaid({ _id: 'a', orderId: 'ord1' }, 'x')).toBeNull();
    expect(h.payment.updateOne).not.toHaveBeenCalled();
  });

  it('refunds a single-shipment order in full', async () => {
    serve(paid());
    h.shipment.find.mockReturnValue(siblings(['a', 800, 100]));
    await refundShipmentIfPaid({ _id: 'a', orderId: 'ord1' }, 'Cancelled');
    expect(h.client.payments.refund).toHaveBeenCalledWith('pay_123', expect.objectContaining({ amount: 1000 }));
  });
});

describe('refund safety', () => {
  beforeEach(() => {
    h.shipment.find.mockReturnValue(siblings(['a', 800, 100]));
  });

  it('never calls Razorpay when it loses the race to reserve the refund', async () => {
    serve(paid());
    h.payment.updateOne.mockResolvedValue({ modifiedCount: 0 });
    await refundShipmentIfPaid({ _id: 'a', orderId: 'ord1' }, 'Cancelled');
    expect(h.client.payments.refund).not.toHaveBeenCalled();
  });

  it('caps the reservation at the amount paid', async () => {
    serve(paid());
    await refundShipmentIfPaid({ _id: 'a', orderId: 'ord1' }, 'Cancelled');
    const filter = h.payment.updateOne.mock.calls[0][0];
    expect(filter.$or).toEqual([{ refundedPaise: { $exists: false } }, { refundedPaise: { $lte: 0 } }]);
  });

  it('refunds nothing once the payment is fully refunded', async () => {
    serve(paid({ status: 'refunded', refunds: [{ key: 'old', amountPaise: 1000, status: 'processed' }] }));
    await refundIfPaid('ord1', 'Admin refund');
    expect(h.payment.updateOne).not.toHaveBeenCalled();
    expect(h.client.payments.refund).not.toHaveBeenCalled();
  });

  it('releases the reservation and marks the row failed when Razorpay errors', async () => {
    serve(paid());
    h.client.payments.refund.mockRejectedValue(new Error('gateway down'));

    await expect(refundShipmentIfPaid({ _id: 'a', orderId: 'ord1' }, 'Cancelled')).rejects.toMatchObject({ code: 'REFUND_FAILED', status: 502 });

    const release = h.payment.updateOne.mock.calls[1];
    expect(release[0]['refunds.key']).toBe('shipment:a');
    expect(release[1].$set['refunds.$.status']).toBe('failed');
    expect(release[1].$inc).toEqual({ refundedPaise: -1000 });
    expect(h.order.updateOne).not.toHaveBeenCalled();
  });

  it('retries a failed row for the same key instead of adding a second one', async () => {
    serve(paid({ refunds: [{ key: 'shipment:a', amountPaise: 1000, status: 'failed' }] }));
    await refundShipmentIfPaid({ _id: 'a', orderId: 'ord1' }, 'Cancelled');
    const retry = h.payment.updateOne.mock.calls[0];
    expect(retry[0].refunds).toEqual({ $elemMatch: { key: 'shipment:a', status: 'failed' } });
    expect(retry[1].$push).toBeUndefined();
    expect(h.client.payments.refund).toHaveBeenCalledTimes(1);
  });

  it('refuses to invent a refund in production when Razorpay is not configured', async () => {
    h.env.NODE_ENV = 'production';
    h.client = null;
    serve(paid());
    await expect(refundShipmentIfPaid({ _id: 'a', orderId: 'ord1' }, 'Cancelled')).rejects.toMatchObject({ code: 'REFUND_FAILED' });
    expect(h.payment.updateOne.mock.calls[1][1].$set['refunds.$.status']).toBe('failed');
  });

  it('records a local refund outside production when Razorpay is not configured', async () => {
    h.client = null;
    serve(paid());
    await refundShipmentIfPaid({ _id: 'a', orderId: 'ord1' }, 'Cancelled');
    expect(h.payment.updateOne.mock.calls[1][1].$set['refunds.$.refundId']).toBe('local_shipment:a');
  });
});

describe('refundIfPaid', () => {
  it('refunds what is left, using the key it is given', async () => {
    serve(paid({ refunds: [{ key: 'x', amountPaise: 400, status: 'processed' }] }));
    await refundIfPaid('ord1', 'Late capture', undefined, { key: 'late-capture' });
    expect(h.client.payments.refund).toHaveBeenCalledWith('pay_123', expect.objectContaining({ amount: 600 }));
    expect(h.payment.updateOne.mock.calls[0][1].$push.refunds.key).toBe('late-capture');
  });

  it('honours a smaller amount but never more than is left', async () => {
    serve(paid({ refunds: [{ key: 'x', amountPaise: 900, status: 'processed' }] }));
    await refundIfPaid('ord1', 'Goodwill', 5000);
    expect(h.client.payments.refund).toHaveBeenCalledWith('pay_123', expect.objectContaining({ amount: 100 }));
  });
});

describe('refundedPaise', () => {
  it('counts pending and processed rows, and legacy rows with no status, but not failed ones', () => {
    expect(
      refundedPaise({
        refunds: [
          { amountPaise: 100, status: 'processed' },
          { amountPaise: 200, status: 'pending' },
          { amountPaise: 300, status: 'failed' },
          { amountPaise: 400 },
        ],
      }),
    ).toBe(700);
  });
});

describe('retryFailedRefunds', () => {
  it('retries failed rows and leaves processed ones alone', async () => {
    const payment = paid({
      refunds: [
        { key: 'shipment:a', amountPaise: 1000, status: 'failed', reason: 'Cancelled' },
        { key: 'shipment:z', amountPaise: 0, status: 'processed' },
      ],
    });
    h.payment.find.mockReturnValue({ limit: async () => [payment] });
    h.payment.findById.mockResolvedValue(payment);

    const result = await retryFailedRefunds();

    expect(result).toEqual({ retried: 1 });
    expect(h.client.payments.refund).toHaveBeenCalledTimes(1);
  });
});

describe('reconcileCancelledRefunds', () => {
  const cancelled = [{ _id: 'ship1', orderId: 'ord1', status: 'CANCELLED' }];
  const listing = () => ({ sort: () => ({ limit: () => ({ lean: async () => cancelled }) }) });

  it('skips a shipment that already has its refund, is uncaptured or is fully refunded', async () => {
    const paid = { provider: 'razorpay', status: 'captured', amountPaise: 1000 };
    for (const payment of [
      { ...paid, refunds: [{ key: 'shipment:ship1', amountPaise: 400, status: 'processed' }] },
      { ...paid, status: 'expired' },
      { ...paid, refunds: [{ key: 'late-capture', amountPaise: 1000, status: 'processed' }] },
    ]) {
      h.shipment.find.mockReturnValueOnce(listing());
      h.payment.findOne.mockReturnValueOnce({ lean: async () => payment });
      expect(await reconcileCancelledRefunds()).toEqual({ checked: 1, repaired: 0 });
    }
  });
});
