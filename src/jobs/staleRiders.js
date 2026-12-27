import { Queue, Worker } from 'bullmq';
import { createBullConnection } from '../config/redis.js';
import { logger } from '../utils/logger.js';
import { defaultJobOptions } from './queueDefaults.js';
import { registerJob } from './registry.js';
import { attachWorkerLogging } from './workerLogging.js';

const queue = new Queue('stale-riders', { connection: createBullConnection(), defaultJobOptions });
registerJob('stale-riders', { queue });

export function startStaleRiderWorker() {
  const worker = new Worker(
    'stale-riders',
    async () => {
      const { cleanupStaleRiders } = await import('../modules/riders/location.js');
      await cleanupStaleRiders();
    },
    { connection: createBullConnection() },
  );
  queue.upsertJobScheduler('stale-riders', { every: 60_000 }, { name: 'sweep' }).catch((err) => {
    logger.error({ err }, 'could not schedule the stale rider sweep');
  });
  return attachWorkerLogging(worker, 'stale-riders');
}
