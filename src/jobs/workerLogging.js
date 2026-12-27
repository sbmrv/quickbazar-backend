import { EVENT } from '../modules/deliveryEvents/types.js';
import { recordEvent } from '../modules/deliveryEvents/service.js';
import { logger } from '../utils/logger.js';
import { reportError } from '../utils/reportError.js';
import { registerJob } from './registry.js';

/**
 * Wire logging and alerts onto a BullMQ worker.
 *
 * - `failed` with retries left is a warning (it will run again).
 * - `failed` with no retries left is an error and a `JOB_FAILED` delivery event: this is the
 *   dead-letter case and someone needs to look.
 * - `stalled` means a worker stopped mid-job; BullMQ re-queues it, but it is worth knowing.
 * - `error` must have a listener: an EventEmitter `error` with none throws and takes the process down.
 *
 * @param {import('bullmq').Worker} worker
 * @param {string} queueName
 */
export function attachWorkerLogging(worker, queueName) {
  registerJob(queueName, { worker });

  worker.on('failed', (job, err) => {
    const attempts = job?.opts?.attempts ?? 1;
    const made = job?.attemptsMade ?? attempts;
    const base = { queue: queueName, jobId: job?.id, jobName: job?.name, attempt: made, attempts };
    if (made < attempts) {
      logger.warn({ err, ...base }, 'job failed, will retry');
      return;
    }
    logger.error({ err, ...base }, 'job failed and ran out of retries');
    reportError(err, base);
    recordEvent(EVENT.JOB_FAILED, {
      severity: 'error',
      shipmentId: job?.data?.shipmentId,
      orderId: job?.data?.orderId,
      jobId: job?.id ? String(job.id) : undefined,
      meta: { queue: queueName, jobName: job?.name, attempts, error: err?.message },
    }).catch(() => {});
  });

  worker.on('stalled', (jobId) => {
    logger.warn({ queue: queueName, jobId }, 'job stalled; it will be re-queued');
    recordEvent(EVENT.JOB_STALLED, { severity: 'warn', jobId: String(jobId), meta: { queue: queueName } }).catch(() => {});
  });

  worker.on('error', (err) => {
    logger.error({ err, queue: queueName }, 'worker error');
  });

  return worker;
}
