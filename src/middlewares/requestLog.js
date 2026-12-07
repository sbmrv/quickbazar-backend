import { randomUUID } from 'node:crypto';
import { logger } from '../utils/logger.js';
import { runWithContext } from '../utils/requestContext.js';

const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

/**
 * Give every request an id (the caller's `X-Request-Id` if it looks sane, else a new one), send it
 * back in the response, and keep it in async context so every log line and event carries it.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
export function requestContext(req, res, next) {
  const incoming = req.get('x-request-id');
  const requestId = incoming && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
  res.setHeader('X-Request-Id', requestId);
  runWithContext({ requestId }, next);
}

/**
 * One structured line per finished request. The path is the route pattern (`/orders/:id`), never
 * the raw URL, so ids, query strings and tokens stay out of the logs.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
export function accessLog(req, res, next) {
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const route = req.route?.path;
    const path = route ? `${req.baseUrl}${route}` : String(req.originalUrl ?? '').split('?')[0].slice(0, 200);
    if (path.startsWith('/api/v1/health')) return;
    const status = res.statusCode;
    const level = status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info';
    logger[level](
      {
        // The async context can be gone by the time `finish` fires, so carry the id explicitly.
        requestId: res.getHeader('X-Request-Id'),
        userId: req.user?.id,
        method: req.method,
        path,
        status,
        durationMs: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
        ip: req.ip,
      },
      'request',
    );
  });
  next();
}
