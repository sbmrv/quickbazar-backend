import { getRedis } from '../../config/redis.js';
import { emitRoom } from '../../sockets/hub.js';
import { Shipment } from '../orders/model.js';
import { reconcileBusyRiders } from './claim.js';
import { riderGeoKey } from './geoKey.js';
import { Rider, RiderLocationLog } from './model.js';
import { locationSchema } from './validation.js';

const lastSample = new Map();
const CLOCK_SKEW_MS = 60_000;
/** A rider who just went online has not pinged yet; do not sweep them straight away. */
const SWEEP_GRACE_MS = 60_000;

/**
 * Validate a GPS ping, update Redis GEO, and relay it to the active shipment.
 * @param {string} userId
 * @param {unknown} input
 */
export async function ingestLocation(userId, input) {
  const parsed = locationSchema.safeParse(input);
  if (!parsed.success) return { accepted: false };
  const body = parsed.data;
  if (typeof body.accuracy === 'number' && body.accuracy > 100) return { accepted: false };
  if (typeof body.speed === 'number' && body.speed > 40) return { accepted: false };
  const rider = await Rider.findOne({ userId, status: 'approved' }).select('city availability currentShipmentId').lean();
  if (!rider || rider.availability === 'offline') return { accepted: false };

  const now = Date.now();
  const ts = typeof body.ts === 'number' && Math.abs(body.ts - now) <= CLOCK_SKEW_MS ? body.ts : now;
  const heading = body.heading ?? 0;
  const riderId = String(rider._id);
  const redis = getRedis();
  await redis.geoadd(riderGeoKey(rider.city), body.lng, body.lat, riderId);
  await redis.set(`rider:${riderId}:loc`, JSON.stringify({ lat: body.lat, lng: body.lng, heading, ts }), 'EX', 30);
  await Rider.updateOne({ _id: rider._id }, { $set: { lastSeenAt: new Date(now) } });

  if (rider.currentShipmentId) {
    emitRoom(`shipment:${rider.currentShipmentId}`, 'rider:location', {
      shipmentId: String(rider.currentShipmentId),
      lat: body.lat,
      lng: body.lng,
      heading,
      ts,
    });
    const prev = lastSample.get(riderId) ?? 0;
    if (now - prev > 20000) {
      lastSample.set(riderId, now);
      await RiderLocationLog.create({
        riderId: rider._id,
        shipmentId: rider.currentShipmentId,
        location: { type: 'Point', coordinates: [body.lng, body.lat] },
        speed: body.speed ?? undefined,
        heading: body.heading ?? undefined,
        accuracy: body.accuracy ?? undefined,
        ts: new Date(ts),
      });
    }
  } else {
    lastSample.delete(riderId);
  }
  return { accepted: true };
}

/**
 * Drop riders whose location key expired, and free riders stuck as busy.
 */
export async function cleanupStaleRiders() {
  const cutoff = new Date(Date.now() - SWEEP_GRACE_MS);
  const online = await Rider.find({ availability: 'online', $or: [{ lastSeenAt: { $lt: cutoff } }, { lastSeenAt: null }] }).lean();
  const redis = getRedis();
  for (const rider of online) {
    const loc = await redis.get(`rider:${rider._id}:loc`);
    if (loc) continue;
    await Rider.updateOne({ _id: rider._id, availability: 'online' }, { availability: 'offline' });
    await redis.zrem(riderGeoKey(rider.city), String(rider._id));
  }
  await reconcileBusyRiders();
}

/**
 * @param {string} city
 */
export async function snapshotCity(city) {
  const riders = await Rider.find({ city, availability: { $in: ['online', 'busy'] } }).lean();
  const redis = getRedis();
  const points = [];
  for (const rider of riders) {
    const raw = await redis.get(`rider:${rider._id}:loc`);
    if (!raw) continue;
    const loc = JSON.parse(raw);
    points.push({ riderId: String(rider._id), ...loc, availability: rider.availability });
  }
  const active = await Shipment.find({ status: { $in: ['ACCEPTED', 'PACKING', 'READY_FOR_PICKUP', 'PICKED_UP', 'ARRIVED'] } })
    .select('storeId status riderId')
    .limit(50)
    .lean();
  return { riders: points, shipments: active };
}
