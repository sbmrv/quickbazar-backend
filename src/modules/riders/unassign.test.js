import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ updateOne: vi.fn(), releaseRider: vi.fn(), enqueue: vi.fn() }));
vi.mock('../orders/model.js', () => ({ Shipment: { updateOne: h.updateOne } }));
vi.mock('../deliveryEvents/service.js', async () => ({ EVENT: (await import('../deliveryEvents/types.js')).EVENT, recordEvent: vi.fn() }));
vi.mock('./claim.js', () => ({ ASSIGNABLE_STATUSES: ['ACCEPTED'], releaseRider: h.releaseRider }));
vi.mock('../../jobs/assignment.js', () => ({ enqueueAssignment: h.enqueue }));

const { unassignRider } = await import('./unassign.js');
const actor = { kind: 'rider', id: 'u1' };

beforeEach(() => {
  vi.clearAllMocks();
  h.updateOne.mockResolvedValue({ modifiedCount: 1 });
  h.enqueue.mockResolvedValue(undefined);
});

describe('unassignRider', () => {
  it('frees the rider, remembers them as released and restarts the search', async () => {
    await unassignRider({ _id: 's1', riderId: 'r1', assignment: { offers: [{ riderId: 'r1', response: 'accepted' }] } }, { actor, reason: 'flat tyre' });
    const [filter, update] = h.updateOne.mock.calls[0];
    expect(filter).toMatchObject({ _id: 's1', riderId: 'r1' });
    expect(update.$set.assignment.offers).toEqual([expect.objectContaining({ riderId: 'r1', response: 'released' })]);
    expect(h.releaseRider).toHaveBeenCalledWith('r1', 's1');
    expect(h.enqueue).toHaveBeenCalledWith('s1', expect.stringMatching(/^release:/));
  });

  it('refuses once the goods have been picked up, leaving the rider busy', async () => {
    h.updateOne.mockResolvedValue({ modifiedCount: 0 });
    await expect(unassignRider({ _id: 's1', riderId: 'r1' }, { actor, reason: 'x' })).rejects.toMatchObject({ code: 'TOO_LATE_TO_RELEASE' });
    expect(h.releaseRider).not.toHaveBeenCalled();
  });
});
