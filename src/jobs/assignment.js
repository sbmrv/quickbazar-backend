import { Queue, Worker } from 'bullmq';
import { createBullConnection, getRedis } from '../config/redis.js';
import { AppError } from '../utils/AppError.js';
import { recordEvent } from '../modules/deliveryEvents/service.js';
import { EVENT } from '../modules/deliveryEvents/types.js';
import { notifyUser } from '../modules/notifications/service.js';
import { Shipment } from '../modules/orders/model.js';
import { ASSIGNABLE_STATUSES, claimShipmentForRider } from '../modules/riders/claim.js';
import { riderGeoKey } from '../modules/riders/geoKey.js';
import { Rider } from '../modules/riders/model.js';
import { getSetting } from '../modules/settings/service.js';
import { Store } from '../modules/stores/model.js';
import { emitRoom } from '../sockets/hub.js';
import { defaultJobOptions } from './queueDefaults.js';
import { registerJob } from './registry.js';
import { attachWorkerLogging } from './workerLogging.js';

// The shared defaults include removeOnComplete: job ids dedupe only while a job exists, so a
// finished job that kept its id would silently drop a later step with the same id (for example
// step 1 after a rejection restarts the search) and the shipment would stall.
const queue = new Queue('assignment', { connection: createBullConnection(), defaultJobOptions });
registerJob('assignment', { queue });

/**
 * @param {string} shipmentId
 */
export async function enqueueAssignment(shipmentId, suffix = '0-0') {
  // A job that failed for good keeps its id, so a restart passes a new suffix to avoid being dropped.
  await queue.add('offer', { shipmentId, step: 0, cursor: 0 }, { jobId: `assign-${shipmentId}-${suffix}` });
}

export function startAssignmentWorker() {
  const worker = new Worker(
    'assignment',
    async (job) => {
      if (job.name === 'expire') await expireOffer(job.data);
      else await offerNext(job.data);
    },
    { connection: createBullConnection() },
  );
  return attachWorkerLogging(worker, 'assignment');
}

/**
 * @param {{ shipmentId: string, step: number, cursor: number }} data
 */
async function offerNext(data) {
  const shipment = await Shipment.findById(data.shipmentId);
  if (!shipment || shipment.riderId || !ASSIGNABLE_STATUSES.includes(shipment.status)) return;
  const settings = await getSetting('rider');
  const steps = settings.offerRadiusKmSteps ?? [2, 4, 6];
  if (data.step >= steps.length) {
    shipment.assignment = { ...(shipment.assignment ?? {}), state: 'UNASSIGNED' };
    await shipment.save();
    emitRoom('admin:ops', 'shipment:status', { shipmentId: String(shipment._id), status: 'UNASSIGNED' });
    await recordEvent(EVENT.ASSIGNMENT_EXHAUSTED, {
      severity: 'error',
      shipmentId: shipment._id,
      orderId: shipment.orderId,
      meta: { offers: shipment.assignment?.offers?.length ?? 0 },
    });
    return;
  }
  const store = await Store.findById(shipment.storeId).lean();
  if (!store) return;
  const redis = getRedis();
  const nearby = await redis.geosearch(
    riderGeoKey(store.city),
    'FROMLONLAT',
    store.location.coordinates[0],
    store.location.coordinates[1],
    'BYRADIUS',
    steps[data.step],
    'km',
    'ASC',
    'COUNT',
    5,
  );
  const offered = new Set((shipment.assignment?.offers ?? []).map((row) => String(row.riderId)));
  let chosen = null;
  for (const riderId of nearby) {
    if (offered.has(String(riderId))) continue;
    const rider = await Rider.findOne({ _id: riderId, availability: 'online', status: 'approved' });
    if (rider) {
      chosen = rider;
      break;
    }
  }
  if (!chosen) {
    await queue.add('offer', { shipmentId: data.shipmentId, step: data.step + 1, cursor: 0 }, { jobId: `assign-${data.shipmentId}-${data.step + 1}` });
    return;
  }
  const expiresAt = new Date(Date.now() + (settings.offerTimeoutSec ?? 25) * 1000);
  const offers = [...(shipment.assignment?.offers ?? []), { riderId: chosen._id, offeredAt: new Date(), expiresAt, response: 'pending' }];
  shipment.assignment = { state: 'OFFERED', offers };
  await shipment.save();
  emitRoom(`user:${chosen.userId}`, 'rider:offer', {
    shipmentId: String(shipment._id),
    storeId: String(shipment.storeId),
    distanceKm: shipment.distanceKm,
    expiresAt: expiresAt.toISOString(),
    earningPaise: settings.basePayPaise + Math.round(shipment.distanceKm * settings.perKmPaise),
  });
  await recordEvent(EVENT.OFFER_SENT, {
    shipmentId: shipment._id,
    orderId: shipment.orderId,
    riderId: chosen._id,
    meta: { step: data.step, radiusKm: steps[data.step] },
  });
  await queue.add(
    'expire',
    { shipmentId: data.shipmentId, riderId: String(chosen._id), step: data.step },
    { delay: (settings.offerTimeoutSec ?? 25) * 1000, jobId: `offer-${shipment._id}-${chosen._id}` },
  );
}

/**
 * @param {{ shipmentId: string, riderId: string, step: number }} data
 */
async function expireOffer(data) {
  const shipment = await Shipment.findById(data.shipmentId);
  if (!shipment || shipment.riderId) return;
  const offers = shipment.assignment?.offers ?? [];
  const offer = offers.find((row) => String(row.riderId) === data.riderId && row.response === 'pending');
  if (!offer) return;
  offer.response = 'timeout';
  shipment.assignment = { state: 'OFFERED', offers };
  shipment.markModified('assignment');
  await shipment.save();
  await recordEvent(EVENT.OFFER_TIMEOUT, { severity: 'warn', shipmentId: shipment._id, orderId: shipment.orderId, riderId: data.riderId });
  const rider = await Rider.findById(data.riderId).lean();
  if (rider) emitRoom(`user:${rider.userId}`, 'rider:offer:expired', { shipmentId: data.shipmentId });
  await notifyUser(rider?.userId, { title: 'Offer expired', body: 'Looking for another rider.', refType: 'shipment', refId: data.shipmentId }).catch(() => {});
  await queue.add('offer', { shipmentId: data.shipmentId, step: data.step, cursor: 0 }, { jobId: `assign-${data.shipmentId}-${data.step}-next-${data.riderId}` });
}

/**
 * @param {string} userId
 * @param {string} shipmentId
 * @param {boolean} accept
 */
export async function respondToOffer(userId, shipmentId, accept) {
  const rider = await Rider.findOne({ userId, status: 'approved' });
  if (!rider) throw new AppError('RIDER_REQUIRED', 'Ask an admin to approve your rider profile.', 403);
  const shipment = await Shipment.findById(shipmentId);
  if (!shipment) throw new AppError('NOT_FOUND', 'Shipment not found.', 404);
  // A retried accept: the shipment is already this rider's, so say so instead of "offer gone".
  if (accept && String(shipment.riderId) === String(rider._id)) return shipment;
  const offers = shipment.assignment?.offers ?? [];
  const offer = [...offers].reverse().find((row) => String(row.riderId) === String(rider._id) && row.response === 'pending');
  if (!offer) {
    if (!accept) return shipment;
    throw new AppError('OFFER_GONE', 'This offer is no longer available.', 409);
  }
  if (accept) {
    try {
      await claimShipmentForRider(rider._id, shipment._id);
    } catch (err) {
      if (err instanceof AppError && err.code === 'SHIPMENT_UNAVAILABLE') {
        offer.response = 'expired';
        shipment.markModified('assignment');
        await shipment.save();
        await recordEvent(EVENT.OFFER_GONE, { severity: 'warn', shipmentId: shipment._id, orderId: shipment.orderId, riderId: rider._id });
        throw new AppError('OFFER_GONE', 'This offer is no longer available.', 409);
      }
      throw err;
    }
    offer.response = 'accepted';
    shipment.riderId = rider._id;
    shipment.assignment = { state: 'ASSIGNED', offers };
  } else {
    offer.response = 'rejected';
    shipment.assignment = { state: 'OFFERED', offers };
  }
  shipment.markModified('assignment');
  await shipment.save();
  await recordEvent(accept ? EVENT.OFFER_ACCEPTED : EVENT.OFFER_REJECTED, {
    shipmentId: shipment._id,
    orderId: shipment.orderId,
    riderId: rider._id,
    actor: { kind: 'rider', id: String(userId) },
  });
  if (!accept) {
    await queue.add('offer', { shipmentId, step: 0, cursor: 0 }, { jobId: `assign-${shipmentId}-reject-${rider._id}` });
  }
  return shipment;
}
