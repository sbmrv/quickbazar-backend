import { describe, expect, it } from 'vitest';
import { splitByWeight } from './split.js';

const sum = (values) => values.reduce((a, b) => a + b, 0);

describe('splitByWeight', () => {
  it('gives a single part the whole amount', () => {
    expect(splitByWeight(12345, [999])).toEqual([12345]);
  });

  it('splits in proportion to the weights', () => {
    expect(splitByWeight(1000, [600, 200])).toEqual([750, 250]);
    expect(splitByWeight(1000, [1, 1])).toEqual([500, 500]);
  });

  it('always adds up to the total, whatever the rounding', () => {
    for (const [total, weights] of [
      [100, [1, 1, 1]],
      [1001, [333, 333, 333]],
      [49900, [12345, 6789, 4321, 1]],
      [1, [5, 5, 5]],
      [7, [0, 3, 4]],
    ]) {
      const parts = splitByWeight(total, weights);
      expect(sum(parts)).toBe(total);
      expect(parts.every((part) => Number.isInteger(part) && part >= 0)).toBe(true);
    }
  });

  it('hands the leftover paise to the largest remainders, earlier index first on ties', () => {
    expect(splitByWeight(100, [1, 1, 1])).toEqual([34, 33, 33]);
  });

  it('splits evenly when every weight is zero or missing', () => {
    expect(splitByWeight(10, [0, 0])).toEqual([5, 5]);
    expect(splitByWeight(10, [Number.NaN, undefined])).toEqual([5, 5]);
  });

  it('returns nothing for no parts', () => {
    expect(splitByWeight(100, [])).toEqual([]);
  });
});
