import mongoose from 'mongoose';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  ledger: { create: vi.fn(), exists: vi.fn(), find: vi.fn() },
  remittance: { create: vi.fn() },
  payout: { aggregate: vi.fn(), create: vi.fn(), findById: vi.fn() },
  rider: { updateOne: vi.fn(), exists: vi.fn() },
  seller: { findById: vi.fn(), find: vi.fn() },
  order: { findById: vi.fn() },
  shipment: { find: vi.fn() },
  getSetting: vi.fn(),
  writeAudit: vi.fn(),
  redis: { set: vi.fn(), del: vi.fn() },
}));

vi.mock('../../config/redis.js', () => ({ getRedis: () => h.redis }));
vi.mock('../../utils/logger.js', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('../deliveryEvents/service.js', async () => ({ EVENT: (await import('../deliveryEvents/types.js')).EVENT, recordEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../audit/service.js', () => ({ writeAudit: h.writeAudit }));
vi.mock('../orders/model.js', () => ({ Order: h.order, Shipment: h.shipment }));
vi.mock('../riders/model.js', () => ({ Rider: h.rider }));
vi.mock('../sellers/model.js', () => ({ Seller: h.seller }));
vi.mock('../settings/service.js', () => ({ getSetting: h.getSetting }));
vi.mock('./model.js', () => ({ LedgerEntry: h.ledger, CodRemittance: h.remittance, Payout: h.payout }));

const { postDeliveryLedger, reconcileDeliveryLedgers, recordRemittance, createPayoutBatch } = await import('./service.js');

/** A query result that can be awaited directly or after `.session()`. */
const query = (value) => Object.assign(Promise.resolve(value), { session: () => Promise.resolve(value), lean: () => Promise.resolve(value) });

// The object startSession() hands back; the code under test passes it to every write in the transaction.
const session = {
  withTransaction: async (work) => work(),
  endSession: vi.fn(),
};
const actor = { actorId: 'admin1', ip: '1.2.3.4' };
const riderId = 'a'.repeat(24);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(mongoose, 'startSession').mockResolvedValue(session);
  h.ledger.create.mockResolvedValue([{}]);
  h.ledger.exists.mockReturnValue(query(null));
  h.rider.updateOne.mockResolvedValue({ modifiedCount: 1 });
  h.remittance.create.mockResolvedValue([{ _id: 'rem1' }]);
});

describe('postDeliveryLedger COD cash', () => {
  const shipment = {
    _id: 'ship1',
    orderId: 'ord1',
    sellerId: 'sel1',
    riderId: 'rid1',
    distanceKm: 2,
    items: [{ pricePaise: 10000, qty: 1 }],
    cod: { amountPaise: 10500 },
  };

  beforeEach(() => {
    h.seller.findById.mockReturnValue(query({ commissionPct: 10 }));
    h.getSetting.mockResolvedValue({ defaultCommissionPct: 10, basePayPaise: 2500, perKmPaise: 600 });
    h.order.findById.mockReturnValue(query({ paymentMethod: 'COD' }));
  });

  const cashIncrements = () => h.rider.updateOne.mock.calls.filter(([, update]) => update.$inc?.cashInHandPaise);

  it('adds the cash to the rider once, together with its ledger row', async () => {
    await postDeliveryLedger(shipment);
    expect(cashIncrements()).toHaveLength(1);
    expect(cashIncrements()[0][1]).toEqual({ $inc: { cashInHandPaise: 10500 } });
    expect(cashIncrements()[0][2]).toEqual({ session });
    const cashRow = h.ledger.create.mock.calls.find(([rows]) => Array.isArray(rows) && rows[0].type === 'cod_cash');
    expect(cashRow[0][0]).toMatchObject({ accountId: 'rid1', amountPaise: 10500, refId: 'ship1' });
  });

  it('does not count the cash again when the ledger is posted a second time', async () => {
    h.ledger.exists.mockReturnValue(query({ _id: 'already' }));
    await postDeliveryLedger(shipment);
    expect(cashIncrements()).toHaveLength(0);
  });

  it('treats a duplicate-key race as already counted', async () => {
    h.ledger.create.mockImplementation(async (rows) => {
      if (Array.isArray(rows) && rows[0]?.type === 'cod_cash') throw Object.assign(new Error('dup'), { code: 11000 });
      return [{}];
    });
    await expect(postDeliveryLedger(shipment)).resolves.toBeUndefined();
  });

  it('skips the cash step for online orders', async () => {
    h.order.findById.mockReturnValue(query({ paymentMethod: 'ONLINE' }));
    await postDeliveryLedger(shipment);
    expect(cashIncrements()).toHaveLength(0);
  });
});

describe('reconcileDeliveryLedgers', () => {
  it('posts only the delivered shipments that have no ledger yet', async () => {
    const withLedger = { _id: 'ok', orderId: 'o1', sellerId: 's', items: [] };
    const missing = { _id: 'gap', orderId: 'o2', sellerId: 's', items: [{ pricePaise: 1000, qty: 1 }] };
    h.shipment.find.mockReturnValue({ sort: () => ({ limit: () => ({ lean: async () => [withLedger, missing] }) }) });
    h.ledger.exists.mockImplementation((filter) => query(filter.refId === 'ok' ? { _id: 'row' } : null));
    h.seller.findById.mockReturnValue(query({ commissionPct: 10 }));
    h.getSetting.mockResolvedValue({ defaultCommissionPct: 10, basePayPaise: 0, perKmPaise: 0 });
    h.order.findById.mockReturnValue(query({ paymentMethod: 'ONLINE' }));

    const result = await reconcileDeliveryLedgers();

    expect(result).toEqual({ checked: 2, posted: 1 });
    const posted = h.ledger.create.mock.calls.map(([row]) => row).filter((row) => !Array.isArray(row));
    expect(posted.every((row) => row.refId === 'gap')).toBe(true);
    expect(posted.map((row) => row.type)).toEqual(['seller_earning', 'commission']);
  });
});

describe('recordRemittance', () => {
  it('rejects amounts that are not a positive whole number before touching the database', async () => {
    for (const bad of [Number.NaN, 0, -5, 10.5, Infinity]) {
      await expect(recordRemittance(riderId, bad, actor, '')).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });
    }
    expect(h.rider.updateOne).not.toHaveBeenCalled();
  });

  it('rejects an id that is not an object id', async () => {
    await expect(recordRemittance('nope', 100, actor, '')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('takes the cash off with one conditional write and records it in the same transaction', async () => {
    await recordRemittance(riderId, 4000, actor, 'Deposited at hub');

    expect(h.rider.updateOne).toHaveBeenCalledWith(
      { _id: riderId, cashInHandPaise: { $gte: 4000 } },
      { $inc: { cashInHandPaise: -4000 } },
      { session },
    );
    expect(h.remittance.create).toHaveBeenCalledWith([expect.objectContaining({ riderId, amountPaise: 4000, receivedBy: 'admin1' })], { session });
    const ledgerRow = h.ledger.create.mock.calls[0][0][0];
    expect(ledgerRow).toMatchObject({ type: 'cod_remittance', direction: 'credit', amountPaise: 4000, refId: 'rem1' });
    expect(h.writeAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'cod.remittance', entityId: riderId, actorId: 'admin1' }));
  });

  it('refuses a deposit larger than the cash in hand and records nothing', async () => {
    h.rider.updateOne.mockResolvedValue({ modifiedCount: 0 });
    h.rider.exists.mockReturnValue(query({ _id: riderId }));
    await expect(recordRemittance(riderId, 99999, actor, '')).rejects.toMatchObject({ code: 'COD_AMOUNT', status: 400 });
    expect(h.remittance.create).not.toHaveBeenCalled();
    expect(h.ledger.create).not.toHaveBeenCalled();
    expect(h.writeAudit).not.toHaveBeenCalled();
  });

  it('reports an unknown rider as not found', async () => {
    h.rider.updateOne.mockResolvedValue({ modifiedCount: 0 });
    h.rider.exists.mockReturnValue(query(null));
    await expect(recordRemittance(riderId, 100, actor, '')).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
  });
});

describe('createPayoutBatch', () => {
  beforeEach(() => {
    h.redis.set.mockResolvedValue('OK');
    h.rider.find = vi.fn(() => ({ select: () => ({ lean: async () => [] }) }));
  });

  it('pays riders from their own balance', async () => {
    h.seller.find.mockReturnValue({ select: () => ({ lean: async () => [] }) });
    h.rider.find = vi.fn(() => ({ select: () => ({ lean: async () => [{ _id: 'rid1' }] }) }));
    h.ledger.find.mockReturnValue({ lean: async () => [{ direction: 'credit', amountPaise: 3100 }] });
    h.payout.aggregate.mockResolvedValue([]);
    h.payout.create.mockImplementation(async (row) => row);
    const created = await createPayoutBatch(new Date(), new Date(), actor);
    expect(created).toEqual([expect.objectContaining({ accountType: 'rider', accountId: 'rid1', amountPaise: 3100 })]);
  });

  it('refuses to run while another batch is being created', async () => {
    h.redis.set.mockResolvedValue(null);
    await expect(createPayoutBatch(new Date(), new Date(), actor)).rejects.toMatchObject({ code: 'PAYOUT_BATCH_RUNNING' });
    expect(h.payout.create).not.toHaveBeenCalled();
    expect(h.redis.del).not.toHaveBeenCalled();
  });

  it('holds back only payouts still waiting, because paid ones are already off the ledger balance', async () => {
    h.seller.find.mockReturnValue({ select: () => ({ lean: async () => [{ _id: 'sel1' }] }) });
    h.ledger.find.mockReturnValue({ lean: async () => [{ direction: 'credit', amountPaise: 5000 }, { direction: 'debit', amountPaise: 1000 }] });
    h.payout.aggregate.mockResolvedValue([{ total: 1500 }]);
    h.payout.create.mockImplementation(async (row) => row);

    const created = await createPayoutBatch(new Date('2026-01-01'), new Date('2026-01-07'), actor);

    const pipeline = h.payout.aggregate.mock.calls[0][0];
    expect(pipeline[0].$match.status).toEqual({ $in: ['pending', 'approved'] });
    expect(created).toHaveLength(1);
    expect(created[0].amountPaise).toBe(2500);
    expect(h.writeAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'payout.batch', after: expect.objectContaining({ count: 1, totalPaise: 2500 }) }));
  });

  it('creates nothing when the balance is already covered', async () => {
    h.seller.find.mockReturnValue({ select: () => ({ lean: async () => [{ _id: 'sel1' }] }) });
    h.ledger.find.mockReturnValue({ lean: async () => [{ direction: 'credit', amountPaise: 1000 }] });
    h.payout.aggregate.mockResolvedValue([{ total: 1000 }]);
    expect(await createPayoutBatch(new Date(), new Date(), actor)).toEqual([]);
    expect(h.payout.create).not.toHaveBeenCalled();
  });
});
