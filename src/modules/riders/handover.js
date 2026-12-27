import { AppError } from '../../utils/AppError.js';
import { EVENT, recordEvent } from '../deliveryEvents/service.js';
import { Shipment } from '../orders/model.js';

export const MAX_CODE_ATTEMPTS = 5;

const KINDS = {
  pickup: { field: 'pickupCode', code: 'BAD_CODE', message: 'Pickup code did not match.', event: EVENT.CODE_FAILED },
  otp: { field: 'deliveryOtp', code: 'BAD_OTP', message: 'Delivery OTP did not match.', event: EVENT.OTP_FAILED },
};

/**
 * Check a handover code, allowing only a few wrong guesses. The attempt is counted *before* the
 * comparison, in one conditional write, so many parallel guesses cannot get past the limit. A right
 * code gives its attempt back.
 * @param {Record<string, any>} shipment
 * @param {'pickup' | 'otp'} kind
 * @param {unknown} given
 * @param {Record<string, unknown>} eventFields
 */
export async function verifyHandoverCode(shipment, kind, given, eventFields) {
  const { field, code, message, event } = KINDS[kind];
  const path = `codeAttempts.${kind}`;
  const reserved = await Shipment.updateOne(
    { _id: shipment._id, [path]: { $not: { $gte: MAX_CODE_ATTEMPTS } } },
    { $inc: { [path]: 1 } },
  );
  if (reserved.modifiedCount !== 1) {
    await recordEvent(event, { ...eventFields, severity: 'error', meta: { locked: true } });
    throw new AppError('CODE_LOCKED', 'Too many wrong attempts. Ask support to unlock this delivery.', 429);
  }
  if (shipment[field] !== String(given ?? '')) {
    await recordEvent(event, { ...eventFields, severity: 'warn' });
    throw new AppError(code, message, 400);
  }
  await Shipment.updateOne({ _id: shipment._id }, { $inc: { [path]: -1 } });
}
