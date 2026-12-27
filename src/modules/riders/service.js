import mongoose from 'mongoose';
import { getRedis } from '../../config/redis.js';
import { AppError } from '../../utils/AppError.js';
import { emitRoom } from '../../sockets/hub.js';
import { writeAudit } from '../audit/service.js';
import { User } from '../auth/model.js';
import { Order, Shipment } from '../orders/model.js';
import { toShipmentView, transitionShipment } from '../shipments/service.js';
import { Payout } from '../ledger/model.js';
import { balancePaise } from '../ledger/service.js';
import { respondToOffer } from '../../jobs/assignment.js';
import { EVENT, recordEvent } from '../deliveryEvents/service.js';
import { Store } from '../stores/model.js';
import { claimShipmentForRider } from './claim.js';
import { checkHandoverPlace } from './geofence.js';
import { riderGeoKey } from './geoKey.js';
import { maskedPayoutUpi } from './payoutMethod.js';
import { offerPickup, tripContacts } from './tripDetails.js';
import { verifyHandoverCode } from './handover.js';
import { Rider } from './model.js';
import { unassignRider } from './unassign.js';

/**
 * @param {string} userId
 * @param {{ city: string, vehicleType?: string, vehicleNo?: string }} body
 */
export async function applyRider(userId, body) {
  const existing = await Rider.findOne({ userId });
  if (existing && existing.status !== 'rejected') return existing;
  const rider = await Rider.findOneAndUpdate(
    { userId },
    { userId, city: body.city, vehicleType: body.vehicleType ?? 'bike', vehicleNo: body.vehicleNo ?? '', status: 'pending' },
    { upsert: true, returnDocument: 'after' },
  );
  await User.updateOne({ _id: userId }, { $addToSet: { pendingRoles: 'rider' } });
  return rider;
}

/**
 * @param {string} riderId
 * @param {'approved' | 'suspended'} status
 * @param {{ actorId: string, ip: string }} actor
 */
export async function setRiderStatus(riderId, status, actor) {
  const rider = await Rider.findById(riderId);
  if (!rider) throw new AppError('NOT_FOUND', 'Rider not found.', 404);
  const before = rider.status;
  rider.status = status;
  await rider.save();
  if (status === 'approved') {
    await User.updateOne({ _id: rider.userId }, { $addToSet: { roles: 'rider' }, $pull: { pendingRoles: 'rider' } });
  }
  await writeAudit({
    actorId: actor.actorId,
    action: `rider.${status === 'approved' ? 'approve' : 'suspend'}`,
    entityType: 'Rider',
    entityId: String(rider._id),
    before: { status: before },
    after: { status },
    ip: actor.ip,
  });
  return rider;
}

/**
 * @param {string} userId
 * @param {'online' | 'offline'} availability
 */
export async function setAvailability(userId, availability) {
  const rider = await Rider.findOne({ userId, status: 'approved' });
  if (!rider) throw new AppError('RIDER_REQUIRED', 'Ask an admin to approve your rider profile.', 403);
  if (rider.availability === 'busy') {
    if (availability === 'offline') throw new AppError('RIDER_BUSY', 'Finish the current trip before going offline.', 409);
    return rider;
  }
  // Conditional write so this cannot overwrite a trip claimed a moment ago.
  const updated = await Rider.findOneAndUpdate(
    { _id: rider._id, availability: { $ne: 'busy' } },
    { availability, lastSeenAt: new Date() },
    { returnDocument: 'after' },
  );
  if (!updated) throw new AppError('RIDER_BUSY', 'You were just assigned a trip.', 409);
  if (availability === 'offline') {
    const redis = getRedis();
    await redis.zrem(riderGeoKey(updated.city), String(updated._id));
    await redis.del(`rider:${updated._id}:loc`);
  }
  return updated;
}

/**
 * @param {string} userId
 */
export async function currentTrip(userId) {
  const rider = await Rider.findOne({ userId }).lean();
  if (!rider) return null;
  const shipment = rider.currentShipmentId ? await Shipment.findById(rider.currentShipmentId).lean() : null;
  // After a reconnect the app also needs any offer still waiting for an answer.
  const offered = shipment
    ? null
    : await Shipment.findOne({
        riderId: null,
        'assignment.offers': { $elemMatch: { riderId: rider._id, response: 'pending', expiresAt: { $gt: new Date() } } },
      }).lean();
  const offer = offered?.assignment.offers.find((row) => String(row.riderId) === String(rider._id) && row.response === 'pending');
  const contacts = shipment && rider.status === 'approved' ? await tripContacts(shipment, rider._id) : { pickup: null, dropoff: null };
  return {
    rider,
    shipment: shipment ? { ...toShipmentView(shipment, 'rider'), ...contacts } : null,
    offer: offer
      ? {
          shipmentId: String(offered._id),
          storeId: String(offered.storeId),
          distanceKm: offered.distanceKm,
          expiresAt: offer.expiresAt,
          pickup: await offerPickup(offered.storeId),
        }
      : null,
  };
}

/**
 * @param {string} userId
 * @param {string} shipmentId
 * @param {'accept' | 'reject' | 'pickup' | 'arrived' | 'deliver' | 'fail'} action
 * @param {Record<string, any>} body
 */
export async function riderAction(userId, shipmentId, action, body) {
  const rider = await Rider.findOne({ userId, status: 'approved' });
  if (!rider) throw new AppError('RIDER_REQUIRED', 'Ask an admin to approve your rider profile.', 403);
  // Responses go to the rider's app, so they use the rider view: it must never carry the pickup
  // code or the delivery OTP, which prove the handovers the rider is being asked to confirm.
  if (action === 'accept' || action === 'reject') {
    return toShipmentView(await respondToOffer(userId, shipmentId, action === 'accept'), 'rider');
  }
  const shipment = await Shipment.findOne({ _id: shipmentId, riderId: rider._id });
  if (!shipment && action === 'release') {
    // A retried release: the rider is already off the shipment, so say so instead of failing.
    const released = await Shipment.findOne({ _id: shipmentId, 'assignment.offers': { $elemMatch: { riderId: rider._id, response: 'released' } } });
    if (released) return toShipmentView(released, 'rider');
  }
  if (!shipment) throw new AppError('NOT_FOUND', 'Shipment not found.', 404);
  const done = (moved) => toShipmentView(moved, 'rider');
  const base = { shipmentId: shipment._id, orderId: shipment.orderId, riderId: rider._id, actor: { kind: 'rider', id: String(userId) } };
  // A rider on a bad network retries; repeating a step that already happened is a harmless no-op.
  const replay = { pickup: 'PICKED_UP', arrived: 'ARRIVED', deliver: 'DELIVERED', fail: 'DELIVERY_FAILED' }[action];
  if (shipment.status === replay) return done(shipment);

  if (action === 'release') {
    await unassignRider(shipment, { actor: base.actor, reason: String(body.reason ?? '') });
    return done(await Shipment.findById(shipment._id));
  }
  if (action === 'pickup') {
    await verifyHandoverCode(shipment, 'pickup', body.code, base);
    const picked = await transitionShipment(shipment, 'PICKED_UP', 'rider', userId, '');
    const store = await Store.findById(shipment.storeId).select('location').lean();
    await checkHandoverPlace('pickup', store?.location?.coordinates, base);
    return done(picked);
  }
  if (action === 'arrived') {
    return done(await transitionShipment(shipment, 'ARRIVED', 'rider', userId, ''));
  }
  if (action === 'deliver') {
    await verifyHandoverCode(shipment, 'otp', body.otp, base);
    const order = await Order.findById(shipment.orderId).lean();
    const extra = {};
    if (order?.paymentMethod === 'COD') {
      const due = shipment.cod?.amountPaise ?? order.pricing.grandTotal;
      if (Number(body.codAmountPaise) !== due) {
        await recordEvent(EVENT.COD_AMOUNT_MISMATCH, { ...base, severity: 'warn', meta: { duePaise: due, reportedPaise: Number(body.codAmountPaise) } });
        throw new AppError('COD_AMOUNT', 'Collected cash must equal the amount due.', 400);
      }
      extra.cod = { amountPaise: due, collectedAt: new Date(), collectedBy: rider._id };
    }
    // The cash details are saved in the same write as the status change, and the rider is freed
    // there too.
    const delivered = await transitionShipment(shipment, 'DELIVERED', 'rider', userId, '', extra);
    if (order?.paymentMethod === 'COD') {
      await Order.updateOne({ _id: order._id }, { paymentStatus: 'collected' });
      await recordEvent(EVENT.COD_COLLECTED, { ...base, meta: { amountPaise: extra.cod.amountPaise } });
    }
    await checkHandoverPlace('deliver', order?.addressSnapshot?.location?.coordinates, base);
    return done(delivered);
  }
  // action === 'fail'
  const failed = await transitionShipment(shipment, 'DELIVERY_FAILED', 'rider', userId, String(body.reason ?? ''));
  const order = await Order.findById(shipment.orderId).lean();
  if (order?.paymentMethod === 'COD') await User.updateOne({ _id: shipment.buyerId }, { $inc: { codStrikes: 1 } });
  return done(failed);
}

/**
 * @param {string} shipmentId
 * @param {string} riderId
 * @param {{ actorId: string, ip: string }} actor
 */
export async function manualAssign(shipmentId, riderId, actor) {
  if (!mongoose.isValidObjectId(riderId) || !mongoose.isValidObjectId(shipmentId)) {
    throw new AppError('NOT_FOUND', 'Rider or shipment not found.', 404);
  }
  const rider = await Rider.findOne({ _id: riderId, status: 'approved' });
  const shipment = await Shipment.findById(shipmentId);
  if (!rider || !shipment) throw new AppError('NOT_FOUND', 'Rider or shipment not found.', 404);
  // Fails with 409 if the shipment already has a rider, is not assignable, or the rider is not free.
  await claimShipmentForRider(rider._id, shipment._id);
  await Shipment.updateOne({ _id: shipment._id }, { $set: { 'assignment.state': 'ASSIGNED' } });
  emitRoom(`user:${rider.userId}`, 'rider:assigned', { shipmentId: String(shipment._id) });
  await recordEvent(EVENT.MANUAL_ASSIGN, {
    shipmentId: shipment._id,
    orderId: shipment.orderId,
    riderId: rider._id,
    actor: { kind: 'admin', id: String(actor.actorId) },
  });
  await writeAudit({
    actorId: actor.actorId,
    action: 'shipment.assign_rider',
    entityType: 'Shipment',
    entityId: String(shipment._id),
    before: { riderId: null },
    after: { riderId: String(rider._id) },
    ip: actor.ip,
  });
  return Shipment.findById(shipment._id);
}

export async function riderEarnings(userId) {
  const rider = await Rider.findOne({ userId }).lean();
  if (!rider) throw new AppError('RIDER_REQUIRED', 'Ask an admin to approve your rider profile.', 403);
  const payouts = await Payout.find({ accountType: 'rider', accountId: rider._id }).sort({ createdAt: -1 }).limit(20).lean();
  return {
    cashInHandPaise: rider.cashInHandPaise,
    payoutUpiId: await maskedPayoutUpi(rider._id),
    balancePaise: await balancePaise('rider', String(rider._id)),
    payouts: payouts.map((row) => ({
      id: String(row._id),
      amountPaise: row.amountPaise,
      status: row.status,
      utr: row.utr,
      periodStart: row.periodStart,
      periodEnd: row.periodEnd,
      createdAt: row.createdAt,
    })),
  };
}

export async function listRiders() {
  const rows = await Rider.find().sort({ createdAt: -1 }).limit(50).lean();
  return rows.map((row) => ({ ...row, id: String(row._id) }));
}
