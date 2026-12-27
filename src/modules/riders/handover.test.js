import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ updateOne: vi.fn(), recordEvent: vi.fn() }));
vi.mock('../orders/model.js', () => ({ Shipment: { updateOne: h.updateOne } }));
vi.mock('../deliveryEvents/service.js', async () => ({ EVENT: (await import('../deliveryEvents/types.js')).EVENT, recordEvent: h.recordEvent }));

const { verifyHandoverCode } = await import('./handover.js');
const shipment = { _id: 'ship1', deliveryOtp: '2222', pickupCode: '1111' };

beforeEach(() => {
  vi.clearAllMocks();
  h.updateOne.mockResolvedValue({ modifiedCount: 1 });
});

describe('verifyHandoverCode', () => {
  it('counts the attempt first and gives it back for a right code', async () => {
    await verifyHandoverCode(shipment, 'otp', '2222', {});
    expect(h.updateOne.mock.calls.map(([, update]) => update.$inc['codeAttempts.otp'])).toEqual([1, -1]);
  });

  it('keeps the attempt for a wrong code', async () => {
    await expect(verifyHandoverCode(shipment, 'pickup', '0000', {})).rejects.toMatchObject({ code: 'BAD_CODE' });
    expect(h.updateOne).toHaveBeenCalledTimes(1);
  });

  it('refuses even the right code once locked', async () => {
    h.updateOne.mockResolvedValue({ modifiedCount: 0 });
    await expect(verifyHandoverCode(shipment, 'otp', '2222', {})).rejects.toMatchObject({ code: 'CODE_LOCKED', status: 429 });
  });
});
