import { describe, expect, it } from 'vitest';
import { canTransition, deriveOrderStatus } from './machine.js';

describe('deriveOrderStatus', () => {
  it('keeps the existing single-state results', () => {
    expect(deriveOrderStatus([])).toBe('PLACED');
    expect(deriveOrderStatus(['PLACED'])).toBe('PLACED');
    expect(deriveOrderStatus(['PAYMENT_PENDING'])).toBe('PENDING_PAYMENT');
    expect(deriveOrderStatus(['PLACED', 'REJECTED'])).toBe('PLACED');
    expect(deriveOrderStatus(['ACCEPTED'])).toBe('IN_PROGRESS');
    expect(deriveOrderStatus(['PICKED_UP', 'PLACED'])).toBe('IN_PROGRESS');
    expect(deriveOrderStatus(['DELIVERED'])).toBe('COMPLETED');
    expect(deriveOrderStatus(['CANCELLED', 'REJECTED'])).toBe('CANCELLED');
  });

  it('is COMPLETED when everything was handed over, even if a return was refused', () => {
    expect(deriveOrderStatus(['DELIVERED', 'DELIVERED'])).toBe('COMPLETED');
    expect(deriveOrderStatus(['DELIVERED', 'RETURN_REJECTED'])).toBe('COMPLETED');
  });

  it('settles mixed outcomes instead of staying IN_PROGRESS', () => {
    expect(deriveOrderStatus(['DELIVERED', 'DELIVERY_FAILED'])).toBe('PARTIALLY_DELIVERED');
    expect(deriveOrderStatus(['DELIVERED', 'CANCELLED'])).toBe('PARTIALLY_DELIVERED');
    expect(deriveOrderStatus(['DELIVERY_FAILED'])).toBe('FAILED');
    expect(deriveOrderStatus(['DELIVERY_FAILED', 'CANCELLED'])).toBe('FAILED');
    expect(deriveOrderStatus(['RETURNED'])).toBe('RETURNED');
    expect(deriveOrderStatus(['RETURNED', 'CANCELLED'])).toBe('RETURNED');
  });

  it('stays open while any shipment is still moving or a return is pending', () => {
    expect(deriveOrderStatus(['DELIVERED', 'PICKED_UP'])).toBe('IN_PROGRESS');
    expect(deriveOrderStatus(['RETURN_REQUESTED'])).toBe('IN_PROGRESS');
    expect(deriveOrderStatus(['RETURN_APPROVED'])).toBe('IN_PROGRESS');
    expect(deriveOrderStatus(['DELIVERY_FAILED', 'ARRIVED'])).toBe('IN_PROGRESS');
  });
});

describe('canTransition', () => {
  it('lets the rider finish a trip and nobody leave a terminal state', () => {
    expect(canTransition('PICKED_UP', 'DELIVERED', 'rider')).toBe(true);
    expect(canTransition('PICKED_UP', 'DELIVERY_FAILED', 'rider')).toBe(true);
    expect(canTransition('DELIVERY_FAILED', 'DELIVERED', 'admin')).toBe(false);
    expect(canTransition('CANCELLED', 'PLACED', 'system')).toBe(false);
  });

  it('does not let a rider skip the pickup step', () => {
    expect(canTransition('READY_FOR_PICKUP', 'DELIVERED', 'rider')).toBe(false);
  });
});
