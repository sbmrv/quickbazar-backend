import { env } from '../../config/env.js';
import { razorpayClient } from '../../config/razorpay.js';
import { AppError } from '../../utils/AppError.js';
import { logger } from '../../utils/logger.js';
import { Order, Payment, Shipment } from '../orders/model.js';
import { EVENT, recordEvent } from '../deliveryEvents/service.js';
import { splitByWeight } from './split.js';

/** Payment statuses from which money can still be handed back. */
export const CAPTURED_STATES = ['captured', 'partially_refunded', 'refunded'];

/** Refund rows that count against the amount paid. Rows from before `status` existed were processed. */
const COUNTED = ['pending', 'processed'];
const STUCK_PENDING_MS = 10 * 60 * 1000;

/**
 * @param {{ refunds?: Array<Record<string, any>> }} payment
 */
export function refundedPaise(payment) {
  return (payment.refunds ?? [])
    .filter((row) => COUNTED.includes(row.status ?? 'processed'))
    .reduce((sum, row) => sum + (row.amountPaise ?? 0), 0);
}

/**
 * Hand money back for one refund key, exactly once.
 *
 * The refund is reserved with a single conditional write that (a) refuses a key that is already in
 * flight or done and (b) refuses to push the total refunded above the amount paid. Only then is
 * Razorpay called. If Razorpay fails the reservation is released and the row is marked `failed`
 * so a later call with the same key can retry it.
 *
 * @param {import('mongoose').Types.ObjectId} paymentId
 * @param {{ key: string, amountPaise?: number, reason: string }} request
 */
async function issueRefund(paymentId, { key, amountPaise, reason }) {
  const payment = await Payment.findById(paymentId);
  if (!payment || payment.provider !== 'razorpay' || !CAPTURED_STATES.includes(payment.status)) return null;

  const remaining = payment.amountPaise - refundedPaise(payment);
  const due = amountPaise === undefined ? remaining : Math.min(amountPaise, remaining);
  if (due <= 0) return payment;

  const existing = (payment.refunds ?? []).find((row) => row.key === key);
  if (existing && existing.status !== 'failed') return payment;

  const underCap = { $or: [{ refundedPaise: { $exists: false } }, { refundedPaise: { $lte: payment.amountPaise - due } }] };
  const reserved = existing
    ? await Payment.updateOne(
        { _id: payment._id, ...underCap, refunds: { $elemMatch: { key, status: 'failed' } } },
        {
          $set: { 'refunds.$.status': 'pending', 'refunds.$.amountPaise': due, 'refunds.$.reason': reason, 'refunds.$.at': new Date() },
          $inc: { refundedPaise: due },
        },
      )
    : await Payment.updateOne(
        { _id: payment._id, ...underCap, 'refunds.key': { $ne: key } },
        {
          $push: { refunds: { key, refundId: '', amountPaise: due, status: 'pending', reason, at: new Date() } },
          $inc: { refundedPaise: due },
        },
      );
  if (reserved.modifiedCount !== 1) return Payment.findById(payment._id);

  const eventBase = { orderId: payment.orderId, meta: { key, amountPaise: due, reason } };
  await recordEvent(EVENT.REFUND_REQUESTED, eventBase);
  let refundId;
  try {
    const client = razorpayClient();
    if (client && payment.providerPaymentId) {
      const refund = await client.payments.refund(payment.providerPaymentId, {
        amount: due,
        notes: { key, reason: String(reason ?? '').slice(0, 200) },
      });
      refundId = refund.id;
    } else if (env.NODE_ENV === 'production') {
      throw new Error('Razorpay is not configured, so no money was sent back.');
    } else {
      refundId = `local_${key}`;
    }
  } catch (err) {
    await Payment.updateOne(
      { _id: payment._id, 'refunds.key': key },
      { $set: { 'refunds.$.status': 'failed', 'refunds.$.error': String(err?.message ?? err).slice(0, 300) }, $inc: { refundedPaise: -due } },
    );
    logger.error({ err, paymentId: String(payment._id), key, amountPaise: due }, 'refund failed');
    await recordEvent(EVENT.REFUND_FAILED, { ...eventBase, severity: 'error', meta: { ...eventBase.meta, error: err?.message } });
    throw new AppError('REFUND_FAILED', 'The refund could not be issued. It will be retried.', 502);
  }

  await Payment.updateOne(
    { _id: payment._id, 'refunds.key': key },
    { $set: { 'refunds.$.status': 'processed', 'refunds.$.refundId': refundId } },
  );
  await recordEvent(EVENT.REFUND_DONE, { ...eventBase, meta: { ...eventBase.meta, refundId } });
  const fresh = await Payment.findById(payment._id);
  const status = refundedPaise(fresh) >= fresh.amountPaise ? 'refunded' : 'partially_refunded';
  await Payment.updateOne({ _id: payment._id }, { status });
  await Order.updateOne({ _id: payment.orderId }, { paymentStatus: status });
  fresh.status = status;
  return fresh;
}

/**
 * Refund one shipment's share of an online payment. Safe to call twice.
 *
 * An order paid in one go can hold several shipments. Each shipment is refunded only its own share
 * (items plus delivery fee, with order-level fees and discounts spread in proportion), and the
 * shares always add up to exactly what was paid.
 *
 * @param {{ _id: unknown, orderId: unknown }} shipment
 * @param {string} reason
 */
export async function refundShipmentIfPaid(shipment, reason) {
  const payment = await Payment.findOne({ orderId: shipment.orderId });
  if (!payment || payment.provider !== 'razorpay' || !CAPTURED_STATES.includes(payment.status)) return null;
  const siblings = await Shipment.find({ orderId: shipment.orderId }).sort({ _id: 1 }).select('_id fees').lean();
  const index = siblings.findIndex((row) => String(row._id) === String(shipment._id));
  if (index === -1) return null;
  const weights = siblings.map((row) => (row.fees?.itemsPaise ?? 0) + (row.fees?.deliveryPaise ?? 0));
  const shares = splitByWeight(payment.amountPaise, weights);
  return issueRefund(payment._id, { key: `shipment:${shipment._id}`, amountPaise: shares[index], reason });
}

/**
 * Refund cancelled, rejected, returned or undelivered shipments whose refund never ran, for example because the process
 * stopped right after the status change. Failed refunds are handled by `retryFailedRefunds`.
 * @param {{ since?: Date, limit?: number }} [options]
 */
export async function reconcileCancelledRefunds({ since = new Date(Date.now() - 7 * 86400000), limit = 200 } = {}) {
  const shipments = await Shipment.find({ status: { $in: ['CANCELLED', 'REJECTED', 'RETURNED', 'DELIVERY_FAILED'] }, updatedAt: { $gte: since } })
    .sort({ updatedAt: -1 })
    .limit(limit)
    .lean();
  let repaired = 0;
  for (const shipment of shipments) {
    const payment = await Payment.findOne({ orderId: shipment.orderId }).lean();
    if (!payment || payment.provider !== 'razorpay' || !CAPTURED_STATES.includes(payment.status)) continue;
    if (refundedPaise(payment) >= payment.amountPaise) continue;
    if ((payment.refunds ?? []).some((row) => row.key === `shipment:${shipment._id}`)) continue;
    try {
      await refundShipmentIfPaid(shipment, shipment.cancelReason || shipment.status);
      repaired += 1;
      await recordEvent(EVENT.RECONCILE_ACTION, { severity: 'warn', shipmentId: shipment._id, orderId: shipment.orderId, meta: { action: 'issued missing refund' } });
    } catch (err) {
      logger.error({ err, shipmentId: String(shipment._id) }, 'could not issue a missing refund');
    }
  }
  return { checked: shipments.length, repaired };
}

/**
 * Refund what is left of an online payment (or a given amount of it). COD is a no-op.
 * Pass a `key` to make the call idempotent; without one, each call is its own refund, still capped
 * at the amount paid.
 *
 * @param {string} orderId
 * @param {string} reason
 * @param {number} [amountPaise]
 * @param {{ key?: string }} [options]
 */
export async function refundIfPaid(orderId, reason, amountPaise, options = {}) {
  const payment = await Payment.findOne({ orderId });
  if (!payment) return null;
  return issueRefund(payment._id, { key: options.key ?? `order:${Date.now()}`, amountPaise, reason });
}

/**
 * Retry refunds that failed at Razorpay, and flag ones left half-done by a crash. A `pending` row
 * may already have moved money, so it is reported for a person to check and never retried blindly.
 */
export async function retryFailedRefunds() {
  const payments = await Payment.find({ 'refunds.status': { $in: ['failed', 'pending'] } }).limit(50);
  let retried = 0;
  for (const payment of payments) {
    for (const row of payment.refunds ?? []) {
      if (row.status === 'pending' && Date.now() - new Date(row.at ?? 0).getTime() > STUCK_PENDING_MS) {
        logger.warn({ paymentId: String(payment._id), key: row.key, amountPaise: row.amountPaise }, 'refund stuck pending; check Razorpay before retrying');
      }
      if (row.status !== 'failed' || !row.key) continue;
      try {
        await issueRefund(payment._id, { key: row.key, amountPaise: row.amountPaise, reason: row.reason ?? 'Retry' });
        retried += 1;
      } catch (err) {
        logger.error({ err, paymentId: String(payment._id), key: row.key }, 'refund retry failed');
      }
    }
  }
  return { retried };
}
