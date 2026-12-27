import { AppError } from '../../utils/AppError.js';
import { EVENT, recordEvent } from '../deliveryEvents/service.js';
import { Shipment } from '../orders/model.js';
import { Rider } from './model.js';

/** Shipment states in which a rider can still be assigned. */
export const ASSIGNABLE_STATUSES = ['ACCEPTED', 'PACKING', 'READY_FOR_PICKUP'];
/** Shipment states in which an assigned rider is on an active trip. */
export const ACTIVE_TRIP_STATUSES = [...ASSIGNABLE_STATUSES, 'PICKED_UP', 'ARRIVED'];

const RECENT_CLAIM_MS = 2 * 60 * 1000;

/**
 * Atomically pair an online rider with an unassigned shipment.
 * Both writes are conditional, so two riders (or a rider and an admin) cannot take the same
 * shipment, and one rider cannot take two. If the shipment claim fails the rider is released.
 * @param {import('mongoose').Types.ObjectId | string} riderId
 * @param {import('mongoose').Types.ObjectId | string} shipmentId
 */
export async function claimShipmentForRider(riderId, shipmentId) {
  const riderClaim = await Rider.updateOne(
    { _id: riderId, status: 'approved', availability: 'online' },
    { $set: { availability: 'busy', currentShipmentId: shipmentId } },
  );
  if (riderClaim.modifiedCount !== 1) {
    throw new AppError('RIDER_UNAVAILABLE', 'Rider is not online and free.', 409);
  }
  const shipmentClaim = await Shipment.updateOne(
    { _id: shipmentId, riderId: null, status: { $in: ASSIGNABLE_STATUSES } },
    { $set: { riderId } },
  );
  if (shipmentClaim.modifiedCount !== 1) {
    await releaseRider(riderId, shipmentId);
    throw new AppError('SHIPMENT_UNAVAILABLE', 'This shipment can no longer be assigned.', 409);
  }
  await recordEvent(EVENT.RIDER_CLAIMED, { shipmentId, riderId });
}

/**
 * Free a rider once their trip has ended. A no-op if the rider has already moved on to another trip.
 * @param {import('mongoose').Types.ObjectId | string | undefined | null} riderId
 * @param {import('mongoose').Types.ObjectId | string} shipmentId
 */
export async function releaseRider(riderId, shipmentId) {
  if (!riderId) return;
  const released = await Rider.updateOne(
    { _id: riderId, currentShipmentId: shipmentId },
    { $set: { availability: 'online' }, $unset: { currentShipmentId: '' } },
  );
  if (released?.modifiedCount === 1) await recordEvent(EVENT.RIDER_RELEASED, { shipmentId, riderId });
}

/**
 * Self-heal riders stuck as busy after a crash or a path that never released them.
 * A rider is freed when their trip is missing, finished, or belongs to someone else.
 */
export async function reconcileBusyRiders() {
  const busy = await Rider.find({ availability: 'busy' }).select('_id currentShipmentId').lean();
  for (const rider of busy) {
    const shipment = rider.currentShipmentId
      ? await Shipment.findById(rider.currentShipmentId).select('status riderId updatedAt').lean()
      : null;
    const active = shipment && ACTIVE_TRIP_STATUSES.includes(shipment.status);
    const ownsIt = active && String(shipment.riderId) === String(rider._id);
    // A claim sets the rider first and the shipment second; leave that brief window alone.
    const claimInFlight = active && !shipment.riderId && Date.now() - new Date(shipment.updatedAt).getTime() < RECENT_CLAIM_MS;
    if (ownsIt || claimInFlight) continue;
    await Rider.updateOne(
      { _id: rider._id, availability: 'busy', currentShipmentId: rider.currentShipmentId },
      { $set: { availability: 'online' }, $unset: { currentShipmentId: '' } },
    );
  }
}
