import { describe, expect, it } from 'vitest';
import { assertSen, formatRM, parseRM, percentOf } from '../../src/domain/money';

describe('assertSen', () => {
  it('rejects non-integers and non-finite values', () => {
    expect(() => assertSen(1.5)).toThrow(RangeError);
    expect(() => assertSen(NaN)).toThrow(RangeError);
    expect(() => assertSen(Infinity)).toThrow(RangeError);
  });
  it('returns integers unchanged', () => {
    expect(assertSen(-250)).toBe(-250);
  });
});

describe('percentOf', () => {
  it('rounds half up', () => {
    expect(percentOf(450, 1500)).toBe(68);
    expect(percentOf(4950, 500)).toBe(248);
  });
  it('handles zero percent', () => {
    expect(percentOf(1000, 0)).toBe(0);
  });
  it('keeps the sign for negative amounts', () => {
    expect(percentOf(-450, 1500)).toBe(-68);
  });
  it('throws RangeError when bp is not a finite integer', () => {
    expect(() => percentOf(1000, NaN)).toThrow(RangeError);
    expect(() => percentOf(1000, 1.5)).toThrow(RangeError);
    expect(() => percentOf(1000, Infinity)).toThrow(RangeError);
  });
});

describe('formatRM', () => {
  it('formats sen as ringgit', () => {
    expect(formatRM(1050)).toBe('RM 10.50');
    expect(formatRM(5)).toBe('RM 0.05');
    expect(formatRM(-200)).toBe('-RM 2.00');
  });
  it('groups thousands with commas', () => {
    expect(formatRM(99999)).toBe('RM 999.99');
    expect(formatRM(100000)).toBe('RM 1,000.00');
    expect(formatRM(123456)).toBe('RM 1,234.56');
    expect(formatRM(123456789)).toBe('RM 1,234,567.89');
    expect(formatRM(-123456)).toBe('-RM 1,234.56');
    expect(formatRM(0)).toBe('RM 0.00');
  });
});

describe('parseRM', () => {
  it('parses plain and RM-prefixed amounts', () => {
    expect(parseRM('13.5')).toBe(1350);
    expect(parseRM('13.50')).toBe(1350);
    expect(parseRM('RM 13.50')).toBe(1350);
    expect(parseRM('rm13.50')).toBe(1350);
    expect(parseRM(' 54 ')).toBe(5400);
    expect(parseRM('0.05')).toBe(5);
  });
  it('rejects anything else', () => {
    for (const bad of ['13.555', 'abc', '', '-5', '-13.50', '13.', '.5', 'RM']) expect(parseRM(bad)).toBeNull();
  });
});
