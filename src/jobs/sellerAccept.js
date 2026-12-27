import { Queue, Worker } from 'bullmq';
import { createBullConnection } from '../config/redis.js';
import { timeoutReject } from '../modules/shipments/service.js';
import { defaultJobOptions } from './queueDefaults.js';
import { registerJob } from './registry.js';
import { attachWorkerLogging } from './workerLogging.js';

const queue = new Queue('seller-accept', { connection: createBullConnection(), defaultJobOptions });
registerJob('seller-accept', { queue });

/**
 * @param {string} shipmentId
 * @param {number} delaySec
 */
export async function scheduleSellerAccept(shipmentId, delaySec) {
  await queue.add('timeout', { shipmentId }, { delay: Math.max(1, delaySec) * 1000, jobId: `accept:${shipmentId}` });
}

export function startSellerAcceptWorker() {
  const worker = new Worker(
    'seller-accept',
    async (job) => {
      await timeoutReject(job.data.shipmentId);
    },
    { connection: createBullConnection() },
  );
  return attachWorkerLogging(worker, 'seller-accept');
}
