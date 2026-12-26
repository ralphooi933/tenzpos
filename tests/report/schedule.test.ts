import { describe, expect, it } from 'vitest';
import { catchUpPlan, planRun } from '../../supabase/functions/_shared/report/schedule.ts';

describe('planRun', () => {
  it('is not due one minute before the send time (MYT)', () => {
    expect(planRun(new Date('2026-11-27T13:29:00Z'), '21:30')).toEqual({
      today: '2026-11-27', yesterday: '2026-11-26', todayDue: false,
    });
  });

  it('is due from the send time on', () => {
    expect(planRun(new Date('2026-11-27T13:30:00Z'), '21:30').todayDue).toBe(true);
    expect(planRun(new Date('2026-11-27T15:59:59Z'), '21:30').todayDue).toBe(true);
  });

  it('takes the date from Malaysia time, not UTC', () => {
    // 16:00Z is 00:00 MYT on the 28th.
    expect(planRun(new Date('2026-11-27T16:00:00Z'), '21:30')).toEqual({
      today: '2026-11-28', yesterday: '2026-11-27', todayDue: false,
    });
    expect(planRun(new Date('2026-11-27T15:59:59Z'), '21:30').today).toBe('2026-11-27');
  });

  it('rolls yesterday across a month and a year end', () => {
    expect(planRun(new Date('2026-11-30T16:05:00Z'), '21:30').yesterday).toBe('2026-11-30');
    expect(planRun(new Date('2026-12-31T16:05:00Z'), '21:30')).toMatchObject({ today: '2027-01-01', yesterday: '2026-12-31' });
    expect(planRun(new Date('2027-03-01T00:00:00Z'), '00:00')).toMatchObject({ today: '2027-03-01', yesterday: '2027-02-28', todayDue: true });
  });

  it('rejects a malformed send time', () => {
    for (const bad of ['24:00', '9:5', '21:60', '', '21-30', '2130', '21:30:00']) {
      expect(() => planRun(new Date('2026-11-27T13:30:00Z'), bad), bad).toThrow();
    }
  });
});

describe('catchUpPlan', () => {
  const dates = (iso: string, sendTime = '21:30') => catchUpPlan(new Date(iso), sendTime).map((p) => p.date);

  it('lists the last 7 MYT days, oldest first, with today only once its send time has come', () => {
    expect(dates('2026-11-27T13:29:00Z')).toEqual(['2026-11-21', '2026-11-22', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26']);
    expect(dates('2026-11-27T13:30:00Z')).toEqual([
      '2026-11-21', '2026-11-22', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27',
    ]);
  });

  it('a 23:50 send time makes the day due at 23:50, so the 00:00 run still has it', () => {
    expect(dates('2026-11-27T15:49:00Z', '23:50')).not.toContain('2026-11-27'); // 23:49 MYT
    expect(dates('2026-11-27T16:00:00Z', '23:50')).toContain('2026-11-27'); // 00:00 MYT on the 28th
    expect(dates('2026-11-27T16:00:00Z', '23:50')).not.toContain('2026-11-28');
  });

  it('never reaches back past 7 days', () => {
    expect(dates('2026-11-27T13:31:00Z')).not.toContain('2026-11-20');
  });

  it('re-checks today, and yesterday only until 06:00 MYT', () => {
    const at = (iso: string) => catchUpPlan(new Date(iso), '21:30').filter((p) => p.recheck).map((p) => p.date);
    expect(at('2026-11-27T13:31:00Z')).toEqual(['2026-11-27']);
    expect(at('2026-11-27T21:59:00Z')).toEqual(['2026-11-27']); // 05:59 MYT on the 28th: yesterday still open, today not due
    expect(at('2026-11-27T22:00:00Z')).toEqual([]); // 06:00 MYT: yesterday is closed for updates
  });

  it('rejects a malformed send time', () => {
    expect(() => catchUpPlan(new Date('2026-11-27T13:31:00Z'), '24:00')).toThrow(RangeError);
  });
});
