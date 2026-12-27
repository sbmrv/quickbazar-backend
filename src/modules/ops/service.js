import { AppError } from '../../utils/AppError.js';
import { writeAudit } from '../audit/service.js';
import { EVENT, recordEvent } from '../deliveryEvents/service.js';
import { Shipment } from '../orders/model.js';
import { unassignRider } from '../riders/unassign.js';
import { findStuck } from '../watchdog/service.js';

async function load(shipmentId) {
  const shipment = await Shipment.findById(shipmentId);
  if (!shipment) throw new AppError('NOT_FOUND', 'Shipment not found.', 404);
  return shipment;
}

async function log(shipment, actor, action, reason) {
  await writeAudit({ actorId: actor.actorId, action: `shipment.${action}`, entityType: 'Shipment', entityId: String(shipment._id), after: { reason }, ip: actor.ip });
  await recordEvent(EVENT.OPS_ACTION, {
    severity: 'warn',
    shipmentId: shipment._id,
    orderId: shipment.orderId,
    actor: { kind: 'admin', id: String(actor.actorId) },
    meta: { action, reason },
  });
}

export async function listStuckShipments() {
  const rows = await findStuck();
  return rows.map(({ rule, since, shipment }) => ({
    rule,
    since,
    shipmentId: String(shipment._id),
    shipmentNumber: shipment.shipmentNumber,
    status: shipment.status,
    riderId: shipment.riderId ? String(shipment.riderId) : null,
  }));
}

export async function forceUnassign(shipmentId, reason, actor) {
  const shipment = await load(shipmentId);
  await unassignRider(shipment, { actor: { kind: 'admin', id: String(actor.actorId) }, reason });
  await log(shipment, actor, 'unassign_rider', reason);
  return { shipmentId: String(shipment._id), riderId: null };
}

/** Give a locked handover fresh attempts, after support has checked who they are talking to. */
export async function resetCodeAttempts(shipmentId, reason, actor) {
  const shipment = await load(shipmentId);
  await Shipment.updateOne({ _id: shipment._id }, { $set: { codeAttempts: { pickup: 0, otp: 0 } } });
  await log(shipment, actor, 'reset_codes', reason);
  return { shipmentId: String(shipment._id) };
}
