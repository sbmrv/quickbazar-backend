import { readdirSync, readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ add: vi.fn(), upsert: vi.fn() }));

/** A stand-in queue that keeps BullMQ's rule: a custom job id may not contain ':'. */
vi.mock('bullmq', () => ({
  Queue: class {
    async add(name, data, opts) {
      if (opts?.jobId?.includes(':')) throw new Error('Custom Id cannot contain :');
      if (opts?.repeat) throw new Error('repeat is ignored by this BullMQ version; use upsertJobScheduler');
      h.add(name, data, opts);
    }
    async upsertJobScheduler(...args) {
      h.upsert(...args);
    }
  },
  Worker: class {
    on() {}
  },
}));
vi.mock('../config/redis.js', () => ({ createBullConnection: () => ({}) }));
vi.mock('../utils/logger.js', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock('./workerLogging.js', () => ({ attachWorkerLogging: (worker) => worker }));
vi.mock('../modules/shipments/service.js', () => ({ timeoutReject: vi.fn() }));

const { scheduleSellerAccept } = await import('./sellerAccept.js');
const { schedulePaymentHold } = await import('./paymentHold.js');

beforeEach(() => vi.clearAllMocks());

describe('delayed jobs', () => {
  it('queues the seller timeout and payment hold with ids BullMQ accepts', async () => {
    await scheduleSellerAccept('a'.repeat(24), 180);
    await schedulePaymentHold('b'.repeat(24), 15);
    expect(h.add).toHaveBeenCalledTimes(2);
  });

  it('has no ":" in any job id template', () => {
    for (const file of readdirSync(new URL('.', import.meta.url)).filter((name) => name.endsWith('.js') && !name.endsWith('.test.js'))) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8');
      expect(source.match(/jobId: `[^`]*:[^`]*`/g), file).toBeNull();
    }
  });
});

describe('repeating sweeps', () => {
  it.each([
    ['./reconcile.js', 'startReconcileWorker', 'reconcile'],
    ['./staleRiders.js', 'startStaleRiderWorker', 'stale-riders'],
    ['./watchdog.js', 'startWatchdogWorker', 'watchdog'],
  ])('%s registers a schedule that repeats', async (path, start, id) => {
    const module = await import(path);
    module[start]();
    expect(h.upsert).toHaveBeenCalledWith(id, { every: expect.any(Number) }, { name: 'sweep' });
  });
});
