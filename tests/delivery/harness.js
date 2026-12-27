import mongoose from 'mongoose';
import request from 'supertest';
import { expect } from 'vitest';
import { createApp } from '../../src/app.js';
import { connectDb, disconnectDb } from '../../src/config/db.js';
import { closeRedis, connectRedis, getRedis } from '../../src/config/redis.js';
import { startAssignmentWorker } from '../../src/jobs/assignment.js';
import { startPaymentHoldWorker } from '../../src/jobs/paymentHold.js';
import { startSellerAcceptWorker } from '../../src/jobs/sellerAccept.js';
import { ACCESS_COOKIE } from '../../src/modules/auth/cookies.js';
import { User } from '../../src/modules/auth/model.js';
import { signAccessToken } from '../../src/modules/auth/tokens.js';
import { Order, Payment, Shipment } from '../../src/modules/orders/model.js';
import { Product } from '../../src/modules/products/model.js';
import { ingestLocation } from '../../src/modules/riders/location.js';
import { Rider } from '../../src/modules/riders/model.js';
import { Seller } from '../../src/modules/sellers/model.js';
import { Store } from '../../src/modules/stores/model.js';

export const STORE_POINT = { lat: 19.076, lng: 72.8777 };
export const ITEM_PRICE = 10_000;
export const QTY = 2;
export const DELIVERY_FEE = 3_000;
/** What one shipment costs the buyer. */
export const SHIPMENT_TOTAL = ITEM_PRICE * QTY + DELIVERY_FEE;
export const PICKUP_CODE = '1111';
export const OTP = '2222';

export let app;
const workers = [];
let serial = 0;
const next = () => (serial += 1);
const newId = () => new mongoose.Types.ObjectId();

export async function startStack() {
  app = createApp();
  await connectDb();
  await connectRedis();
  await getRedis().flushdb();
  await mongoose.connection.dropDatabase();
  // Unique indexes and collections must exist before any scenario: idempotency depends on them.
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
  workers.push(startAssignmentWorker(), startSellerAcceptWorker(), startPaymentHoldWorker());
  await Promise.all(workers.map((worker) => worker.waitUntilReady()));
}

export async function stopStack() {
  await Promise.all(workers.map((worker) => worker.close()));
  await closeRedis();
  await disconnectDb();
}

/** Empty the data between scenarios. Old queue jobs point at ids that no longer exist, so they do nothing. */
export async function resetData() {
  await Promise.all(Object.values(mongoose.models).map((model) => model.deleteMany({})));
  const redis = getRedis();
  for (const pattern of ['riders:geo:*', 'rider:*', 'settings:*']) {
    const keys = await redis.keys(pattern);
    if (keys.length) await redis.del(...keys);
  }
}

export async function waitFor(check, { timeoutMs = 20_000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

// --- people and things -------------------------------------------------------------------------

export async function makeUser(roles) {
  const n = next();
  return User.create({ name: `user${n}`, email: `user${n}@scenario.test`, roles });
}

export async function makeSeller() {
  const user = await makeUser(['seller']);
  const seller = await Seller.create({
    userId: user._id,
    businessName: `Shop ${next()}`,
    type: 'retail_store',
    status: 'approved',
    kyc: { pan: 'ABCDE1234F' },
    bank: { holderName: 'Shop', accountNoEnc: 'x', accountLast4: '0000', ifsc: 'TEST0000001' },
  });
  const store = await Store.create({
    sellerId: seller._id,
    name: 'Store',
    phone: '9000000000',
    address: { line1: '1 Road', pincode: '400001' },
    city: 'Mumbai',
    location: { type: 'Point', coordinates: [STORE_POINT.lng, STORE_POINT.lat] },
    serviceAreaId: newId(),
    radiusKm: { express: 5, sameDay: 15, standard: 30 },
    prepTimeMin: 10,
    hours: [{ day: 1, open: '00:00', close: '23:59' }],
  });
  return { user, seller, store };
}

export async function makeRider({ offsetLat = 0, online = true } = {}) {
  const user = await makeUser(['rider']);
  const rider = await Rider.create({ userId: user._id, city: 'Mumbai', status: 'approved', availability: online ? 'online' : 'offline' });
  if (online) await ping(user, offsetLat);
  return { user, rider };
}

export function ping(user, offsetLat = 0) {
  return ingestLocation(String(user._id), { lat: STORE_POINT.lat + offsetLat, lng: STORE_POINT.lng });
}

/**
 * An order as checkout leaves it: stock reserved, one shipment per shop, payment row written.
 * Checkout itself (cart, quote, coupons) is not exercised here.
 */
export async function placeOrder({ method = 'COD', shops = 1, paid = method === 'ONLINE', status } = {}) {
  const buyer = await makeUser(['buyer']);
  const admin = await makeUser(['admin']);
  const total = SHIPMENT_TOTAL * shops;
  const shipmentStatus = status ?? (method === 'ONLINE' && !paid ? 'PAYMENT_PENDING' : 'PLACED');
  const n = next();
  const order = await Order.create({
    orderNumber: `QB${n}`,
    buyerId: buyer._id,
    addressSnapshot: { name: 'Asha', phone: '9111111111', line1: 'Buyer street', city: 'Mumbai', pincode: '400002', location: { type: 'Point', coordinates: [STORE_POINT.lng, STORE_POINT.lat] } },
    pricing: { itemTotal: ITEM_PRICE * QTY * shops, deliveryFee: DELIVERY_FEE * shops, handlingFee: 0, smallCartFee: 0, codFee: 0, grandTotal: total },
    paymentMethod: method,
    paymentStatus: paid ? 'paid' : 'pending',
    status: shipmentStatus === 'PAYMENT_PENDING' ? 'PENDING_PAYMENT' : 'PLACED',
    idempotencyKey: `key-${n}`,
  });

  const parts = [];
  for (let i = 0; i < shops; i += 1) {
    const shop = await makeSeller();
    const product = await Product.create({
      sellerId: shop.seller._id,
      storeId: shop.store._id,
      categoryId: newId(),
      name: 'Milk',
      slug: `milk-${next()}`,
      gstPct: 5,
      handlingTimeMin: 5,
      returnWindowDays: 7,
      approvalStatus: 'approved',
      variants: [{ sku: 'MILK-1', mrpPaise: ITEM_PRICE, pricePaise: ITEM_PRICE, stock: 10 - QTY, reservedStock: QTY, weightGrams: 500 }],
    });
    const shipment = await Shipment.create({
      orderId: order._id,
      shipmentNumber: `${order.orderNumber}-${i + 1}`,
      storeId: shop.store._id,
      sellerId: shop.seller._id,
      buyerId: buyer._id,
      items: [{ productId: String(product._id), sku: 'MILK-1', qty: QTY, pricePaise: ITEM_PRICE }],
      deliveryMode: 'EXPRESS',
      distanceKm: 1,
      etaMinutesPromised: 30,
      fees: { itemsPaise: ITEM_PRICE * QTY, deliveryPaise: DELIVERY_FEE },
      status: shipmentStatus,
      timeline: [{ status: shipmentStatus, at: new Date(), by: String(buyer._id), note: '' }],
      pickupCode: PICKUP_CODE,
      deliveryOtp: OTP,
      cod: { amountPaise: SHIPMENT_TOTAL },
    });
    parts.push({ ...shop, product, shipment });
  }
  await Order.updateOne({ _id: order._id }, { shipmentIds: parts.map((part) => part.shipment._id) });
  const payment = await Payment.create({
    orderId: order._id,
    method,
    provider: method === 'ONLINE' ? 'razorpay' : 'cod',
    providerOrderId: method === 'ONLINE' ? `order_${n}` : '',
    providerPaymentId: paid && method === 'ONLINE' ? `pay_${n}` : '',
    status: paid ? 'captured' : 'pending',
    amountPaise: total,
  });
  return { buyer, admin, order, payment, parts, ...parts[0] };
}

// --- acting through the real API ---------------------------------------------------------------

export const cookie = (user) => `${ACCESS_COOKIE}=${signAccessToken(String(user._id))}`;

export function post(user, url, body = {}, headers = {}) {
  return request(app).post(`/api/v1${url}`).set('Cookie', cookie(user)).set(headers).send(body);
}
export function get(user, url) {
  return request(app).get(`/api/v1${url}`).set('Cookie', cookie(user));
}
/** POST and require success, showing the error body when it is not. */
export async function ok(user, url, body) {
  const res = await post(user, url, body);
  expect(res.status, `${url} -> ${JSON.stringify(res.body)}`).toBeLessThan(300);
  return res.body.data;
}

export const sellerDoes = (world, action, body) => ok(world.user, `/seller/shipments/${world.shipment._id}/${action}`, body);
export const riderDoes = (who, world, action, body, headers) => post(who.user, `/rider/shipments/${world.shipment._id}/${action}`, body, headers);

export const reload = (shipment) => Shipment.findById(shipment._id).lean();

export async function offerFor(shipment, who) {
  return waitFor(
    async () => (await reload(shipment)).assignment?.offers?.find((o) => String(o.riderId) === String(who.rider._id) && o.response === 'pending'),
    { label: 'an offer to the rider' },
  );
}

/** Seller accepts, the rider takes the offer, and the order is packed. */
export async function toReady(world, who) {
  await sellerDoes(world, 'accept');
  await offerFor(world.shipment, who);
  expect((await riderDoes(who, world, 'accept')).status).toBe(200);
  await sellerDoes(world, 'packing');
  await sellerDoes(world, 'ready');
}

export async function toPickedUp(world, who) {
  await toReady(world, who);
  expect((await riderDoes(who, world, 'pickup', { code: PICKUP_CODE })).status).toBe(200);
}

export async function stock(product) {
  const row = (await Product.findById(product._id).lean()).variants[0];
  return { stock: row.stock, reserved: row.reservedStock };
}
export const RESERVED = { stock: 10 - QTY, reserved: QTY };
export const RESTOCKED = { stock: 10, reserved: 0 };
export const SOLD = { stock: 10 - QTY, reserved: 0 };

/** Make a shipment look like it has sat in its status for `minutes`. */
export async function age(shipment, minutes) {
  const at = new Date(Date.now() - minutes * 60_000);
  const doc = await reload(shipment);
  await Shipment.collection.updateOne({ _id: doc._id }, { $set: { updatedAt: at, createdAt: at, timeline: doc.timeline.map((row) => ({ ...row, at })) } });
}
