import mongoose from 'mongoose';
import { getRedis } from '../../config/redis.js';
import { EVENT, recordEvent } from '../deliveryEvents/service.js';
import { AppError } from '../../utils/AppError.js';
import { logger } from '../../utils/logger.js';
import { writeAudit } from '../audit/service.js';
import { Order, Shipment } from '../orders/model.js';
import { Rider } from '../riders/model.js';
import { Seller } from '../sellers/model.js';
import { getSetting } from '../settings/service.js';
import { CodRemittance, LedgerEntry, Payout } from './model.js';

/** @param {unknown} err */
function isDuplicateKey(err) {
  return Boolean(err && typeof err === 'object' && 'code' in err && err.code === 11000);
}

/**
 * Insert one ledger row. A duplicate (ref, type) is ignored.
 * @param {Record<string, unknown>} entry
 * @returns {Promise<boolean>} true if the row was inserted, false if it already existed
 */
async function once(entry) {
  try {
    await LedgerEntry.create(entry);
    return true;
  } catch (err) {
    if (isDuplicateKey(err)) return false;
    throw err;
  }
}

/**
 * Run writes together or not at all. Needs a replica set, which checkout already requires.
 * @param {(session: import('mongoose').ClientSession) => Promise<void>} work
 */
async function inTransaction(work) {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(() => work(session));
  } finally {
    session.endSession();
  }
}

/**
 * Record cash a rider collected on COD and add it to the cash they hold. The ledger row and the
 * balance change commit together, and a repeat for the same shipment changes nothing, so a retry
 * can never count the same cash twice.
 * @param {string} riderId
 * @param {string} shipmentId
 * @param {number} cash
 */
async function postCodCash(riderId, shipmentId, cash) {
  try {
    await inTransaction(async (session) => {
      const seen = await LedgerEntry.exists({ refType: 'shipment', refId: shipmentId, type: 'cod_cash' }).session(session);
      if (seen) return;
      await LedgerEntry.create(
        [{ accountType: 'rider', accountId: riderId, direction: 'debit', amountPaise: cash, type: 'cod_cash', refType: 'shipment', refId: shipmentId, note: 'Cash collected' }],
        { session },
      );
      await Rider.updateOne({ _id: riderId }, { $inc: { cashInHandPaise: cash } }, { session });
    });
  } catch (err) {
    // Two runs raced and the other one won; its transaction holds the row, ours rolled back.
    if (!isDuplicateKey(err)) throw err;
  }
}

/**
 * Seller net, platform commission, and rider pay for a delivered shipment.
 * @param {Record<string, any>} shipment
 */
export async function postDeliveryLedger(shipment) {
  const seller = await Seller.findById(shipment.sellerId).lean();
  const settings = await getSetting('seller');
  const riderSettings = await getSetting('rider');
  const pct = seller?.commissionPct ?? settings.defaultCommissionPct;
  const items = shipment.items.reduce((sum, item) => sum + item.pricePaise * item.qty, 0);
  const commission = Math.round((items * pct) / 100);
  const net = items - commission;
  const riderPay = riderSettings.basePayPaise + Math.round((shipment.distanceKm ?? 0) * riderSettings.perKmPaise);
  const refId = String(shipment._id);
  const firstPost = await once({ accountType: 'seller', accountId: String(shipment.sellerId), direction: 'credit', amountPaise: net, type: 'seller_earning', refType: 'shipment', refId, note: '' });
  await once({ accountType: 'platform', accountId: 'platform', direction: 'credit', amountPaise: commission, type: 'commission', refType: 'shipment', refId, note: '' });
  if (shipment.riderId) {
    await once({ accountType: 'rider', accountId: String(shipment.riderId), direction: 'credit', amountPaise: riderPay, type: 'rider_earning', refType: 'shipment', refId, note: '' });
  }
  const order = await Order.findById(shipment.orderId).lean();
  if (order?.paymentMethod === 'COD' && shipment.riderId) {
    const cash = shipment.cod?.amountPaise ?? 0;
    if (cash > 0) await postCodCash(String(shipment.riderId), refId, cash);
  }
  if (firstPost) {
    await recordEvent(EVENT.LEDGER_POSTED, {
      shipmentId: shipment._id,
      orderId: shipment.orderId,
      riderId: shipment.riderId,
      sellerId: shipment.sellerId,
      meta: { sellerPaise: net, commissionPaise: commission, riderPaise: shipment.riderId ? riderPay : 0 },
    });
  }
}

/**
 * Post the ledger for delivered shipments that have none. Posting is idempotent, so this is safe to
 * run on a timer: it repairs a delivery whose ledger post failed or never ran.
 * @param {{ since?: Date, limit?: number }} [options]
 */
export async function reconcileDeliveryLedgers({ since = new Date(Date.now() - 30 * 86400000), limit = 200 } = {}) {
  const delivered = await Shipment.find({ status: 'DELIVERED', deliveredAt: { $gte: since } })
    .sort({ deliveredAt: 1 })
    .limit(limit)
    .lean();
  let posted = 0;
  for (const shipment of delivered) {
    const refId = String(shipment._id);
    const has = await LedgerEntry.exists({ refType: 'shipment', refId, type: 'seller_earning' });
    if (has) continue;
    try {
      await postDeliveryLedger(shipment);
      posted += 1;
      logger.warn({ shipmentId: refId }, 'posted a missing delivery ledger');
      await recordEvent(EVENT.RECONCILE_ACTION, { severity: 'warn', shipmentId: shipment._id, orderId: shipment.orderId, meta: { action: 'posted missing ledger' } });
    } catch (err) {
      logger.error({ err, shipmentId: refId }, 'could not post a missing delivery ledger');
      await recordEvent(EVENT.LEDGER_FAILED, { severity: 'error', shipmentId: shipment._id, orderId: shipment.orderId, meta: { error: err?.message } });
    }
  }
  return { checked: delivered.length, posted };
}

/**
 * Reverse seller earning and commission when a delivered shipment is refunded.
 * @param {Record<string, any>} shipment
 */
export async function reverseDeliveryLedger(shipment) {
  const rows = await LedgerEntry.find({ refType: 'shipment', refId: String(shipment._id), type: { $in: ['seller_earning', 'commission', 'rider_earning'] } }).lean();
  for (const row of rows) {
    await once({
      accountType: row.accountType,
      accountId: row.accountId,
      direction: row.direction === 'credit' ? 'debit' : 'credit',
      amountPaise: row.amountPaise,
      type: `${row.type}_reversal`,
      refType: 'shipment',
      refId: String(shipment._id),
      note: 'Refund',
    });
  }
}

/**
 * @param {'seller' | 'rider' | 'platform'} accountType
 * @param {string} accountId
 */
export async function balancePaise(accountType, accountId) {
  const rows = await LedgerEntry.find({ accountType, accountId }).lean();
  return rows.reduce((sum, row) => sum + (row.direction === 'credit' ? row.amountPaise : -row.amountPaise), 0);
}

/**
 * @param {string} sellerId
 */
export async function sellerStatement(sellerId) {
  const rows = await LedgerEntry.find({ accountType: 'seller', accountId: sellerId }).sort({ createdAt: -1 }).limit(100).lean();
  return { balancePaise: await balancePaise('seller', sellerId), rows };
}

const BATCH_LOCK = 'lock:payout-batch';
const BATCH_LOCK_SEC = 10 * 60;

/**
 * Create a pending payout for every seller and rider who is owed money. A rider's balance is their
 * pay minus the cash they still hold, so COD cash they have not deposited is taken off first, and a
 * rider who holds more than they earned gets nothing until they deposit it.
 * @param {Date} periodStart
 * @param {Date} periodEnd
 * @param {{ actorId: string, ip: string }} actor
 */
export async function createPayoutBatch(periodStart, periodEnd, actor) {
  // Two batches running together would each see the same money as unpaid and owe it twice.
  const redis = getRedis();
  if (!(await redis.set(BATCH_LOCK, '1', 'EX', BATCH_LOCK_SEC, 'NX'))) {
    throw new AppError('PAYOUT_BATCH_RUNNING', 'A payout batch is already being created.', 409);
  }
  try {
    const sellers = await Seller.find({ status: 'approved' }).select('_id').lean();
    // Suspended riders are still owed for the work they did.
    const riders = await Rider.find().select('_id').lean();
    const accounts = [
      ...sellers.map((row) => ({ accountType: 'seller', accountId: row._id })),
      ...riders.map((row) => ({ accountType: 'rider', accountId: row._id })),
    ];
    const created = [];
    for (const { accountType, accountId } of accounts) {
      // The ledger balance already has paid payouts taken off (see setPayoutStatus), so only
      // payouts still waiting to be paid are held back here. Subtracting paid ones again would
      // underpay, and ignoring waiting ones would pay the same money twice.
      const balance = await balancePaise(accountType, String(accountId));
      const waiting = await Payout.aggregate([
        { $match: { accountType, accountId, status: { $in: ['pending', 'approved'] } } },
        { $group: { _id: null, total: { $sum: '$amountPaise' } } },
      ]);
      const due = balance - (waiting[0]?.total ?? 0);
      if (due <= 0) continue;
      created.push(await Payout.create({ accountType, accountId, amountPaise: due, periodStart, periodEnd }));
    }
    await writeAudit({
      actorId: actor.actorId,
      action: 'payout.batch',
      entityType: 'Payout',
      entityId: 'batch',
      after: { count: created.length, totalPaise: created.reduce((sum, row) => sum + row.amountPaise, 0), periodStart, periodEnd },
      ip: actor.ip,
    });
    return created;
  } finally {
    await redis.del(BATCH_LOCK);
  }
}

/**
 * @param {string} payoutId
 * @param {string} status
 * @param {string} utr
 * @param {{ actorId: string, ip: string }} actor
 */
export async function setPayoutStatus(payoutId, status, utr, actor) {
  const payout = await Payout.findById(payoutId);
  if (!payout) throw new AppError('NOT_FOUND', 'Payout not found.', 404);
  const before = payout.status;
  payout.status = status;
  if (utr) payout.utr = utr;
  if (status === 'paid') {
    await once({
      accountType: payout.accountType,
      accountId: String(payout.accountId),
      direction: 'debit',
      amountPaise: payout.amountPaise,
      type: 'payout',
      refType: 'payout',
      refId: String(payout._id),
      note: utr,
    });
  }
  await payout.save();
  await writeAudit({
    actorId: actor.actorId,
    action: `payout.${status}`,
    entityType: 'Payout',
    entityId: String(payout._id),
    before: { status: before },
    after: { status, utr: payout.utr },
    ip: actor.ip,
  });
  return payout;
}

/**
 * Record cash a rider handed in. The balance check and change are one conditional write, so two
 * deposits cannot both spend the same cash, and the balance, the ledger row and the remittance
 * record commit together.
 * @param {string} riderId
 * @param {number} amountPaise
 * @param {{ actorId: string, ip: string }} actor
 * @param {string} note
 */
export async function recordRemittance(riderId, amountPaise, actor, note) {
  if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
    throw new AppError('VALIDATION_ERROR', 'Deposit must be a whole number of paise above zero.', 400);
  }
  if (!mongoose.isValidObjectId(riderId)) throw new AppError('NOT_FOUND', 'Rider not found.', 404);
  let remittance;
  await inTransaction(async (session) => {
    const debited = await Rider.updateOne(
      { _id: riderId, cashInHandPaise: { $gte: amountPaise } },
      { $inc: { cashInHandPaise: -amountPaise } },
      { session },
    );
    if (debited.modifiedCount !== 1) {
      const exists = await Rider.exists({ _id: riderId }).session(session);
      throw exists
        ? new AppError('COD_AMOUNT', 'Deposit is larger than cash in hand.', 400)
        : new AppError('NOT_FOUND', 'Rider not found.', 404);
    }
    [remittance] = await CodRemittance.create([{ riderId, amountPaise, receivedBy: actor.actorId, note }], { session });
    await LedgerEntry.create(
      [{ accountType: 'rider', accountId: String(riderId), direction: 'credit', amountPaise, type: 'cod_remittance', refType: 'remittance', refId: String(remittance._id), note }],
      { session },
    );
  });
  await writeAudit({
    actorId: actor.actorId,
    action: 'cod.remittance',
    entityType: 'Rider',
    entityId: String(riderId),
    after: { amountPaise, remittanceId: String(remittance._id), note },
    ip: actor.ip,
  });
  return remittance;
}
