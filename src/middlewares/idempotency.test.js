import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

const store = new Map();
const redis = {
  set: vi.fn(async (key, value, _ex, _ttl, nx) => {
    if (nx && store.has(key)) return null;
    store.set(key, value);
    return 'OK';
  }),
  get: vi.fn(async (key) => store.get(key) ?? null),
  del: vi.fn(async (key) => store.delete(key)),
};
vi.mock('../config/redis.js', () => ({ getRedis: () => redis }));
vi.mock('../utils/logger.js', () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));

const { idempotent } = await import('./idempotency.js');
const { errorHandler } = await import('./errorHandler.js');

const action = vi.fn();
const app = express();
app.use(express.json());
app.post(
  '/act',
  (req, _res, next) => {
    req.user = { id: req.get('x-user') ?? 'rider-1' };
    next();
  },
  idempotent,
  async (req, res) => {
    const { status, body } = await action(req.body);
    res.status(status).json(body);
  },
);
app.use(errorHandler);

const send = (key, body = { otp: '1234' }, user = 'rider-1') => {
  const call = request(app).post('/act').set('x-user', user);
  if (key) call.set('Idempotency-Key', key);
  return call.send(body);
};

describe('idempotent', () => {
  beforeEach(() => {
    store.clear();
    action.mockReset().mockImplementation(async () => ({ status: 200, body: { run: action.mock.calls.length } }));
  });

  it('runs every request that has no key', async () => {
    await send();
    await send();
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('replays the first response for a repeated key', async () => {
    const first = await send('key-00000001');
    const second = await send('key-00000001');
    expect(second.body).toEqual(first.body);
    expect(second.headers['idempotency-replayed']).toBe('true');
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('replays rejected input so a retry does not count as another attempt', async () => {
    action.mockImplementation(async () => ({ status: 400, body: { code: 'BAD_OTP' } }));
    await send('key-00000002');
    expect((await send('key-00000002')).status).toBe(400);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('forgets a conflict or server error so the retry runs', async () => {
    for (const status of [409, 500]) {
      action.mockImplementationOnce(async () => ({ status, body: {} }));
      expect((await send(`key-status-${status}`)).status).toBe(status);
      expect((await send(`key-status-${status}`)).status).toBe(200);
    }
  });

  it('refuses a second copy while the first is running', async () => {
    let finish;
    action.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const first = send('key-00000003').then((res) => res);
    await vi.waitFor(() => expect(action).toHaveBeenCalled());
    expect((await send('key-00000003')).body.error.code).toBe('REQUEST_IN_PROGRESS');
    finish({ status: 200, body: {} });
    expect((await first).status).toBe(200);
  });

  it('refuses a key reused with a different body and a malformed key', async () => {
    await send('key-00000004');
    expect((await send('key-00000004', { otp: '9999' })).status).toBe(422);
    expect((await send('no')).body.error.code).toBe('IDEMPOTENCY_KEY_INVALID');
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('keeps riders apart and never stores the request body', async () => {
    await send('key-00000005');
    await send('key-00000005', { otp: '1234' }, 'rider-2');
    expect(action).toHaveBeenCalledTimes(2);
    expect([...store.values()].join()).not.toContain('1234');
  });

  it('still runs the request when Redis is down', async () => {
    redis.set.mockRejectedValueOnce(new Error('down'));
    expect((await send('key-00000006')).status).toBe(200);
  });
});
