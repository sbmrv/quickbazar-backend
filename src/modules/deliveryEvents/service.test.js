import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  create: vi.fn(),
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../utils/logger.js', () => ({ logger: h.logger }));
vi.mock('../orders/model.js', () => ({ Shipment: { findById: vi.fn() } }));
vi.mock('./model.js', () => ({ DeliveryEvent: { create: h.create } }));

const { recordEvent, scrubMeta, EVENT } = await import('./service.js');
const { runWithContext } = await import('../../utils/requestContext.js');

beforeEach(() => {
  vi.clearAllMocks();
  h.create.mockResolvedValue({});
});

describe('scrubMeta', () => {
  it('drops secret keys at any depth, case-insensitively', () => {
    const out = scrubMeta({ ok: 1, otp: '123456', nested: { PickupCode: 'x', deep: { token: 't', keep: true } } });
    expect(out).toEqual({ ok: 1, nested: { deep: { keep: true } } });
  });

  it('truncates long strings and caps arrays', () => {
    const out = scrubMeta({ s: 'a'.repeat(900), list: Array.from({ length: 80 }, (_, i) => i) });
    expect(out.s.length).toBe(501);
    expect(out.list).toHaveLength(50);
  });
});

describe('recordEvent', () => {
  it('stores the event with the request id from context and a scrubbed meta', async () => {
    await runWithContext({ requestId: 'req-12345678' }, () => recordEvent(EVENT.OTP_FAILED, { severity: 'warn', shipmentId: 's1', meta: { otp: '000000', attempt: 2 } }));
    const doc = h.create.mock.calls[0][0];
    expect(doc).toMatchObject({ type: 'OTP_FAILED', severity: 'warn', shipmentId: 's1', requestId: 'req-12345678', meta: { attempt: 2 } });
    expect(doc.meta.otp).toBeUndefined();
  });

  it('never throws when the database write fails', async () => {
    h.create.mockRejectedValue(new Error('db down'));
    await expect(recordEvent(EVENT.TRANSITION, { shipmentId: 's1' })).resolves.toBeUndefined();
    expect(h.logger.error).toHaveBeenCalledWith(expect.objectContaining({ event: 'TRANSITION' }), 'could not record delivery event');
  });
});
