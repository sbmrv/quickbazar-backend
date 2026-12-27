import mongoose from 'mongoose';
import { getRedis } from '../../config/redis.js';
import { jobRegistry } from '../../jobs/registry.js';
import { logger } from '../../utils/logger.js';

/** A dependency that has not answered in this time counts as down. */
const CHECK_TIMEOUT_MS = 2000;

/**
 * Run one check. A rejection, a `false` result or a hang all mean `down`: a load balancer needs a
 * quick answer, and ioredis holds commands while it is reconnecting.
 * @param {string} name
 * @param {() => Promise<boolean>} check
 * @returns {Promise<'up' | 'down'>}
 */
async function probe(name, check) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('health check timed out')), CHECK_TIMEOUT_MS);
  });
  try {
    return (await Promise.race([check(), timeout])) ? 'up' : 'down';
  } catch (err) {
    logger.warn({ err, check: name }, 'health check failed');
    return 'down';
  } finally {
    clearTimeout(timer);
  }
}

async function checkMongo() {
  if (mongoose.connection.readyState !== 1) return false;
  await mongoose.connection.db.admin().command({ ping: 1 });
  return true;
}

async function checkRedis() {
  return (await getRedis().ping()) === 'PONG';
}

/** The queue's connection must be ready and, if this process runs its worker, the worker running. */
async function checkJob({ queue, worker }) {
  if (worker && !worker.isRunning()) return false;
  if (!queue) return true;
  // BullMQ keeps the connection on the queue's backend, not on the queue itself.
  const client = await queue.getBackend().client;
  return client?.status === 'ready';
}

/**
 * Check everything this node needs before it should take traffic.
 * @returns {Promise<{ mongo: 'up' | 'down', redis: 'up' | 'down', queues: Record<string, 'up' | 'down'> }>}
 */
export async function getReadiness() {
  const jobs = [...jobRegistry];
  const [mongo, redis, ...states] = await Promise.all([
    probe('mongo', checkMongo),
    probe('redis', checkRedis),
    ...jobs.map(([name, parts]) => probe(`queue:${name}`, () => checkJob(parts))),
  ]);
  return { mongo, redis, queues: Object.fromEntries(jobs.map(([name], i) => [name, states[i]])) };
}

/** @param {Awaited<ReturnType<typeof getReadiness>>} report */
export function isReady(report) {
  return [report.mongo, report.redis, ...Object.values(report.queues)].every((state) => state === 'up');
}
