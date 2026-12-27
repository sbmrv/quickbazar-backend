import { getRedis } from '../../config/redis.js';
import { haversineKm } from '../../utils/geo.js';
import { logger } from '../../utils/logger.js';
import { EVENT, recordEvent } from '../deliveryEvents/service.js';

/** GPS in a built-up area is often 50 to 100 m out, so only clear misses are worth a look. */
export const GEOFENCE_M = 250;

/**
 * Note a handover made away from where it should happen. It never blocks the rider: a missing or
 * poor GPS fix must not strand a delivery, and the pickup code and OTP already prove the handover.
 * @param {'pickup' | 'deliver'} step
 * @param {[number, number] | undefined} target GeoJSON [lng, lat]
 * @param {{ riderId: unknown, shipmentId: unknown, orderId?: unknown, actor?: object }} base
 */
export async function checkHandoverPlace(step, target, base) {
  try {
    if (!target) return;
    const raw = await getRedis().get(`rider:${base.riderId}:loc`);
    if (!raw) return;
    const { lat, lng } = JSON.parse(raw);
    const distanceM = Math.round(haversineKm([lng, lat], target) * 1000);
    if (distanceM <= GEOFENCE_M) return;
    await recordEvent(EVENT.HANDOVER_FAR, { ...base, severity: 'warn', meta: { step, distanceM } });
  } catch (err) {
    logger.warn({ err, step }, 'handover place check failed');
  }
}
