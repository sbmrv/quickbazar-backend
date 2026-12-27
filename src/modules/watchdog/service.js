import { env } from '../../config/env.js';
import { emitRoom } from '../../sockets/hub.js';
import { logger } from '../../utils/logger.js';
import { reportError } from '../../utils/reportError.js';
import { EVENT, recordEvent } from '../deliveryEvents/service.js';
import { notifyUser } from '../notifications/service.js';
import { Order, Shipment } from '../orders/model.js';
import { expireUnpaidOrder } from '../payments/service.js';
import { ASSIGNABLE_STATUSES } from '../riders/claim.js';
import { Rider } from '../riders/model.js';
import { getSetting } from '../settings/service.js';
import { timeoutReject, transitionShipment } from '../shipments/service.js';

const BATCH = 100;
const ago = (ms) => new Date(Date.now() - ms);
const seconds = (n) => n * 1000;
const minutes = (n) => n * 60_000;

/** When the shipment last entered its current status. */
export function enteredStatusAt(shipment) {
  const row = [...(shipment.timeline ?? [])].reverse().find((entry) => entry.status === shipment.status);
  return new Date(row?.at ?? shipment.createdAt ?? shipment.updatedAt);
}

const hasLiveOffer = (shipment) =>
  (shipment.assignment?.offers ?? []).some((offer) => offer.response === 'pending' && new Date(offer.expiresAt) > new Date());

/**
 * Every shipment that has stayed somewhere too long, with the rule it broke. Read-only, so the ops
 * endpoint can show the same list the watchdog acts on.
 * @returns {Promise<Array<{ rule: string, since: Date, shipment: Record<string, any> }>>}
 */
export async function findStuck() {
  const t = await getSetting('watchdog');
  const seller = await getSetting('seller');
  const found = [];
  const collect = async (rule, filter, limitMs) => {
    const rows = await Shipment.find({ ...filter, updatedAt: { $lt: ago(limitMs) } })
      .sort({ updatedAt: -1 })
      .limit(BATCH)
      .lean();
    for (const shipment of rows) {
      const since = enteredStatusAt(shipment);
      if (Date.now() - since.getTime() >= limitMs) found.push({ rule, since, shipment });
    }
  };

  await collect('payment_hold_expired', { status: 'PAYMENT_PENDING' }, minutes(env.PAYMENT_HOLD_MINUTES + t.graceMin));
  await collect('seller_silent', { status: 'PLACED' }, seconds(seller.acceptTimeoutSec) + minutes(t.graceMin));

  const waiting = await Shipment.find({ status: { $in: ASSIGNABLE_STATUSES }, riderId: null, updatedAt: { $lt: ago(seconds(t.noOfferSec)) } })
    .sort({ updatedAt: -1 })
    .limit(BATCH)
    .lean();
  for (const shipment of waiting) {
    if (shipment.assignment?.state === 'UNASSIGNED') {
      if (Date.now() - new Date(shipment.updatedAt).getTime() >= minutes(t.unassignedMin)) {
        found.push({ rule: 'unassigned', since: new Date(shipment.updatedAt), shipment });
      }
    } else if (!hasLiveOffer(shipment)) {
      found.push({ rule: 'no_rider_offer', since: new Date(shipment.updatedAt), shipment });
    }
  }

  await collect('pickup_late', { status: 'READY_FOR_PICKUP', riderId: { $ne: null } }, minutes(t.pickupMin));
  await collect('delivery_late', { status: 'PICKED_UP' }, minutes(t.deliveryMin));
  await collect('buyer_not_answering', { status: 'ARRIVED' }, minutes(t.arrivedMin));
  return found;
}

/** Record what the watchdog did. `alert` means a person has to look. */
async function note(shipment, rule, action, { alert = false } = {}) {
  await recordEvent(EVENT.WATCHDOG_ACTION, {
    severity: alert ? 'error' : 'warn',
    shipmentId: shipment._id,
    orderId: shipment.orderId,
    riderId: shipment.riderId,
    from: shipment.status,
    meta: { rule, action },
  });
  if (alert) {
    reportError(new Error(`Shipment needs attention: ${rule}`), { shipmentId: String(shipment._id), rule, action });
    emitRoom('admin:ops', 'shipment:alert', { shipmentId: String(shipment._id), rule, status: shipment.status });
  }
}

/**
 * Raise each alert once per rule and status, however many sweeps see it. The conditional write also
 * stops two nodes from both raising it.
 * @returns {Promise<boolean>} true for the caller that should act
 */
async function claimAlert(shipment, rule) {
  const mark = `${rule}:${shipment.status}`;
  const claimed = await Shipment.updateOne(
    { _id: shipment._id, status: shipment.status, 'watchdog.alerted': { $ne: mark } },
    { $addToSet: { 'watchdog.alerted': mark } },
    { timestamps: false },
  );
  return claimed.modifiedCount === 1;
}

/** Restart the rider search for a shipment that lost it, giving up after a few tries. */
async function restartSearch(shipment, maxRetries) {
  const retries = shipment.watchdog?.retries ?? 0;
  const giveUp = retries >= maxRetries;
  const offers = (shipment.assignment?.offers ?? []).map((offer) =>
    offer.response === 'pending' ? { ...offer, response: 'timeout' } : offer,
  );
  // Compare-and-set on updatedAt: if anything touched the shipment since we read it, leave it.
  const claimed = await Shipment.updateOne(
    { _id: shipment._id, riderId: null, updatedAt: shipment.updatedAt },
    { $set: { assignment: { state: giveUp ? 'UNASSIGNED' : 'OFFERED', offers }, 'watchdog.retries': retries + 1 } },
  );
  if (claimed.modifiedCount !== 1) return false;
  if (giveUp) {
    await note(shipment, 'no_rider_offer', 'marked unassigned', { alert: true });
  } else {
    const { enqueueAssignment } = await import('../../jobs/assignment.js');
    await enqueueAssignment(String(shipment._id), `watchdog:${retries + 1}`);
    await note(shipment, 'no_rider_offer', 'restarted the rider search');
  }
  return true;
}

/** @returns {Promise<boolean>} true if something was done */
async function closeUnpaid(shipment, rule) {
  const order = await Order.findById(shipment.orderId).select('paymentStatus').lean();
  if (order?.paymentStatus === 'failed' || order?.paymentStatus === 'expired') {
    // The order was closed but this shipment was left behind, so expiring the order would do nothing.
    const doc = await Shipment.findById(shipment._id);
    if (doc?.status !== 'PAYMENT_PENDING') return false;
    await transitionShipment(doc, 'CANCELLED', 'system', 'system', 'Payment not received');
  } else if (order?.paymentStatus === 'paid') {
    // Money arrived but the shipment never moved on: a person has to sort this out.
    if (!(await claimAlert(shipment, rule))) return false;
    await note(shipment, rule, 'paid order still waiting for payment', { alert: true });
    return true;
  } else {
    await expireUnpaidOrder(String(shipment.orderId));
  }
  await note(shipment, rule, 'cancelled the unpaid shipment');
  return true;
}

/** @returns {Promise<boolean>} true if something was done */
async function handle({ rule, since, shipment }, t) {
  // Money moves and cancellations are only automatic for recent shipments. Anything older is left
  // over from before the watchdog existed, so a person decides what happens to it.
  const tooOld = Date.now() - since.getTime() > t.maxAutoActionAgeHours * 3_600_000;

  if (rule === 'payment_hold_expired' || rule === 'seller_silent') {
    if (tooOld) {
      if (!(await claimAlert(shipment, rule))) return false;
      await note(shipment, rule, 'too old to change automatically', { alert: true });
      return true;
    }
    if (rule === 'seller_silent') {
      await timeoutReject(String(shipment._id));
      await note(shipment, rule, 'rejected');
      return true;
    }
    return closeUnpaid(shipment, rule);
  }

  if (rule === 'no_rider_offer' && !tooOld) return restartSearch(shipment, t.maxSearchRetries);

  if (!(await claimAlert(shipment, rule))) return false;
  if (rule === 'pickup_late') {
    const rider = await Rider.findById(shipment.riderId).select('userId').lean();
    if (rider) await notifyUser(rider.userId, { title: 'Pickup waiting', body: shipment.shipmentNumber, refType: 'shipment', refId: String(shipment._id) });
  }
  if (rule === 'delivery_late') {
    const order = await Order.findById(shipment.orderId).select('buyerId').lean();
    if (order) await notifyUser(order.buyerId, { title: 'Delivery delayed', body: 'Your order is taking longer than expected.', refType: 'shipment', refId: String(shipment._id) });
  }
  await note(shipment, rule, 'alerted ops', { alert: true });
  return true;
}

/** One sweep. A failure on one shipment never stops the others. */
export async function runWatchdog() {
  const t = await getSetting('watchdog');
  const stuck = await findStuck();
  let acted = 0;
  for (const item of stuck) {
    try {
      if (await handle(item, t)) acted += 1;
    } catch (err) {
      logger.error({ err, shipmentId: String(item.shipment._id), rule: item.rule }, 'watchdog could not handle a shipment');
    }
  }
  return { stuck: stuck.length, acted };
}
