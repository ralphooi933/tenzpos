import { describe, expect, it } from 'vitest';
import { isClosedDay, nextWorkingDay } from '../../src/domain/workingDays';

describe('working days', () => {
  it('skips a holiday and a closed Sunday', () => {
    expect(nextWorkingDay('2026-12-24', [0], ['2026-12-25'])).toBe('2026-12-26');
  });
  it('crosses a year end', () => {
    expect(nextWorkingDay('2026-12-31', [], ['2027-01-01'])).toBe('2027-01-02');
  });
  it('skips a closed Sunday after a Saturday', () => {
    expect(nextWorkingDay('2026-11-28', [0], [])).toBe('2026-11-30');
  });
  it('crosses a month end across a run of closed days', () => {
    // 2026-11-27 is a Friday; Sat and Sun closed, Mon 30 Nov and Tue 1 Dec holidays.
    expect(nextWorkingDay('2026-11-27', [0, 6], ['2026-11-30', '2026-12-01'])).toBe('2026-12-02');
  });
  it('is null when every weekday is closed', () => {
    expect(nextWorkingDay('2026-11-27', [0, 1, 2, 3, 4, 5, 6], [])).toBeNull();
  });
  it('isClosedDay by weekday and by holiday', () => {
    expect(isClosedDay('2026-11-29', [0], [])).toBe(true);
    expect(isClosedDay('2026-11-28', [0], [])).toBe(false);
    expect(isClosedDay('2026-12-25', [], ['2026-12-25'])).toBe(true);
  });
});
