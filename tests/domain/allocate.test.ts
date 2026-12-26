import { describe, expect, it } from 'vitest';
import { allocate } from '../../src/domain/allocate';

describe('allocate', () => {
  it('splits proportionally', () => {
    expect(allocate(100, [300, 300, 400])).toEqual([30, 30, 40]);
    expect(allocate(7, [100, 300])).toEqual([1, 6]);
  });
  it('hands leftovers to largest weight, ties to lower index', () => {
    expect(allocate(10, [1, 1, 1])).toEqual([4, 3, 3]);
  });
  it('handles zero weights and zero total', () => {
    expect(allocate(5, [0, 0])).toEqual([5, 0]);
    expect(allocate(0, [100, 200])).toEqual([0, 0]);
    expect(allocate(0, [])).toEqual([]);
  });
  it('throws on empty weights with non-zero total', () => {
    expect(() => allocate(5, [])).toThrow(RangeError);
  });
  it('always sums to total', () => {
    for (const t of [0, 1, 99, 12345]) expect(allocate(t, [3, 7, 11]).reduce((a, b) => a + b, 0)).toBe(t);
  });
});
