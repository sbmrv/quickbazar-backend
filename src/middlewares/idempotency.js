import { createHmac } from 'node:crypto';
import { env } from '../config/env.js';
import { getRedis } from '../config/redis.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';

const KEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
/** How long a finished response can be replayed. */
const DONE_TTL_SEC = 24 * 60 * 60;
/** A claim left behind by a crashed process frees itself after this. */
const PENDING_TTL_SEC = 60;

// Keyed hash: request bodies can hold a short OTP, which a plain hash would not hide.
const fingerprint = (body) => createHmac('sha256', env.DATA_ENCRYPTION_KEY).update(JSON.stringify(body ?? {})).digest('hex');

/**
 * Successes and rejected input (a wrong code, a wrong cash amount) are final answers, so a retry
 * gets the same one. Anything else may succeed next time and is not remembered.
 * @param {number} status
 */
const isFinal = (status) => status < 300 || status === 400;

/**
 * Honour an optional `Idempotency-Key` header: a repeat of the same request returns the first
 * response without running the action again. Requires `req.user`.
 * If Redis is unavailable the request runs unprotected; the writes underneath are conditional.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
export async function idempotent(req, res, next) {
  const header = req.get('idempotency-key');
  if (header === undefined) return next();
  if (!KEY_PATTERN.test(header)) {
    throw new AppError('IDEMPOTENCY_KEY_INVALID', 'Idempotency-Key must be 8 to 128 letters, digits, hyphens or underscores.', 400);
  }

  const key = `idem:${req.user.id}:${req.method}:${req.baseUrl}${req.path}:${header}`;
  const print = fingerprint(req.body);
  let redis;
  let existing = null;
  try {
    redis = getRedis();
    const claimed = await redis.set(key, JSON.stringify({ print }), 'EX', PENDING_TTL_SEC, 'NX');
    if (!claimed) existing = JSON.parse((await redis.get(key)) ?? 'null');
  } catch (err) {
    logger.warn({ err }, 'idempotency store unavailable');
    return next();
  }

  if (existing) {
    if (existing.print !== print) {
      throw new AppError('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for a different request.', 422);
    }
    if (existing.status === undefined) {
      throw new AppError('REQUEST_IN_PROGRESS', 'The first attempt is still running. Try again shortly.', 409);
    }
    res.set('Idempotency-Replayed', 'true');
    return res.status(existing.status).json(existing.body);
  }

  const send = res.json.bind(res);
  res.json = (body) => {
    res.json = send;
    const status = res.statusCode;
    const save = isFinal(status)
      ? redis.set(key, JSON.stringify({ print, status, body }), 'EX', DONE_TTL_SEC)
      : redis.del(key);
    // Stored before replying, so an immediate retry cannot arrive ahead of the record.
    save.catch((err) => logger.warn({ err }, 'idempotency store unavailable')).finally(() => send(body));
    return res;
  };
  return next();
}
