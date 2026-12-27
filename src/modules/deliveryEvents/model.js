import mongoose from 'mongoose';
import { INFO_RETENTION_SECONDS, SEVERITIES } from './types.js';

const id = { type: mongoose.Schema.Types.ObjectId };

/**
 * Append-only operational trace of a delivery: every offer, claim, release, job run, money step
 * and anomaly. `Shipment.timeline` stays the customer-facing history and `AuditLog` stays the
 * record of admin actions; this is what answers "what happened to this order?".
 */
const deliveryEventSchema = new mongoose.Schema(
  {
    type: { type: String, required: true },
    severity: { type: String, enum: SEVERITIES, default: 'info' },
    shipmentId: id,
    orderId: id,
    riderId: id,
    sellerId: id,
    actor: { kind: String, id: String },
    from: String,
    to: String,
    meta: { type: mongoose.Schema.Types.Mixed },
    requestId: String,
    jobId: String,
    /** Set on money events so they are never expired. */
    keep: { type: Boolean, default: false },
    at: { type: Date, default: Date.now },
  },
  { versionKey: false },
);

deliveryEventSchema.index({ shipmentId: 1, at: 1 });
deliveryEventSchema.index({ orderId: 1, at: 1 });
deliveryEventSchema.index({ type: 1, at: -1 });
deliveryEventSchema.index({ severity: 1, at: -1 });
// Routine events expire; warnings, errors and money events are kept.
deliveryEventSchema.index({ at: 1 }, { expireAfterSeconds: INFO_RETENTION_SECONDS, partialFilterExpression: { severity: 'info', keep: false } });

export const DeliveryEvent = mongoose.model('DeliveryEvent', deliveryEventSchema);
