import { describe, it, expect } from 'vitest';
import { formatDateDMY, formatDateTimeDMY, isQuarterHourPickup, mytInstant, parseInstant, PICKUP_MINUTES, toMyt } from '../../src/domain/time';

describe('toMyt', () => {
  it('rolls over to the next MYT day', () => {
    expect(toMyt(new Date('2026-11-20T16:30:00Z'))).toEqual({ dateISO: '2026-11-21', dayOfWeek: 6, minutes: 30 });
  });
  it('converts midday', () => {
    expect(toMyt(new Date('2026-11-20T04:00:00Z'))).toEqual({ dateISO: '2026-11-20', dayOfWeek: 5, minutes: 720 });
  });
});

describe('parseInstant', () => {
  it('parses instants with an explicit Z or +HH:MM offset', () => {
    expect(parseInstant('2026-12-31T23:59:59+08:00')).toBe(Date.UTC(2026, 11, 31, 15, 59, 59));
    expect(parseInstant('2026-11-20T04:00:00Z')).toBe(Date.UTC(2026, 10, 20, 4, 0, 0));
    expect(parseInstant('2026-11-20T04:00Z')).toBe(Date.UTC(2026, 10, 20, 4, 0, 0));
    expect(parseInstant('2026-11-20T04:00:00.001Z')).toBe(Date.UTC(2026, 10, 20, 4, 0, 0, 1));
    expect(parseInstant('2026-11-20T12:00:00-04:00')).toBe(Date.UTC(2026, 10, 20, 16, 0, 0));
  });
  it('returns NaN without an explicit offset', () => {
    expect(parseInstant('2026-11-01T00:00:00')).toBeNaN();
    expect(parseInstant('2026-12-31')).toBeNaN();
    expect(parseInstant('garbage')).toBeNaN();
    expect(parseInstant('')).toBeNaN();
  });
  it('returns NaN for a matching shape that is not a real time', () => {
    expect(parseInstant('2026-11-20T25:00:00Z')).toBeNaN();
  });
});

describe('mytDayBoundsUtc', () => {
  it('gives the half-open UTC range of a MYT day', async () => {
    const { mytDayBoundsUtc } = await import('../../src/domain/time');
    expect(mytDayBoundsUtc('2026-11-20')).toEqual({
      startUtc: '2026-11-19T16:00:00.000Z',
      endUtc: '2026-11-20T16:00:00.000Z',
    });
    expect(mytDayBoundsUtc('2026-12-31').endUtc).toBe('2026-12-31T16:00:00.000Z');
  });
});

describe('mytInstant', () => {
  it('converts a MYT wall time to the UTC instant', () => {
    expect(mytInstant('2026-11-26', '09:30')).toBe('2026-11-26T01:30:00.000Z');
    expect(mytInstant('2026-11-26', '00:00')).toBe('2026-11-25T16:00:00.000Z');
    expect(mytInstant('2026-11-26', '23:59')).toBe('2026-11-26T15:59:00.000Z');
  });
  it('accepts a leap day only in a leap year', () => {
    expect(mytInstant('2028-02-29', '12:00')).toBe('2028-02-29T04:00:00.000Z');
    expect(mytInstant('2026-02-29', '12:00')).toBeNull();
  });
  it.each([
    ['2026-02-30', '09:00'],
    ['2026-13-01', '09:00'],
    ['2026-00-10', '09:00'],
    ['2026-11-00', '09:00'],
    ['2026-11-31', '09:00'],
    ['2026-11-26', '24:00'],
    ['2026-11-26', '09:60'],
    ['2026-11-26', '9:30'],
    ['2026-11-26', ''],
    ['26-11-26', '09:30'],
    ['', '09:30'],
    ['2026-11-26T01:00', '09:30'],
  ])('returns null for %s %s', (d, t) => {
    expect(mytInstant(d, t)).toBeNull();
  });
});

describe('formatDateDMY', () => {
  it('shows an ISO day as dd/mm/yyyy', () => {
    expect(formatDateDMY('2026-11-05')).toBe('05/11/2026');
    expect(formatDateDMY('2027-01-31')).toBe('31/01/2027');
  });
  it('leaves anything that is not an ISO day as it is', () => {
    expect(formatDateDMY('')).toBe('');
    expect(formatDateDMY('05/11/2026')).toBe('05/11/2026');
  });
});

describe('formatDateTimeDMY', () => {
  it('shows an instant in Malaysia time as dd/mm/yyyy HH:MM', () => {
    expect(formatDateTimeDMY('2026-11-20T16:30:00Z')).toBe('21/11/2026 00:30');
    expect(formatDateTimeDMY('2026-11-28T10:00:00+08:00')).toBe('28/11/2026 10:00');
  });
  it('is empty for an unparseable instant', () => {
    expect(formatDateTimeDMY('garbage')).toBe('');
  });
});

describe('pickup minutes', () => {
  it('allows :00, :15, :30 and :45 only', () => {
    expect(PICKUP_MINUTES).toEqual([0, 15, 30, 45]);
    for (const m of ['00', '15', '30', '45']) expect(isQuarterHourPickup(`2026-11-28T10:${m}:00+08:00`)).toBe(true);
    for (const m of ['01', '10', '29', '59']) expect(isQuarterHourPickup(`2026-11-28T10:${m}:00+08:00`)).toBe(false);
    expect(isQuarterHourPickup('nope')).toBe(false);
  });
  it('needs seconds and milliseconds to be zero', () => {
    expect(isQuarterHourPickup('2026-11-28T10:15:00.000+08:00')).toBe(true);
    expect(isQuarterHourPickup('2026-11-28T10:15:30+08:00')).toBe(false);
    expect(isQuarterHourPickup('2026-11-28T10:15:00.250+08:00')).toBe(false);
    expect(isQuarterHourPickup('2026-11-28T10:15:59.999+08:00')).toBe(false);
  });
  it('reads the minute in Malaysia time', () => {
    expect(isQuarterHourPickup('2026-11-28T02:30:00Z')).toBe(true);
  });
});
