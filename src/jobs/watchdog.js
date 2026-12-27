import { Queue, Worker } from 'bullmq';
import { createBullConnection } from '../config/redis.js';
import { logger } from '../utils/logger.js';
import { defaultJobOptions } from './queueDefaults.js';
import { registerJob } from './registry.js';
import { attachWorkerLogging } from './workerLogging.js';

export function startWatchdogWorker() {
  const queue = new Queue('watchdog', { connection: createBullConnection(), defaultJobOptions });
  registerJob('watchdog', { queue });
  const worker = new Worker(
    'watchdog',
    async () => {
      const { runWatchdog } = await import('../modules/watchdog/service.js');
      await runWatchdog();
    },
    { connection: createBullConnection() },
  );
  queue.upsertJobScheduler('watchdog', { every: 60_000 }, { name: 'sweep' }).catch((err) => {
    logger.error({ err }, 'could not schedule the watchdog');
  });
  return attachWorkerLogging(worker, 'watchdog');
}
