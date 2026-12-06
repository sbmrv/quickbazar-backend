import { describe, expect, it } from 'vitest';
import { riderGeoKey } from './geoKey.js';
import { actionSchema, applySchema, availabilitySchema, locationSchema } from './validation.js';

const id = 'a'.repeat(24);
const action = (name, body = {}) => actionSchema.safeParse({ params: { id, action: name }, body, query: {} });

describe('riderGeoKey', () => {
  it('treats city casing and spacing as the same index', () => {
    expect(riderGeoKey('Mumbai')).toBe('riders:geo:mumbai');
    expect(riderGeoKey('  MUMBAI ')).toBe(riderGeoKey('mumbai'));
    expect(riderGeoKey('Navi Mumbai')).toBe('riders:geo:navi mumbai');
  });
});

describe('locationSchema', () => {
  it('accepts a normal ping and tolerates null sensor fields', () => {
    const result = locationSchema.safeParse({ lat: 19.07, lng: 72.87, heading: null, speed: null, accuracy: 8 });
    expect(result.success).toBe(true);
  });

  it('rejects out-of-range or non-numeric coordinates', () => {
    expect(locationSchema.safeParse({ lat: 91, lng: 72 }).success).toBe(false);
    expect(locationSchema.safeParse({ lat: 19, lng: -181 }).success).toBe(false);
    expect(locationSchema.safeParse({ lat: '19', lng: 72 }).success).toBe(false);
    expect(locationSchema.safeParse({ lat: NaN, lng: 72 }).success).toBe(false);
    expect(locationSchema.safeParse(null).success).toBe(false);
    expect(locationSchema.safeParse(undefined).success).toBe(false);
  });
});

describe('rider action validation', () => {
  it('rejects unknown actions and malformed ids', () => {
    expect(action('teleport').success).toBe(false);
    expect(actionSchema.safeParse({ params: { id: 'nope', action: 'accept' }, body: {}, query: {} }).success).toBe(false);
  });

  it('accepts accept, reject and arrived with an empty body', () => {
    for (const name of ['accept', 'reject', 'arrived']) expect(action(name).success).toBe(true);
  });

  it('requires the field each action depends on', () => {
    expect(action('pickup').success).toBe(false);
    expect(action('pickup', { code: '1234' }).success).toBe(true);
    expect(action('deliver').success).toBe(false);
    expect(action('deliver', { otp: '4821' }).success).toBe(true);
    expect(action('fail').success).toBe(false);
    expect(action('fail', { reason: 'ab' }).success).toBe(false);
    expect(action('fail', { reason: 'Customer unreachable' }).success).toBe(true);
  });

  it('coerces the COD amount and rejects negatives or fractions', () => {
    expect(action('deliver', { otp: '1', codAmountPaise: '49900' }).data.body.codAmountPaise).toBe(49900);
    expect(action('deliver', { otp: '1', codAmountPaise: -1 }).success).toBe(false);
    expect(action('deliver', { otp: '1', codAmountPaise: 10.5 }).success).toBe(false);
  });

  it('rejects unexpected body fields', () => {
    expect(action('accept', { riderId: id }).success).toBe(false);
  });
});

describe('apply and availability validation', () => {
  const wrap = (body) => ({ body, query: {}, params: {} });

  it('requires a city and a known vehicle type', () => {
    expect(applySchema.safeParse(wrap({})).success).toBe(false);
    expect(applySchema.safeParse(wrap({ city: 'Pune', vehicleType: 'car' })).success).toBe(false);
    expect(applySchema.safeParse(wrap({ city: 'Pune', vehicleType: 'bike', vehicleNo: 'MH12AB1234' })).success).toBe(true);
  });

  it('only allows online or offline', () => {
    expect(availabilitySchema.safeParse(wrap({ availability: 'busy' })).success).toBe(false);
    expect(availabilitySchema.safeParse(wrap({ availability: 'online' })).success).toBe(true);
  });
});
