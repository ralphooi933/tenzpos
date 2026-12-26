import { describe, expect, it } from 'vitest';
import { formatBp, mytDayAfter, mytDayStart, mytLastDay, parsePercentBp } from '../../src/backoffice/format';

describe('parsePercentBp', () => {
  it.each([
    ['12.5', 1250],
    ['12.5%', 1250],
    [' 12.5 % ', 1250],
    ['100', 10000],
    ['100.00', 10000],
    ['0.01', 1],
    ['5', 500],
    ['.5', 50],
    ['33.33', 3333],
  ])('reads %s as %i bp', (text, bp) => {
    expect(parsePercentBp(text)).toBe(bp);
  });
  it.each(['12.555', '0', '0.00', '100.01', '101', 'abc', '', '  ', '-5', '1e2', '5%%', '1,5', '--'])(
    'refuses %s',
    (text) => {
      expect(parsePercentBp(text)).toBeNull();
    },
  );
});

describe('formatBp', () => {
  it.each([
    [1250, '12.5'],
    [10000, '100'],
    [500, '5'],
    [1, '0.01'],
    [3333, '33.33'],
  ])('shows %i bp as %s', (bp, text) => {
    expect(formatBp(bp)).toBe(text);
    expect(parsePercentBp(formatBp(bp))).toBe(bp);
  });
});

describe('MYT day helpers', () => {
  it('maps a MYT date to the instant its day starts and the instant the next day starts', () => {
    expect(mytDayStart('2026-12-01')).toBe('2026-11-30T16:00:00.000Z');
    expect(mytDayAfter('2026-12-31')).toBe('2026-12-31T16:00:00.000Z');
    expect(mytDayAfter('2028-02-28')).toBe('2028-02-28T16:00:00.000Z');
  });
  it('refuses a date that is not real', () => {
    expect(mytDayStart('2026-02-30')).toBeNull();
    expect(mytDayAfter('2026-02-30')).toBeNull();
    expect(mytDayAfter('')).toBeNull();
  });
  it('names the last MYT day of a half-open range', () => {
    expect(mytLastDay('2026-12-31T16:00:00.000Z')).toBe('2026-12-31');
    expect(mytLastDay('2026-12-31T15:59:59.999Z')).toBe('2026-12-31');
    expect(mytLastDay('2026-12-31T16:00:00.001Z')).toBe('2027-01-01');
  });
});
