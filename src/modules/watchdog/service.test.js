import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  find: vi.fn(),
  updateOne: vi.fn(),
  timeoutReject: vi.fn(),
  expire: vi.fn(),
  transition: vi.fn(),
  order: vi.fn(),
  enqueue: vi.fn(),
  recordEvent: vi.fn(),
  reportError: vi.fn(),
}));

vi.mock('../../config/env.js', () => ({ env: { PAYMENT_HOLD_MINUTES: 15 } }));
vi.mock('../../utils/logger.js', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock('../../utils/reportError.js', () => ({ reportError: h.reportError }));
vi.mock('../../sockets/hub.js', () => ({ emitRoom: vi.fn() }));
vi.mock('../deliveryEvents/service.js', async () => ({ EVENT: (await import('../deliveryEvents/types.js')).EVENT, recordEvent: h.recordEvent }));
vi.mock('../notifications/service.js', () => ({ notifyUser: vi.fn() }));
vi.mock('../orders/model.js', () => ({
  Order: { findById: () => ({ select: () => ({ lean: h.order }) }) },
  Shipment: { find: h.find, updateOne: h.updateOne, findById: async () => ({ status: 'PAYMENT_PENDING' }) },
}));
vi.mock('../payments/service.js', () => ({ expireUnpaidOrder: h.expire }));
vi.mock('../riders/claim.js', () => ({ ASSIGNABLE_STATUSES: ['ACCEPTED', 'PACKING', 'READY_FOR_PICKUP'] }));
vi.mock('../riders/model.js', () => ({ Rider: {} }));
vi.mock('../settings/service.js', async () => {
  const { settingDefaults } = await import('../settings/defaults.js');
  return { getSetting: async (key) => settingDefaults[key] };
});
vi.mock('../shipments/service.js', () => ({ timeoutReject: h.timeoutReject, transitionShipment: h.transition }));
vi.mock('../../jobs/assignment.js', () => ({ enqueueAssignment: h.enqueue }));

const { runWatchdog } = await import('./service.js');

const minutesAgo = (n) => new Date(Date.now() - n * 60_000);
const shipment = (status, age, extra = {}) => ({ _id: 's1', orderId: 'o1', status, timeline: [{ status, at: minutesAgo(age) }], updatedAt: minutesAgo(age), ...extra });

/** Answer each query with the given rows: by status name, or `waiting` for the no-rider query. */
const stock = (rows) =>
  h.find.mockImplementation((filter) => {
    const key = typeof filter.status === 'string' ? filter.status : 'waiting';
    const chain = { sort: () => chain, limit: () => chain, lean: async () => rows[key] ?? [] };
    return chain;
  });

beforeEach(() => {
  vi.clearAllMocks();
  h.updateOne.mockResolvedValue({ modifiedCount: 1 });
});

describe('runWatchdog', () => {
  it('rejects a shipment the seller ignored, but leaves a fresh one alone', async () => {
    stock({ PLACED: [shipment('PLACED', 10)] });
    await runWatchdog();
    expect(h.timeoutReject).toHaveBeenCalledWith('s1');

    h.timeoutReject.mockClear();
    stock({ PLACED: [shipment('PLACED', 1)] });
    await runWatchdog();
    expect(h.timeoutReject).not.toHaveBeenCalled();
  });

  it('only alerts on a leftover too old to change automatically', async () => {
    stock({ PLACED: [shipment('PLACED', 3 * 24 * 60)] });
    await runWatchdog();
    expect(h.timeoutReject).not.toHaveBeenCalled();
    expect(h.reportError).toHaveBeenCalled();
  });

  it('restarts a lost rider search, then gives up after the retry limit', async () => {
    stock({ waiting: [shipment('ACCEPTED', 5)] });
    await runWatchdog();
    expect(h.enqueue).toHaveBeenCalledWith('s1', 'watchdog-1');

    h.enqueue.mockClear();
    stock({ waiting: [shipment('ACCEPTED', 5, { watchdog: { retries: 3 } })] });
    await runWatchdog();
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.updateOne.mock.calls.at(-1)[1].$set.assignment.state).toBe('UNASSIGNED');
    expect(h.reportError).toHaveBeenCalled();
  });

  it('leaves a shipment with a live offer alone', async () => {
    stock({ waiting: [shipment('ACCEPTED', 5, { assignment: { offers: [{ response: 'pending', expiresAt: new Date(Date.now() + 20_000) }] } })] });
    expect(await runWatchdog()).toEqual({ stuck: 0, acted: 0 });
  });

  it('raises an alert once, not on every sweep', async () => {
    stock({ ARRIVED: [shipment('ARRIVED', 30)] });
    h.updateOne.mockResolvedValue({ modifiedCount: 0 });
    await runWatchdog();
    expect(h.reportError).not.toHaveBeenCalled();
  });

  it('closes an unpaid shipment, even when its order was already marked failed', async () => {
    stock({ PAYMENT_PENDING: [shipment('PAYMENT_PENDING', 30)] });
    h.order.mockResolvedValue({ paymentStatus: 'pending' });
    await runWatchdog();
    expect(h.expire).toHaveBeenCalledWith('o1');

    h.order.mockResolvedValue({ paymentStatus: 'failed' });
    await runWatchdog();
    expect(h.transition).toHaveBeenCalledWith(expect.anything(), 'CANCELLED', 'system', 'system', 'Payment not received');
  });

  it('keeps going when one shipment fails', async () => {
    stock({ PLACED: [shipment('PLACED', 10)], ARRIVED: [shipment('ARRIVED', 30, { _id: 's2' })] });
    h.timeoutReject.mockRejectedValue(new Error('boom'));
    expect(await runWatchdog()).toEqual({ stuck: 2, acted: 1 });
  });
});
