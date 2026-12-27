import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError.js';
import { writeAudit } from '../audit/service.js';
import { restockLine, settleLine } from '../cart/service.js';
import { notifyUser } from '../notifications/service.js';
import { Order } from '../orders/model.js';
import { Seller } from '../sellers/model.js';
import { emitRoom } from '../../sockets/hub.js';
import { canTransition, deriveOrderStatus } from './machine.js';
import { Shipment } from '../orders/model.js';
import { refundShipmentIfPaid } from '../payments/refunds.js';
import { releaseRider } from '../riders/claim.js';
import { Rider } from '../riders/model.js';
import { logger } from '../../utils/logger.js';
import { EVENT, recordEvent } from '../deliveryEvents/service.js';

/** Statuses that end a rider's trip, whoever triggers them (rider, buyer, seller, admin or system). */
const RELEASES_RIDER = ['DELIVERED', 'DELIVERY_FAILED', 'CANCELLED', 'REJECTED'];

/**
 * Follow-up steps run after the status change is saved. If one fails the shipment has still moved,
 * so log it loudly (a reconcile job repairs ledger and refund gaps) instead of hiding it.
 * @param {string} label
 * @param {Record<string, unknown>} context
 */
const logFailure = (label, context, type = EVENT.FOLLOW_UP_FAILED) => (err) => {
  logger.error({ err, ...context }, label);
  return recordEvent(type, {
    severity: 'error',
    shipmentId: context.shipmentId,
    orderId: context.orderId,
    from: context.from,
    to: context.to,
    meta: { step: label, error: err?.message },
  });
};

/**
 * @param {Record<string, any>} shipment
 * @param {'buyer' | 'seller' | 'rider' | 'admin'} audience
 */
export function toShipmentView(shipment, audience) {
  const ready = ['READY_FOR_PICKUP', 'PICKED_UP', 'ARRIVED', 'DELIVERED'].includes(shipment.status);
  return {
    id: String(shipment._id),
    orderId: String(shipment.orderId),
    shipmentNumber: shipment.shipmentNumber,
    storeId: String(shipment.storeId),
    sellerId: String(shipment.sellerId),
    status: shipment.status,
    deliveryMode: shipment.deliveryMode,
    etaMinutesPromised: shipment.etaMinutesPromised,
    distanceKm: shipment.distanceKm,
    items: shipment.items,
    fees: shipment.fees,
    timeline: shipment.timeline ?? [],
    cancelReason: shipment.cancelReason ?? '',
    pickupCode: (audience === 'seller' || audience === 'admin') && ready ? shipment.pickupCode : undefined,
    deliveryOtp: audience === 'buyer' || audience === 'admin' ? shipment.deliveryOtp : undefined,
    deliveredAt: shipment.deliveredAt ?? null,
    goodsReturnedAt: shipment.goodsReturnedAt ?? null,
    // The rider needs the cash to collect but must never see the codes: the delivery OTP is how the
    // buyer proves the handover, and the pickup code is how the seller does.
    codAmountPaise: audience === 'rider' || audience === 'admin' ? shipment.cod?.amountPaise : undefined,
  };
}

async function syncOrder(orderId) {
  const shipments = await Shipment.find({ orderId }).select('status').lean();
  const status = deriveOrderStatus(shipments.map((row) => row.status));
  await Order.updateOne({ _id: orderId }, { status });
  return status;
}

/**
 * @param {Record<string, any>} shipment
 */
async function broadcast(shipment, title, body) {
  const payload = {
    shipmentId: String(shipment._id),
    orderId: String(shipment.orderId),
    storeId: String(shipment.storeId),
    status: shipment.status,
  };
  emitRoom(`store:${shipment.storeId}`, 'shipment:status', payload);
  emitRoom(`shipment:${shipment._id}`, 'shipment:status', payload);
  emitRoom(`user:${shipment.buyerId}`, 'shipment:status', payload);
  emitRoom('admin:ops', 'shipment:status', payload);
  await notifyUser(shipment.buyerId, { title, body, refType: 'shipment', refId: String(shipment._id) });
}

/**
 * Move a shipment to a new status. The change is one conditional write that only applies if the
 * shipment is still in the status the caller saw, so two requests racing for the same move cannot
 * both win: the loser gets a 409 and none of the follow-up steps (ledger, refund, restock) repeat.
 *
 * Returns the saved shipment. Use the returned document, not the one passed in, for anything
 * further: the passed-in document is not updated.
 *
 * @param {import('mongoose').Document} shipment
 * @param {string} to
 * @param {'seller' | 'buyer' | 'rider' | 'admin' | 'system'} actor
 * @param {string} by
 * @param {string} [note]
 * @param {Record<string, unknown>} [extra] extra fields to save in the same write, such as `cod`
 */
export async function transitionShipment(shipment, to, actor, by, note = '', extra = {}) {
  const eventBase = { shipmentId: shipment._id, orderId: shipment.orderId, from: shipment.status, to, actor: { kind: actor, id: by } };
  if (!canTransition(shipment.status, to, actor)) {
    await recordEvent(EVENT.TRANSITION_REJECTED, { ...eventBase, severity: 'warn', meta: { reason: 'illegal' } });
    throw new AppError('ILLEGAL_TRANSITION', `Cannot move this shipment from ${shipment.status} to ${to}.`, 409);
  }
  const previous = shipment.status;
  const set = { ...extra, status: to };
  if (to === 'REJECTED' || to === 'CANCELLED') set.cancelReason = note;
  if (to === 'DELIVERED') set.deliveredAt = new Date();
  const moved = await Shipment.updateOne(
    { _id: shipment._id, status: previous },
    { $set: set, $push: { timeline: { status: to, at: new Date(), by, note } } },
  );
  if (moved.modifiedCount !== 1) {
    await recordEvent(EVENT.TRANSITION_REJECTED, { ...eventBase, severity: 'warn', meta: { reason: 'lost race' } });
    throw new AppError('ILLEGAL_TRANSITION', 'This shipment was just updated by someone else. Refresh and try again.', 409);
  }
  const current = (await Shipment.findById(shipment._id)) ?? shipment;
  const context = { shipmentId: String(current._id), orderId: String(current.orderId), from: previous, to };
  await recordEvent(EVENT.TRANSITION, { ...eventBase, from: previous, riderId: current.riderId, sellerId: current.sellerId, meta: { note } });
  if (RELEASES_RIDER.includes(to)) await releaseRider(current.riderId, current._id);
  if ((to === 'CANCELLED' || to === 'REJECTED') && current.riderId) {
    const rider = await Rider.findById(current.riderId).select('userId').lean();
    if (rider) emitRoom(`user:${rider.userId}`, 'rider:trip:cancelled', { shipmentId: String(current._id) });
  }

  const restockFrom = ['PLACED', 'ACCEPTED', 'PACKING', 'READY_FOR_PICKUP', 'PAYMENT_PENDING'];
  if ((to === 'REJECTED' || to === 'CANCELLED') && restockFrom.includes(previous)) {
    for (const item of current.items) {
      await restockLine(null, { productId: item.productId, sku: item.sku, qty: item.qty });
    }
  }
  if (to === 'DELIVERED') {
    for (const item of current.items) {
      await settleLine({ productId: item.productId, sku: item.sku, qty: item.qty });
    }
  }
  await syncOrder(current.orderId);
  await broadcast(current, `Order ${to.toLowerCase()}`, note || `Shipment is now ${to}.`);
  if (to === 'PLACED') {
    emitRoom(`store:${current.storeId}`, 'shipment:new', {
      shipmentId: String(current._id),
      orderId: String(current.orderId),
      shipmentNumber: current.shipmentNumber,
      status: current.status,
    });
    const { getSetting } = await import('../settings/service.js');
    const { scheduleSellerAccept } = await import('../../jobs/sellerAccept.js');
    const sellerSetting = await getSetting('seller');
    const seller = await Seller.findById(current.sellerId).select('userId').lean();
    if (seller) {
      await notifyUser(seller.userId, { title: 'New order', body: current.shipmentNumber, refType: 'shipment', refId: String(current._id) });
    }
    await scheduleSellerAccept(String(current._id), sellerSetting.acceptTimeoutSec).catch(
      logFailure('could not schedule the seller accept timeout', context),
    );
  }
  if (to === 'ACCEPTED') {
    const { enqueueAssignment } = await import('../../jobs/assignment.js');
    await enqueueAssignment(String(current._id)).catch(logFailure('could not enqueue rider assignment', context));
  }
  if (to === 'REJECTED' || to === 'CANCELLED' || to === 'RETURNED' || to === 'DELIVERY_FAILED') {
    const { reverseDeliveryLedger } = await import('../ledger/service.js');
    if (previous === 'DELIVERED' || to === 'RETURNED') await reverseDeliveryLedger(current);
    // Only this shipment's share goes back, not the whole order's payment.
    await refundShipmentIfPaid(current, note || to).catch(logFailure('shipment refund failed', context));
  }
  if (to === 'DELIVERED') {
    const { postDeliveryLedger } = await import('../ledger/service.js');
    await postDeliveryLedger(current).catch(logFailure('delivery ledger post failed', context, EVENT.LEDGER_FAILED));
  }
  return current;
}

/**
 * @param {string} shipmentId
 */
export async function timeoutReject(shipmentId) {
  const shipment = await Shipment.findById(shipmentId);
  if (!shipment || shipment.status !== 'PLACED') return;
  await transitionShipment(shipment, 'REJECTED', 'system', 'system', 'Seller did not accept in time');
}

/**
 * @param {string} sellerUserId
 */
export async function listSellerShipments(sellerUserId) {
  const seller = await Seller.findOne({ userId: sellerUserId, status: 'approved' }).lean();
  if (!seller) throw new AppError('SELLER_REQUIRED', 'Apply to sell before continuing.', 403);
  const rows = await Shipment.find({ sellerId: seller._id }).sort({ createdAt: -1 }).limit(50).lean();
  return rows.map((row) => toShipmentView(row, 'seller'));
}

/**
 * @param {string} sellerUserId
 * @param {string} shipmentId
 * @param {string} to
 * @param {string} [note]
 */
export async function sellerTransition(sellerUserId, shipmentId, to, note = '') {
  const seller = await Seller.findOne({ userId: sellerUserId, status: 'approved' }).lean();
  if (!seller) throw new AppError('SELLER_REQUIRED', 'Apply to sell before continuing.', 403);
  const shipment = await Shipment.findOne({ _id: shipmentId, sellerId: seller._id });
  if (!shipment) throw new AppError('NOT_FOUND', 'Shipment not found.', 404);
  if (to === 'REJECTED' && note.trim().length < 3) {
    throw new AppError('VALIDATION_ERROR', 'A reject reason is required.', 400);
  }
  return toShipmentView(await transitionShipment(shipment, to, 'seller', sellerUserId, note), 'seller');
}

/** Ended without a sale. */
const UNSOLD = ['DELIVERY_FAILED', 'CANCELLED', 'REJECTED'];

/**
 * True when the goods left the shop and were never sold: a failed delivery, or a cancel or reject
 * after the rider picked them up. Their stock stays reserved until someone confirms they are back.
 * @param {Record<string, any>} shipment
 */
export function awaitsReturn(shipment) {
  const statuses = (shipment.timeline ?? []).map((row) => row.status);
  if (!UNSOLD.includes(shipment.status) || statuses.includes('DELIVERED')) return false;
  return shipment.status === 'DELIVERY_FAILED' || statuses.includes('PICKED_UP');
}

/**
 * Put returned goods back on sale. The mark and the restock commit together, and calling it again
 * changes nothing.
 * @param {Record<string, any>} shipment
 * @param {{ kind: 'seller' | 'admin', id: string }} actor
 * @returns {Promise<boolean>} true if this call restocked
 */
async function returnToStock(shipment, actor) {
  if (!shipment.goodsReturnedAt && !awaitsReturn(shipment)) {
    throw new AppError('NOTHING_TO_RETURN', 'There is no stock waiting to be returned for this shipment.', 409);
  }
  const at = new Date();
  let restocked = false;
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const marked = await Shipment.updateOne(
        { _id: shipment._id, status: shipment.status, goodsReturnedAt: null },
        { $set: { goodsReturnedAt: at }, $push: { timeline: { status: shipment.status, at, by: actor.id, note: 'Goods returned to the store' } } },
        { session },
      );
      restocked = marked.modifiedCount === 1;
      if (!restocked) return;
      for (const item of shipment.items) {
        await restockLine(session, { productId: item.productId, sku: item.sku, qty: item.qty });
      }
    });
  } finally {
    await session.endSession();
  }
  if (restocked) {
    await recordEvent(EVENT.GOODS_RETURNED, { shipmentId: shipment._id, orderId: shipment.orderId, sellerId: shipment.sellerId, actor });
  }
  return restocked;
}

/**
 * The shopkeeper confirms the goods are back in their shop.
 * @param {string} sellerUserId
 * @param {string} shipmentId
 */
export async function markGoodsReturned(sellerUserId, shipmentId) {
  const seller = await Seller.findOne({ userId: sellerUserId, status: 'approved' }).lean();
  if (!seller) throw new AppError('SELLER_REQUIRED', 'Apply to sell before continuing.', 403);
  const shipment = mongoose.isValidObjectId(shipmentId) ? await Shipment.findOne({ _id: shipmentId, sellerId: seller._id }) : null;
  if (!shipment) throw new AppError('NOT_FOUND', 'Shipment not found.', 404);
  await returnToStock(shipment, { kind: 'seller', id: String(sellerUserId) });
  return toShipmentView((await Shipment.findById(shipment._id)) ?? shipment, 'seller');
}

/**
 * The same confirmation from an admin, for example when the shopkeeper cannot do it.
 * @param {string} shipmentId
 * @param {{ actorId: string, ip: string }} actor
 */
export async function adminMarkGoodsReturned(shipmentId, actor) {
  const shipment = mongoose.isValidObjectId(shipmentId) ? await Shipment.findById(shipmentId) : null;
  if (!shipment) throw new AppError('NOT_FOUND', 'Shipment not found.', 404);
  if (await returnToStock(shipment, { kind: 'admin', id: String(actor.actorId) })) {
    await writeAudit({ actorId: actor.actorId, action: 'shipment.goods_returned', entityType: 'Shipment', entityId: String(shipment._id), after: { restocked: true }, ip: actor.ip });
  }
  return toShipmentView((await Shipment.findById(shipment._id)) ?? shipment, 'admin');
}

/**
 * @param {string} buyerId
 * @param {string} orderId
 * @param {string} note
 */
export async function buyerCancel(buyerId, orderId, note) {
  const shipments = await Shipment.find({ orderId, buyerId });
  if (shipments.length === 0) throw new AppError('NOT_FOUND', 'Order not found.', 404);
  for (const shipment of shipments) {
    if (!canTransition(shipment.status, 'CANCELLED', 'buyer')) {
      throw new AppError('ILLEGAL_TRANSITION', 'This order can no longer be cancelled.', 409);
    }
  }
  for (const shipment of shipments) {
    await transitionShipment(shipment, 'CANCELLED', 'buyer', buyerId, note || 'Cancelled by buyer');
  }
  return { cancelled: true };
}

/**
 * @param {string} shipmentId
 * @param {string} to
 * @param {string} note
 * @param {{ actorId: string, ip: string }} actor
 */
export async function adminTransition(shipmentId, to, note, actor) {
  const shipment = await Shipment.findById(shipmentId);
  if (!shipment) throw new AppError('NOT_FOUND', 'Shipment not found.', 404);
  const before = shipment.status;
  const updated = await transitionShipment(shipment, to, 'admin', actor.actorId, note || 'Updated by admin');
  await writeAudit({
    actorId: actor.actorId,
    action: 'shipment.status',
    entityType: 'Shipment',
    entityId: String(shipment._id),
    before: { status: before },
    after: { status: to },
    ip: actor.ip,
  });
  return toShipmentView(updated, 'admin');
}
