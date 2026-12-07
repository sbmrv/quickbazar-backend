/**
 * Keys whose values must never reach a log line: the handover codes, credentials and phone numbers.
 * Note there is deliberately no bare `code`: error objects carry a `code` (ECONNREFUSED, 11000)
 * that is useful in logs. The pickup code travels as `body.code` and is listed below.
 */
const SECRET_KEYS = [
  'otp',
  'pickupCode',
  'deliveryOtp',
  'password',
  'token',
  'accessToken',
  'refreshToken',
  'razorpaySignature',
  'phone',
  'authorization',
  'cookie',
];

/** Each key is censored at the top level and up to two levels down (`a.key`, `a.b.key`). */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  'body.code',
  'req.body.code',
  ...SECRET_KEYS.flatMap((key) => [key, `*.${key}`, `*.*.${key}`]),
];

export const REDACT_CENSOR = '[redacted]';
