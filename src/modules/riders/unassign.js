import { AppError } from '../../utils/AppError.js';
import { EVENT, recordEvent } from '../deliveryEvents/service.js';
import { Shipment } from '../orders/model.js';
import { ASSIGNABLE_STATUSES, releaseRider } from './claim.js';

/**
 * Take a rider off a shipment that has not been picked up, and put it back in the search. The rider
 * stays in the offer history so the search does not offer them the same shipment again.
 * @param {Record<string, any>} shipment
 * @param {{ actor: { kind: string, id: string }, reason: string }} options
 */
export async function unassignRider(shipment, { actor, reason }) {
  const riderId = shipment.riderId;
  if (!riderId) throw new AppError('NO_RIDER', 'This shipment has no rider.', 409);
  const others = (shipment.assignment?.offers ?? []).filter((offer) => String(offer.riderId) !== String(riderId));
  const offers = [...others, { riderId, offeredAt: new Date(), response: 'released' }];
  // Conditional on rider and status: once the goods are picked up this can no longer happen.
  const moved = await Shipment.updateOne(
    { _id: shipment._id, riderId, status: { $in: ASSIGNABLE_STATUSES } },
    { $set: { riderId: null, assignment: { state: 'OFFERED', offers }, 'watchdog.retries': 0 } },
  );
  if (moved.modifiedCount !== 1) {
    throw new AppError('TOO_LATE_TO_RELEASE', 'This shipment can no longer be taken off its rider.', 409);
  }
  await releaseRider(riderId, shipment._id);
  await recordEvent(EVENT.RIDER_RELEASED, { severity: 'warn', shipmentId: shipment._id, orderId: shipment.orderId, riderId, actor, meta: { reason } });
  const { enqueueAssignment } = await import('../../jobs/assignment.js');
  // If the queue is down the watchdog restarts the search.
  await enqueueAssignment(String(shipment._id), `release:${Date.now()}`).catch(() => {});
}
