import { timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { env } from '../../config/env.js';
import { renderMetrics } from './service.js';

const router = Router();

/** For the metrics scraper only. Without `METRICS_TOKEN` the endpoint does not exist. */
router.get('/', async (req, res, next) => {
  const expected = env.METRICS_TOKEN ? Buffer.from(`Bearer ${env.METRICS_TOKEN}`) : null;
  const given = Buffer.from(req.get('authorization') ?? '');
  if (!expected || given.length !== expected.length || !timingSafeEqual(given, expected)) return next();
  res.type('text/plain; version=0.0.4').send(await renderMetrics());
});

export default router;
