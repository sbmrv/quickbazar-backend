/**
 * Where a rider is paid. The UPI ID is encrypted at rest, shown to the rider only masked, and given
 * in full only to an admin who has an unpaid payout to send. Changes are audited and the rider is
 * told, because changing this redirects their money.
 */
import { decryptString, encryptString } from '../../utils/crypto.js';
import { AppError } from '../../utils/AppError.js';
import { writeAudit } from '../audit/service.js';
import { notifyUser } from '../notifications/service.js';
import { Rider } from './model.js';

/** @param {string} upiId */
export function maskUpi(upiId) {
  const [name, bank] = upiId.split('@');
  return `${name.slice(0, 2)}***@${bank}`;
}

const masked = (rider) => (rider?.payoutUpiEnc ? maskUpi(decryptString(rider.payoutUpiEnc)) : null);

/**
 * @param {string} userId
 * @param {string} upiId
 * @param {string} ip
 */
export async function setPayoutUpi(userId, upiId, ip) {
  const rider = await Rider.findOne({ userId, status: 'approved' }).select('+payoutUpiEnc');
  if (!rider) throw new AppError('RIDER_REQUIRED', 'Ask an admin to approve your rider profile.', 403);
  const before = masked(rider);
  const updatedAt = new Date();
  await Rider.updateOne({ _id: rider._id }, { payoutUpiEnc: encryptString(upiId), payoutUpiUpdatedAt: updatedAt });
  await writeAudit({
    actorId: userId,
    action: 'rider.payout_method',
    entityType: 'Rider',
    entityId: String(rider._id),
    before: { upiId: before },
    after: { upiId: maskUpi(upiId) },
    ip,
  });
  await notifyUser(userId, { title: 'Payout UPI ID changed', body: `You will now be paid to ${maskUpi(upiId)}.`, refType: 'rider', refId: String(rider._id) }).catch(() => {});
  return { upiId: maskUpi(upiId), updatedAt };
}

/** @param {unknown} riderId */
export async function maskedPayoutUpi(riderId) {
  return masked(await Rider.findById(riderId).select('+payoutUpiEnc').lean());
}

/**
 * Add the destination to each rider payout still to be sent.
 * @param {Array<Record<string, any>>} payouts
 */
export async function withPayTo(payouts) {
  const open = payouts.filter((row) => row.accountType === 'rider' && row.status !== 'paid');
  const riders = await Rider.find({ _id: { $in: open.map((row) => row.accountId) } })
    .select('+payoutUpiEnc payoutUpiUpdatedAt')
    .lean();
  const byId = new Map(riders.map((rider) => [String(rider._id), rider]));
  return payouts.map((row) => {
    if (!open.includes(row)) return row;
    const rider = byId.get(String(row.accountId));
    const payTo = rider?.payoutUpiEnc ? { upiId: decryptString(rider.payoutUpiEnc), updatedAt: rider.payoutUpiUpdatedAt } : null;
    return { ...row, payTo };
  });
}
