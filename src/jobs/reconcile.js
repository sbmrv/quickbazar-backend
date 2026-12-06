import { Queue, Worker } from 'bullmq';
import { createBullConnection } from '../config/redis.js';
import { logger } from '../utils/logger.js';

const queue = new Queue('reconcile', {
  connection: createBullConnection(),
  defaultJobOptions: { removeOnComplete: true, removeOnFail: 1000 },
});

/**
 * Repair money steps that a crash or an outage left undone. Every step is idempotent, so running
 * this often is safe: it posts ledgers missing for delivered shipments and retries failed refunds.
 */
export async function runReconcile() {
  const { reconcileDeliveryLedgers } = await import('../modules/ledger/service.js');
  const { retryFailedRefunds } = await import('../modules/payments/refunds.js');
  const ledgers = await reconcileDeliveryLedgers();
  const refunds = await retryFailedRefunds();
  if (ledgers.posted > 0 || refunds.retried > 0) logger.warn({ ledgers, refunds }, 'reconcile repaired money steps');
  return { ledgers, refunds };
}

export function startReconcileWorker() {
  const worker = new Worker('reconcile', async () => runReconcile(), { connection: createBullConnection() });
  queue.add('sweep', {}, { repeat: { every: 5 * 60_000 }, jobId: 'reconcile' }).catch((err) => {
    logger.error({ err }, 'could not schedule the reconcile job');
  });
  worker.on('failed', (job, err) => logger.error({ err, jobId: job?.id }, 'reconcile job failed'));
  return worker;
}
