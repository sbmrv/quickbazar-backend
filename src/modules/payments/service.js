import mongoose from 'mongoose';
import { env } from '../../config/env.js';
import { razorpayClient, razorpayKeyId } from '../../config/razorpay.js';
import { AppError } from '../../utils/AppError.js';
import { logger } from '../../utils/logger.js';
import { writeAudit } from '../audit/service.js';
import { Order, Payment, Shipment } from '../orders/model.js';
import { EVENT, recordEvent } from '../deliveryEvents/service.js';
import { transitionShipment } from '../shipments/service.js';
import { CAPTURED_STATES, refundIfPaid } from './refunds.js';
import { paymentSignature, signaturesMatch, webhookSignature } from './sign.js';

export { refundIfPaid, refundShipmentIfPaid, retryFailedRefunds } from './refunds.js';

const seen = new mongoose.Schema(
  { eventId: { type: String, required: true, unique: true }, type: { type: String, required: true } },
  { timestamps: true },
);
const WebhookEvent = mongoose.models.WebhookEvent || mongoose.model('WebhookEvent', seen);

/**
 * @param {import('mongoose').Document} order
 */
export function checkoutPayload(order, providerOrderId) {
  if (order.paymentMethod !== 'ONLINE' || !providerOrderId) return null;
  return {
    keyId: razorpayKeyId(),
    orderId: providerOrderId,
    amount: order.pricing.grandTotal,
    currency: 'INR',
    name: 'QuickBazaar',
    description: order.orderNumber,
  };
}

/**
 * Create the Razorpay order for a pending online payment.
 * @param {import('mongoose').Document} order
 */
export async function createProviderOrder(order) {
  const client = razorpayClient();
  if (!client) throw new AppError('PAYMENT_NOT_CONFIGURED', 'Add Razorpay test keys before paying online.', 503);
  const created = await client.orders.create({
    amount: order.pricing.grandTotal,
    currency: 'INR',
    receipt: order.orderNumber,
  });
  await Payment.updateOne({ orderId: order._id }, { providerOrderId: created.id });
  return checkoutPayload(order, created.id);
}

/**
 * Move an unpaid online order to placed after a captured payment. Idempotent.
 * @param {string} providerOrderId
 * @param {string} providerPaymentId
 */
export async function capturePayment(providerOrderId, providerPaymentId) {
  // One conditional write decides who handles this capture, so the webhook and the checkout
  // callback cannot both run it.
  const payment = await Payment.findOneAndUpdate(
    { providerOrderId, status: { $nin: CAPTURED_STATES } },
    {
      $set: { status: 'captured', providerPaymentId },
      $push: { events: { type: 'payment.captured', at: new Date(), providerPaymentId } },
    },
    { returnDocument: 'after' },
  );
  if (!payment) return Payment.findOne({ providerOrderId });

  const order = await Order.findById(payment.orderId);
  if (!order) return payment;

  if (order.status === 'CANCELLED') {
    // The money arrived after we gave up on the order (the payment window ran out, or an earlier
    // attempt was reported failed). Nothing will be delivered, so give it back.
    logger.warn({ orderId: String(order._id), providerPaymentId }, 'payment captured after order was cancelled; refunding');
    await Payment.updateOne(
      { _id: payment._id },
      { $push: { events: { type: 'payment.captured_late', at: new Date(), providerPaymentId } } },
    );
    await recordEvent(EVENT.PAYMENT_CAPTURED_LATE, { severity: 'warn', orderId: order._id, meta: { providerPaymentId } });
    try {
      await refundIfPaid(String(order._id), 'Payment captured after the order was cancelled', undefined, { key: 'late-capture' });
    } catch (err) {
      // The refund row is marked failed and is retried by the reconcile job.
      logger.error({ err, orderId: String(order._id) }, 'late-capture refund failed');
    }
    return payment;
  }

  await Order.updateOne({ _id: order._id }, { paymentStatus: 'paid' });
  await Order.updateOne({ _id: order._id, status: 'PENDING_PAYMENT' }, { status: 'PLACED' });
  const shipments = await Shipment.find({ orderId: payment.orderId });
  for (const shipment of shipments) {
    if (shipment.status === 'PAYMENT_PENDING') {
      await transitionShipment(shipment, 'PLACED', 'system', 'system', 'Payment captured');
    }
  }
  return payment;
}

/**
 * @param {string} providerOrderId
 */
export async function failPayment(providerOrderId) {
  const payment = await Payment.findOne({ providerOrderId });
  if (!payment || payment.status === 'failed' || CAPTURED_STATES.includes(payment.status)) return payment;
  payment.status = 'failed';
  payment.events.push({ type: 'payment.failed', at: new Date() });
  await payment.save();
  await Order.updateOne({ _id: payment.orderId }, { paymentStatus: 'failed', status: 'CANCELLED' });
  const shipments = await Shipment.find({ orderId: payment.orderId });
  for (const shipment of shipments) {
    if (shipment.status === 'PAYMENT_PENDING') {
      await transitionShipment(shipment, 'CANCELLED', 'system', 'system', 'Payment failed');
    }
  }
  return payment;
}

/**
 * @param {string} orderId
 */
export async function expireUnpaidOrder(orderId) {
  const order = await Order.findById(orderId);
  if (!order || order.paymentMethod !== 'ONLINE' || order.paymentStatus === 'paid') return;
  if (order.paymentStatus === 'expired' || order.paymentStatus === 'failed') return;
  order.paymentStatus = 'expired';
  order.status = 'CANCELLED';
  await order.save();
  await Payment.updateOne({ orderId }, { status: 'expired' });
  const shipments = await Shipment.find({ orderId });
  for (const shipment of shipments) {
    if (shipment.status === 'PAYMENT_PENDING') {
      await transitionShipment(shipment, 'CANCELLED', 'system', 'system', 'Payment window expired');
    }
  }
}

/**
 * Verify the Checkout signature and capture. Safe to call twice.
 * @param {string} userId
 * @param {{ orderId: string, razorpayOrderId: string, razorpayPaymentId: string, razorpaySignature: string }} body
 */
export async function verifyCheckout(userId, body) {
  const order = await Order.findOne({ _id: body.orderId, buyerId: userId });
  if (!order) throw new AppError('NOT_FOUND', 'Order not found.', 404);
  const payment = await Payment.findOne({ orderId: order._id });
  if (!payment || payment.providerOrderId !== body.razorpayOrderId) {
    throw new AppError('PAYMENT_MISMATCH', 'That payment does not belong to this order.', 400);
  }
  if (!env.RAZORPAY_KEY_SECRET) throw new AppError('PAYMENT_NOT_CONFIGURED', 'Razorpay secret is missing.', 503);
  const expected = paymentSignature(body.razorpayOrderId, body.razorpayPaymentId, env.RAZORPAY_KEY_SECRET);
  if (!signaturesMatch(expected, body.razorpaySignature)) {
    throw new AppError('BAD_SIGNATURE', 'Payment signature did not match.', 400);
  }
  await capturePayment(body.razorpayOrderId, body.razorpayPaymentId);
  const fresh = await Order.findById(order._id);
  return fresh;
}

/**
 * Admin-triggered refund of what is left of an order's online payment.
 * @param {string} orderId
 * @param {string} reason
 * @param {{ actorId: string, ip: string }} actor
 */
export async function adminRefund(orderId, reason, actor) {
  const payment = await refundIfPaid(orderId, reason);
  await writeAudit({
    actorId: actor.actorId,
    action: 'payment.refund',
    entityType: 'Order',
    entityId: orderId,
    after: { reason, refundedPaise: payment?.refundedPaise ?? 0, status: payment?.status ?? null },
    ip: actor.ip,
  });
  return payment;
}

/**
 * @param {Buffer} rawBody
 * @param {string | undefined} signature
 */
export async function handleWebhook(rawBody, signature) {
  if (!env.RAZORPAY_WEBHOOK_SECRET) throw new AppError('PAYMENT_NOT_CONFIGURED', 'Webhook secret is missing.', 503);
  const expected = webhookSignature(rawBody, env.RAZORPAY_WEBHOOK_SECRET);
  if (!signaturesMatch(expected, signature ?? '')) throw new AppError('BAD_SIGNATURE', 'Webhook signature did not match.', 400);
  const body = JSON.parse(rawBody.toString('utf8'));
  const eventId = body?.payload?.payment?.entity?.id
    ? `${body.event}:${body.payload.payment.entity.id}`
    : `${body.event}:${body.created_at ?? ''}`;
  try {
    await WebhookEvent.create({ eventId, type: body.event });
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 11000) return { duplicate: true };
    throw err;
  }
  const entity = body?.payload?.payment?.entity ?? body?.payload?.refund?.entity;
  const providerOrderId = entity?.order_id;
  if (body.event === 'payment.captured' && providerOrderId) {
    await capturePayment(providerOrderId, entity.id);
  } else if (body.event === 'payment.failed' && providerOrderId) {
    await failPayment(providerOrderId);
  } else if (body.event === 'refund.processed' && providerOrderId) {
    await Payment.updateOne(
      { providerOrderId },
      { $push: { events: { type: 'refund.processed', at: new Date(), refundId: entity?.id } } },
    );
  }
  return { duplicate: false };
}

/**
 * @param {{ page: number, limit: number }} query
 */
export async function listPayments(query) {
  const skip = (query.page - 1) * query.limit;
  const [rows, total] = await Promise.all([
    Payment.find().sort({ createdAt: -1 }).skip(skip).limit(query.limit).lean(),
    Payment.countDocuments(),
  ]);
  return {
    rows: rows.map((row) => ({
      id: String(row._id),
      orderId: String(row.orderId),
      method: row.method,
      provider: row.provider,
      status: row.status,
      amountPaise: row.amountPaise,
      refunds: row.refunds ?? [],
    })),
    meta: { page: query.page, limit: query.limit, total },
  };
}
