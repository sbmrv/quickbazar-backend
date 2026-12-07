/**
 * Options every queue shares.
 *
 * - `attempts` + exponential `backoff`: a job that hits a blip (Mongo failover, Redis hiccup) is
 *   retried instead of failing once and vanishing. Every job here is safe to run more than once.
 * - `removeOnComplete`: a finished job must not keep its id, or a later job with the same id is
 *   silently dropped as a duplicate.
 * - `removeOnFail: 1000`: keep the last 1000 jobs that ran out of retries so they can be inspected;
 *   `attachWorkerLogging` raises an error event for each one.
 */
export const defaultJobOptions = Object.freeze({
  attempts: 5,
  backoff: { type: 'exponential', delay: 2000 },
  removeOnComplete: true,
  removeOnFail: 1000,
});
