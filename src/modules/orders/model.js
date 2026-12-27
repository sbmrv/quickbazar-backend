import mongoose from 'mongoose';

const orderSchema = new mongoose.Schema(
  {
    orderNumber: { type: String, required: true, unique: true },
    buyerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    addressSnapshot: { type: mongoose.Schema.Types.Mixed, required: true },
    shipmentIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Shipment' }],
    pricing: {
      itemTotal: { type: Number, required: true },
      discount: { type: Number, default: 0 },
      deliveryFee: { type: Number, required: true },
      handlingFee: { type: Number, required: true },
      smallCartFee: { type: Number, required: true },
      codFee: { type: Number, required: true },
      grandTotal: { type: Number, required: true },
    },
    paymentMethod: { type: String, enum: ['COD', 'ONLINE'], required: true },
    paymentStatus: { type: String, default: 'pending' },
    status: {
      type: String,
      enum: ['PENDING_PAYMENT', 'PLACED', 'IN_PROGRESS', 'COMPLETED', 'PARTIALLY_DELIVERED', 'RETURNED', 'FAILED', 'CANCELLED'],
      default: 'PLACED',
    },
    couponCode: { type: String, default: '' },
    idempotencyKey: { type: String, required: true },
  },
  { timestamps: true },
);

orderSchema.index({ buyerId: 1, idempotencyKey: 1 }, { unique: true });

export const Order = mongoose.model('Order', orderSchema);

const shipmentSchema = new mongoose.Schema(
  {
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true, index: true },
    shipmentNumber: { type: String, required: true },
    storeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Store', required: true, index: true },
    sellerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Seller', required: true, index: true },
    buyerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    items: { type: [mongoose.Schema.Types.Mixed], required: true },
    deliveryMode: { type: String, enum: ['EXPRESS', 'SAME_DAY', 'STANDARD'], required: true },
    slot: { start: String, end: String },
    distanceKm: { type: Number, required: true },
    etaMinutesPromised: { type: Number, required: true },
    promisedBy: { type: Date },
    fees: {
      itemsPaise: Number,
      deliveryPaise: Number,
    },
    status: { type: String, required: true, index: true },
    timeline: {
      type: [{ status: String, at: Date, by: String, note: String }],
      default: [],
    },
    riderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Rider' },
    assignment: { type: mongoose.Schema.Types.Mixed, default: {} },
    pickupCode: { type: String, required: true },
    deliveryOtp: { type: String, required: true },
    cod: { type: mongoose.Schema.Types.Mixed, default: {} },
    cancelReason: { type: String, default: '' },
    deliveredAt: { type: Date },
    /** When the seller confirmed that goods from a failed delivery were back; they are restocked then. */
    goodsReturnedAt: { type: Date },
    /** Wrong-code protection for the pickup and delivery handovers. */
    codeAttempts: { pickup: { type: Number, default: 0 }, otp: { type: Number, default: 0 } },
    /** Alerts already raised and searches restarted by the watchdog. */
    watchdog: { retries: { type: Number, default: 0 }, alerted: { type: [String], default: [] } },
  },
  { timestamps: true },
);

shipmentSchema.index({ status: 1, updatedAt: 1 });
shipmentSchema.index({ riderId: 1, status: 1 });
// One rider can never hold two active shipments, even if application code has a bug.
shipmentSchema.index(
  { riderId: 1 },
  {
    name: 'one_active_shipment_per_rider',
    unique: true,
    partialFilterExpression: {
      riderId: { $type: 'objectId' },
      status: { $in: ['ACCEPTED', 'PACKING', 'READY_FOR_PICKUP', 'PICKED_UP', 'ARRIVED'] },
    },
  },
);

export const Shipment = mongoose.model('Shipment', shipmentSchema);

const paymentSchema = new mongoose.Schema(
  {
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true, unique: true },
    method: { type: String, enum: ['COD', 'ONLINE'], required: true },
    provider: { type: String, enum: ['cod', 'razorpay'], required: true },
    providerOrderId: { type: String, default: '' },
    providerPaymentId: { type: String, default: '' },
    status: { type: String, default: 'pending' },
    amountPaise: { type: Number, required: true },
    /** Running total of refunds that are pending or done. Kept in step with `refunds` by one atomic write. */
    refundedPaise: { type: Number, default: 0 },
    refunds: { type: [mongoose.Schema.Types.Mixed], default: [] },
    events: { type: [mongoose.Schema.Types.Mixed], default: [] },
  },
  { timestamps: true },
);

export const Payment = mongoose.model('Payment', paymentSchema);
