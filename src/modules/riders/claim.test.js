import { beforeEach, describe, expect, it, vi } from 'vitest';

const riderUpdate = vi.fn();
const riderFind = vi.fn();
const shipmentUpdate = vi.fn();
const shipmentFindById = vi.fn();

vi.mock('../deliveryEvents/service.js', async () => ({ EVENT: (await import('../deliveryEvents/types.js')).EVENT, recordEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./model.js', () => ({
  Rider: { updateOne: (...args) => riderUpdate(...args), find: (...args) => riderFind(...args) },
}));
vi.mock('../orders/model.js', () => ({
  Shipment: {
    updateOne: (...args) => shipmentUpdate(...args),
    findById: (...args) => shipmentFindById(...args),
  },
}));

const { claimShipmentForRider, releaseRider, reconcileBusyRiders } = await import('./claim.js');

const chain = (value) => ({ select: () => ({ lean: async () => value }) });

beforeEach(() => {
  vi.clearAllMocks();
});

describe('claimShipmentForRider', () => {
  it('claims the rider first and then the shipment, both conditionally', async () => {
    riderUpdate.mockResolvedValue({ modifiedCount: 1 });
    shipmentUpdate.mockResolvedValue({ modifiedCount: 1 });
    await claimShipmentForRider('r1', 's1');
    expect(riderUpdate).toHaveBeenCalledWith(
      { _id: 'r1', status: 'approved', availability: 'online' },
      { $set: { availability: 'busy', currentShipmentId: 's1' } },
    );
    expect(shipmentUpdate).toHaveBeenCalledWith(
      { _id: 's1', riderId: null, status: { $in: ['ACCEPTED', 'PACKING', 'READY_FOR_PICKUP'] } },
      { $set: { riderId: 'r1' } },
    );
  });

  it('refuses a rider who is not online and free, without touching the shipment', async () => {
    riderUpdate.mockResolvedValue({ modifiedCount: 0 });
    await expect(claimShipmentForRider('r1', 's1')).rejects.toMatchObject({ code: 'RIDER_UNAVAILABLE', status: 409 });
    expect(shipmentUpdate).not.toHaveBeenCalled();
  });

  it('releases the rider when the shipment was already taken or cancelled', async () => {
    riderUpdate.mockResolvedValueOnce({ modifiedCount: 1 }).mockResolvedValueOnce({ modifiedCount: 1 });
    shipmentUpdate.mockResolvedValue({ modifiedCount: 0 });
    await expect(claimShipmentForRider('r1', 's1')).rejects.toMatchObject({ code: 'SHIPMENT_UNAVAILABLE', status: 409 });
    expect(riderUpdate).toHaveBeenLastCalledWith(
      { _id: 'r1', currentShipmentId: 's1' },
      { $set: { availability: 'online' }, $unset: { currentShipmentId: '' } },
    );
  });
});

describe('releaseRider', () => {
  it('only frees a rider who is still on that trip', async () => {
    await releaseRider('r1', 's1');
    expect(riderUpdate).toHaveBeenCalledWith(
      { _id: 'r1', currentShipmentId: 's1' },
      { $set: { availability: 'online' }, $unset: { currentShipmentId: '' } },
    );
  });

  it('does nothing for a shipment that never had a rider', async () => {
    await releaseRider(undefined, 's1');
    expect(riderUpdate).not.toHaveBeenCalled();
  });
});

describe('reconcileBusyRiders', () => {
  const longAgo = new Date(Date.now() - 10 * 60 * 1000);
  const freed = (riderId, shipmentId) => [
    { _id: riderId, availability: 'busy', currentShipmentId: shipmentId },
    { $set: { availability: 'online' }, $unset: { currentShipmentId: '' } },
  ];

  function busy(rows) {
    riderFind.mockReturnValue(chain(rows));
  }

  it('frees a rider whose shipment was cancelled or delivered', async () => {
    busy([{ _id: 'r1', currentShipmentId: 's1' }]);
    shipmentFindById.mockReturnValue(chain({ status: 'CANCELLED', riderId: 'r1', updatedAt: longAgo }));
    await reconcileBusyRiders();
    expect(riderUpdate).toHaveBeenCalledWith(...freed('r1', 's1'));
  });

  it('frees a rider with no current shipment, or one that belongs to another rider', async () => {
    busy([{ _id: 'r1' }, { _id: 'r2', currentShipmentId: 's2' }]);
    shipmentFindById.mockReturnValue(chain({ status: 'PICKED_UP', riderId: 'someone-else', updatedAt: longAgo }));
    await reconcileBusyRiders();
    expect(riderUpdate).toHaveBeenCalledTimes(2);
  });

  it('leaves a rider on an active trip alone', async () => {
    busy([{ _id: 'r1', currentShipmentId: 's1' }]);
    shipmentFindById.mockReturnValue(chain({ status: 'PICKED_UP', riderId: 'r1', updatedAt: longAgo }));
    await reconcileBusyRiders();
    expect(riderUpdate).not.toHaveBeenCalled();
  });

  it('leaves a claim that is still being written alone, but frees a stale one', async () => {
    busy([{ _id: 'r1', currentShipmentId: 's1' }]);
    shipmentFindById.mockReturnValue(chain({ status: 'ACCEPTED', updatedAt: new Date() }));
    await reconcileBusyRiders();
    expect(riderUpdate).not.toHaveBeenCalled();

    shipmentFindById.mockReturnValue(chain({ status: 'ACCEPTED', updatedAt: longAgo }));
    await reconcileBusyRiders();
    expect(riderUpdate).toHaveBeenCalledTimes(1);
  });
});
