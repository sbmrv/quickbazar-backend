/** Names of delivery events. Use these constants at call sites so a typo cannot create a new type. */
export const EVENT = Object.freeze({
  // Lifecycle
  TRANSITION: 'TRANSITION',
  TRANSITION_REJECTED: 'TRANSITION_REJECTED',
  // Assignment
  OFFER_SENT: 'OFFER_SENT',
  OFFER_ACCEPTED: 'OFFER_ACCEPTED',
  OFFER_REJECTED: 'OFFER_REJECTED',
  OFFER_TIMEOUT: 'OFFER_TIMEOUT',
  OFFER_GONE: 'OFFER_GONE',
  RIDER_CLAIMED: 'RIDER_CLAIMED',
  RIDER_RELEASED: 'RIDER_RELEASED',
  ASSIGNMENT_EXHAUSTED: 'ASSIGNMENT_EXHAUSTED',
  MANUAL_ASSIGN: 'MANUAL_ASSIGN',
  // Rider
  OTP_FAILED: 'OTP_FAILED',
  CODE_FAILED: 'CODE_FAILED',
  COD_COLLECTED: 'COD_COLLECTED',
  COD_AMOUNT_MISMATCH: 'COD_AMOUNT_MISMATCH',
  GOODS_RETURNED: 'GOODS_RETURNED',
  HANDOVER_FAR: 'HANDOVER_FAR',
  // Money
  LEDGER_POSTED: 'LEDGER_POSTED',
  LEDGER_FAILED: 'LEDGER_FAILED',
  REFUND_REQUESTED: 'REFUND_REQUESTED',
  REFUND_DONE: 'REFUND_DONE',
  REFUND_FAILED: 'REFUND_FAILED',
  PAYMENT_CAPTURED_LATE: 'PAYMENT_CAPTURED_LATE',
  // Operations
  FOLLOW_UP_FAILED: 'FOLLOW_UP_FAILED',
  RECONCILE_ACTION: 'RECONCILE_ACTION',
  WATCHDOG_ACTION: 'WATCHDOG_ACTION',
  OPS_ACTION: 'OPS_ACTION',
  JOB_FAILED: 'JOB_FAILED',
  JOB_STALLED: 'JOB_STALLED',
});

/** Events about money are an audit trail, so they never expire. */
export const KEPT_EVENTS = new Set([
  EVENT.COD_COLLECTED,
  EVENT.LEDGER_POSTED,
  EVENT.REFUND_REQUESTED,
  EVENT.REFUND_DONE,
]);

export const SEVERITIES = ['info', 'warn', 'error'];

/** Info events expire after this long. Warnings, errors and money events are kept. */
export const INFO_RETENTION_SECONDS = 90 * 24 * 60 * 60;

/** Keys that must never be stored in an event's `meta`, however deep. */
export const FORBIDDEN_META_KEYS = new Set(
  ['otp', 'code', 'pickupcode', 'deliveryotp', 'password', 'token', 'accesstoken', 'refreshtoken', 'razorpaysignature', 'phone', 'authorization', 'cookie'],
);
