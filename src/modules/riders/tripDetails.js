/**
 * Where a rider has to go and whom to call. The customer's details are personal data, so they are
 * only given to the assigned rider while the trip is live, and never cached or sent with an offer.
 */
import { Order } from '../orders/model.js';
import { Store } from '../stores/model.js';
import { ACTIVE_TRIP_STATUSES } from './claim.js';

const place = (source, address) => ({
  name: source.name ?? '',
  line1: address?.line1 ?? '',
  line2: address?.line2 ?? '',
  landmark: address?.landmark ?? '',
  city: source.city ?? '',
  pincode: address?.pincode ?? '',
  location: source.location ?? null,
});

const shopOf = (storeId) => Store.findById(storeId).select('name phone address city location').lean();

/**
 * Enough to decide on an offer: the shop, with no phone number and nothing about the customer.
 * @param {unknown} storeId
 */
export async function offerPickup(storeId) {
  const store = await shopOf(storeId);
  return store ? place(store, store.address) : null;
}

/**
 * @param {Record<string, any>} shipment
 * @param {unknown} riderId
 */
export async function tripContacts(shipment, riderId) {
  if (String(shipment.riderId) !== String(riderId) || !ACTIVE_TRIP_STATUSES.includes(shipment.status)) {
    return { pickup: null, dropoff: null };
  }
  const [store, order] = await Promise.all([shopOf(shipment.storeId), Order.findById(shipment.orderId).select('addressSnapshot').lean()]);
  const drop = order?.addressSnapshot;
  return {
    pickup: store ? { ...place(store, store.address), phone: store.phone } : null,
    dropoff: drop ? { ...place(drop, drop), phone: drop.phone ?? '' } : null,
  };
}
