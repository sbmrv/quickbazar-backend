import { Queue, Worker } from 'bullmq';
import { createBullConnection } from '../config/redis.js';
import { logger } from '../utils/logger.js';
import { defaultJobOptions } from './queueDefaults.js';
import { registerJob } from './registry.js';
import { attachWorkerLogging } from './workerLogging.js';

const queue = new Queue('reconcile', { connection: createBullConnection(), defaultJobOptions });
registerJob('reconcile', { queue });

/**
 * Repair money steps that a crash or an outage left undone. Every step is idempotent, so running
 * this often is safe: it posts ledgers missing for delivered shipments and retries failed refunds.
 */
export async function runReconcile() {
  const { reconcileDeliveryLedgers } = await import('../modules/ledger/service.js');
  const { reconcileCancelledRefunds, retryFailedRefunds } = await import('../modules/payments/refunds.js');
  const ledgers = await reconcileDeliveryLedgers();
  const refunds = await retryFailedRefunds();
  const missing = await reconcileCancelledRefunds();
  if (ledgers.posted > 0 || refunds.retried > 0 || missing.repaired > 0) logger.warn({ ledgers, refunds, missing }, 'reconcile repaired money steps');
  return { ledgers, refunds, missing };
}

export function startReconcileWorker() {
  const worker = new Worker('reconcile', async () => runReconcile(), { connection: createBullConnection() });
  queue.upsertJobScheduler('reconcile', { every: 5 * 60_000 }, { name: 'sweep' }).catch((err) => {
    logger.error({ err }, 'could not schedule the reconcile job');
  });
  return attachWorkerLogging(worker, 'reconcile');
}
