import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError.js';
import { logger } from '../../utils/logger.js';
import { getContext } from '../../utils/requestContext.js';
import { Shipment } from '../orders/model.js';
import { DeliveryEvent } from './model.js';
import { FORBIDDEN_META_KEYS, KEPT_EVENTS } from './types.js';

export { EVENT } from './types.js';

const MAX_DEPTH = 3;
const MAX_STRING = 500;

/**
 * Copy `meta` without any secret-looking key (OTPs, codes, tokens, phone numbers) at any depth, and
 * with long strings cut short, so an event can never leak a handover code.
 * @param {unknown} value
 * @param {number} [depth]
 * @returns {unknown}
 */
export function scrubMeta(value, depth = 0) {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  if (typeof value !== 'object') return value;
  if (value instanceof Date) return value;
  if (depth >= MAX_DEPTH) return undefined;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => scrubMeta(item, depth + 1));
  const out = {};
  for (const [key, inner] of Object.entries(value)) {
    if (FORBIDDEN_META_KEYS.has(key.toLowerCase())) continue;
    out[key] = scrubMeta(inner, depth + 1);
  }
  return out;
}

/**
 * Record a delivery event. Never throws: a failure to write the trace must not break a delivery,
 * so errors are logged instead. The event is also written to the application log, so it reaches
 * wherever logs are shipped even if the database write fails.
 *
 * @param {string} type one of `EVENT`
 * @param {{
 *   severity?: 'info' | 'warn' | 'error',
 *   shipmentId?: unknown, orderId?: unknown, riderId?: unknown, sellerId?: unknown,
 *   actor?: { kind: string, id?: string },
 *   from?: string, to?: string, meta?: unknown, jobId?: string, requestId?: string,
 * }} [fields]
 */
export async function recordEvent(type, fields = {}) {
  const { severity = 'info', meta, ...rest } = fields;
  const context = getContext() ?? {};
  const doc = {
    type,
    severity,
    keep: KEPT_EVENTS.has(type),
    ...rest,
    meta: scrubMeta(meta),
    requestId: rest.requestId ?? context.requestId,
    at: new Date(),
  };
  try {
    logger[severity]({ event: type, shipmentId: rest.shipmentId && String(rest.shipmentId), orderId: rest.orderId && String(rest.orderId), riderId: rest.riderId && String(rest.riderId), from: rest.from, to: rest.to, meta: doc.meta }, 'delivery event');
    await DeliveryEvent.create(doc);
  } catch (err) {
    logger.error({ err, event: type }, 'could not record delivery event');
  }
}

/**
 * Everything that happened to one shipment, oldest first, including events recorded against its
 * order alone (for example a refund).
 * @param {string} shipmentId
 */
export async function listShipmentEvents(shipmentId) {
  if (!mongoose.isValidObjectId(shipmentId)) throw new AppError('NOT_FOUND', 'Shipment not found.', 404);
  const shipment = await Shipment.findById(shipmentId).select('orderId').lean();
  if (!shipment) throw new AppError('NOT_FOUND', 'Shipment not found.', 404);
  const rows = await DeliveryEvent.find({
    $or: [{ shipmentId }, { orderId: shipment.orderId, shipmentId: null }],
  })
    .sort({ at: 1 })
    .limit(500)
    .lean();
  return rows.map(toView);
}

/**
 * Recent events across all shipments, newest first, for the ops view.
 * @param {{ severity?: string, type?: string, limit: number }} query
 */
export async function listRecentEvents(query) {
  const filter = {};
  if (query.severity) filter.severity = query.severity;
  if (query.type) filter.type = query.type;
  const rows = await DeliveryEvent.find(filter).sort({ at: -1 }).limit(query.limit).lean();
  return rows.map(toView);
}

/** @param {Record<string, any>} row */
function toView(row) {
  return {
    id: String(row._id),
    type: row.type,
    severity: row.severity,
    shipmentId: row.shipmentId ? String(row.shipmentId) : null,
    orderId: row.orderId ? String(row.orderId) : null,
    riderId: row.riderId ? String(row.riderId) : null,
    sellerId: row.sellerId ? String(row.sellerId) : null,
    actor: row.actor ?? null,
    from: row.from ?? null,
    to: row.to ?? null,
    meta: row.meta ?? null,
    requestId: row.requestId ?? null,
    jobId: row.jobId ?? null,
    at: row.at,
  };
}
