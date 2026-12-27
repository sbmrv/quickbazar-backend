import { ingestLocation } from './location.js';
import { Rider, RiderLocationLog } from './model.js';

/** Buffered points older than this say nothing useful about the current trip. */
const MAX_AGE_MS = 15 * 60 * 1000;
/** A point this recent still describes where the rider is now. */
const LIVE_MS = 60_000;
const SAMPLE_MS = 20_000;

/**
 * Upload of points buffered while the socket was down. The newest fresh point becomes the live
 * position; the rest only fill in the trip's history. Sending the same batch again adds nothing.
 * @param {string} userId
 * @param {Array<{ lat: number, lng: number, ts: number, heading?: number | null, speed?: number | null, accuracy?: number | null }>} points
 */
export async function ingestLocationBatch(userId, points) {
  const rider = await Rider.findOne({ userId, status: 'approved' }).select('availability currentShipmentId').lean();
  if (!rider || rider.availability === 'offline') return { live: false, stored: 0 };

  const now = Date.now();
  const usable = points
    .filter((p) => p.ts >= now - MAX_AGE_MS && p.ts <= now + LIVE_MS)
    .filter((p) => !(p.accuracy > 100) && !(p.speed > 40))
    .sort((a, b) => a.ts - b.ts);
  const newest = usable.at(-1);
  if (!newest) return { live: false, stored: 0 };

  const live = newest.ts >= now - LIVE_MS;
  const history = live ? usable.slice(0, -1) : usable;
  let stored = 0;
  if (rider.currentShipmentId && history.length) {
    const seen = await RiderLocationLog.find({ riderId: rider._id, ts: { $gte: new Date(history[0].ts - SAMPLE_MS) } })
      .select('ts')
      .lean();
    const taken = seen.map((row) => new Date(row.ts).getTime());
    const rows = [];
    for (const p of history) {
      if (taken.some((ts) => Math.abs(ts - p.ts) < SAMPLE_MS)) continue;
      taken.push(p.ts);
      rows.push({
        riderId: rider._id,
        shipmentId: rider.currentShipmentId,
        location: { type: 'Point', coordinates: [p.lng, p.lat] },
        speed: p.speed ?? undefined,
        heading: p.heading ?? undefined,
        accuracy: p.accuracy ?? undefined,
        ts: new Date(p.ts),
      });
    }
    if (rows.length) await RiderLocationLog.insertMany(rows);
    stored = rows.length;
  }
  if (live) await ingestLocation(userId, newest);
  return { live, stored };
}
