import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  recordEvent: vi.fn(),
  reportError: vi.fn(),
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('../utils/logger.js', () => ({ logger: h.logger }));
vi.mock('../utils/reportError.js', () => ({ reportError: h.reportError }));
vi.mock('../modules/deliveryEvents/service.js', () => ({ recordEvent: h.recordEvent }));

const { attachWorkerLogging } = await import('./workerLogging.js');

beforeEach(() => {
  vi.clearAllMocks();
  h.recordEvent.mockResolvedValue(undefined);
});

describe('attachWorkerLogging', () => {
  it('warns and records nothing while retries remain', () => {
    const worker = attachWorkerLogging(new EventEmitter(), 'assignment');
    worker.emit('failed', { id: '1', name: 'offer', attemptsMade: 1, opts: { attempts: 5 }, data: {} }, new Error('x'));
    expect(h.logger.warn).toHaveBeenCalled();
    expect(h.recordEvent).not.toHaveBeenCalled();
  });

  it('reports and records JOB_FAILED once retries run out', () => {
    const worker = attachWorkerLogging(new EventEmitter(), 'assignment');
    worker.emit('failed', { id: '9', name: 'offer', attemptsMade: 5, opts: { attempts: 5 }, data: { shipmentId: 's1' } }, new Error('boom'));
    expect(h.reportError).toHaveBeenCalled();
    expect(h.recordEvent).toHaveBeenCalledWith('JOB_FAILED', expect.objectContaining({ severity: 'error', shipmentId: 's1', jobId: '9' }));
  });

  it('listens for error so an emitter error cannot crash the process', () => {
    const worker = attachWorkerLogging(new EventEmitter(), 'reconcile');
    expect(() => worker.emit('error', new Error('redis'))).not.toThrow();
    expect(h.logger.error).toHaveBeenCalled();
  });
});
