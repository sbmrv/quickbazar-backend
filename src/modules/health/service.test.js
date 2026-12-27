import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  connection: { readyState: 1, db: { admin: () => ({ command: async () => ({ ok: 1 }) }) } },
  ping: vi.fn(),
}));

vi.mock('mongoose', () => ({ default: { connection: h.connection } }));
vi.mock('../../config/redis.js', () => ({ getRedis: () => ({ ping: h.ping }) }));
vi.mock('../../utils/logger.js', () => ({ logger: { warn: vi.fn() } }));

const { getReadiness, isReady } = await import('./service.js');
const { jobRegistry, registerJob } = await import('../../jobs/registry.js');

const queue = (status) => ({ getBackend: () => ({ client: Promise.resolve({ status }) }) });
const worker = (running) => ({ isRunning: () => running });

beforeEach(() => {
  jobRegistry.clear();
  h.connection.readyState = 1;
  h.ping.mockResolvedValue('PONG');
});
afterEach(() => vi.useRealTimers());

describe('getReadiness', () => {
  it('is ready when Mongo, Redis and every queue answer', async () => {
    registerJob('assignment', { queue: queue('ready') });
    registerJob('assignment', { worker: worker(true) });
    const report = await getReadiness();
    expect(report).toEqual({ mongo: 'up', redis: 'up', queues: { assignment: 'up' } });
    expect(isReady(report)).toBe(true);
  });

  it('is not ready when a queue is reconnecting or its worker has stopped', async () => {
    registerJob('reconcile', { queue: queue('reconnecting') });
    registerJob('assignment', { queue: queue('ready'), worker: worker(false) });
    const report = await getReadiness();
    expect(report.queues).toEqual({ reconcile: 'down', assignment: 'down' });
    expect(isReady(report)).toBe(false);
  });

  it('is not ready when Mongo is disconnected', async () => {
    h.connection.readyState = 0;
    expect((await getReadiness()).mongo).toBe('down');
  });

  it('answers down instead of hanging when Redis never replies', async () => {
    vi.useFakeTimers();
    h.ping.mockReturnValue(new Promise(() => {}));
    registerJob('assignment', { queue: { getBackend: () => ({ client: new Promise(() => {}) }) } });
    const pending = getReadiness();
    await vi.advanceTimersByTimeAsync(2000);
    expect(await pending).toEqual({ mongo: 'up', redis: 'down', queues: { assignment: 'down' } });
  });
});
