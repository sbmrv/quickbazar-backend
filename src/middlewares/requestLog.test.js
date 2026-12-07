import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('../utils/logger.js', () => ({ logger: h.logger }));

const { requestContext, accessLog } = await import('./requestLog.js');
const { getContext } = await import('../utils/requestContext.js');

const makeRes = (statusCode = 200) => {
  const res = new EventEmitter();
  const headers = {};
  res.statusCode = statusCode;
  res.setHeader = (k, v) => (headers[k.toLowerCase()] = v);
  res.getHeader = (k) => headers[k.toLowerCase()];
  return res;
};
const makeReq = (extra = {}) => ({ method: 'GET', originalUrl: '/api/v1/x?token=secret', baseUrl: '', ip: '1.1.1.1', get: () => undefined, ...extra });

beforeEach(() => vi.clearAllMocks());

describe('requestContext', () => {
  it('generates an id, returns it in the header and exposes it in async context', () => {
    const res = makeRes();
    let seen;
    requestContext(makeReq(), res, () => (seen = getContext()));
    expect(res.getHeader('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(seen.requestId).toBe(res.getHeader('x-request-id'));
  });

  it('keeps a sane incoming id but replaces an unsafe one', () => {
    const good = makeRes();
    requestContext(makeReq({ get: () => 'trace-abc12345' }), good, () => {});
    expect(good.getHeader('x-request-id')).toBe('trace-abc12345');

    const bad = makeRes();
    requestContext(makeReq({ get: () => 'x\r\nSet-Cookie: a=b' }), bad, () => {});
    expect(bad.getHeader('x-request-id')).not.toContain('Set-Cookie');
  });
});

describe('accessLog', () => {
  it('logs the route pattern, never the raw url or query string', () => {
    const res = makeRes(200);
    res.setHeader('X-Request-Id', 'rid-12345678');
    const req = makeReq({ route: { path: '/shipments/:id' }, baseUrl: '/api/v1/riders', user: { id: 'u1' } });
    accessLog(req, res, () => {});
    res.emit('finish');
    const [fields, message] = h.logger.info.mock.calls[0];
    expect(message).toBe('request');
    expect(fields).toMatchObject({ path: '/api/v1/riders/shipments/:id', status: 200, userId: 'u1', requestId: 'rid-12345678' });
    expect(JSON.stringify(fields)).not.toContain('secret');
  });

  it('uses warn for 4xx, error for 5xx and skips health checks', () => {
    const a = makeRes(404);
    accessLog(makeReq(), a, () => {});
    a.emit('finish');
    expect(h.logger.warn).toHaveBeenCalled();

    const b = makeRes(500);
    accessLog(makeReq(), b, () => {});
    b.emit('finish');
    expect(h.logger.error).toHaveBeenCalled();

    h.logger.info.mockClear();
    const c = makeRes(200);
    accessLog(makeReq({ originalUrl: '/api/v1/health' }), c, () => {});
    c.emit('finish');
    expect(h.logger.info).not.toHaveBeenCalled();
  });
});
