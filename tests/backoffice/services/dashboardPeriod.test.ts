import { describe, expect, it } from 'vitest';
import {
  endOptions, fileDate, previousPeriod, rangeDays, rangeLabel, rangeProblem, resolvePreset, startOptions, timeLabel, windowLabel, windowProblem,
} from '../../../src/backoffice/services/dashboardPeriod';

// 2026-12-03 is a Thursday.
const TODAY = '2026-12-03';

describe('period presets', () => {
  it.each([
    ['today', '2026-12-03', '2026-12-03'],
    ['yesterday', '2026-12-02', '2026-12-02'],
    ['thisWeek', '2026-11-30', '2026-12-03'],
    ['lastWeek', '2026-11-23', '2026-11-29'],
    ['last7', '2026-11-27', '2026-12-03'],
    ['thisMonth', '2026-12-01', '2026-12-03'],
    ['lastMonth', '2026-11-01', '2026-11-30'],
    ['last30', '2006-01-01'.replace('2006-01-01', '2026-11-04'), '2026-12-03'],
  ] as const)('%s', (id, from, to) => {
    expect(resolvePreset(id, TODAY)).toEqual({ from, to });
  });

  it('this week on a Sunday starts the Monday before, and last month crosses the year', () => {
    expect(resolvePreset('thisWeek', '2026-12-06')).toEqual({ from: '2026-11-30', to: '2026-12-06' });
    expect(resolvePreset('lastMonth', '2027-01-15')).toEqual({ from: '2026-12-01', to: '2026-12-31' });
  });

  it('custom returns the given range', () => {
    expect(resolvePreset('custom', TODAY, { from: '2026-01-05', to: '2026-01-09' })).toEqual({ from: '2026-01-05', to: '2026-01-09' });
  });
});

describe('comparison period', () => {
  it('is the same length ending the day before', () => {
    expect(previousPeriod({ from: TODAY, to: TODAY })).toEqual({ from: '2026-12-02', to: '2026-12-02' });
    expect(previousPeriod({ from: '2026-11-27', to: '2026-12-03' })).toEqual({ from: '2026-11-20', to: '2026-11-26' });
    expect(previousPeriod({ from: '2026-03-01', to: '2026-03-31' })).toEqual({ from: '2026-01-29', to: '2026-02-28' });
    expect(rangeDays(previousPeriod({ from: '2026-03-01', to: '2026-03-31' }))).toBe(31);
  });
});

describe('labels and validation', () => {
  it('labels ranges, times and file dates', () => {
    expect(rangeLabel({ from: TODAY, to: TODAY })).toBe('03 Dec – 03 Dec 2026');
    expect(rangeLabel({ from: '2026-12-02', to: '2026-12-02' })).toBe('02 Dec – 02 Dec 2026');
    expect(rangeLabel({ from: '2026-12-28', to: '2027-01-03' })).toBe('28 Dec 2026 – 03 Jan 2027');
    expect(windowLabel({ from: '00:00', to: '23:59' })).toBe('12:00AM–11:59PM');
    expect(timeLabel('13:15')).toBe('1:15PM');
    expect(fileDate('2026-12-03')).toBe('03-12-2026');
  });

  it('steps start times and end times by 15 minutes', () => {
    expect(startOptions()).toHaveLength(96);
    expect(startOptions().slice(0, 3)).toEqual(['00:00', '00:15', '00:30']);
    expect(endOptions()[0]).toBe('00:14');
    expect(endOptions().at(-1)).toBe('23:59');
  });

  it('rejects bad ranges and windows', () => {
    expect(rangeProblem({ from: TODAY, to: TODAY })).toBeNull();
    expect(rangeProblem({ from: '', to: TODAY })).toMatch(/both dates/);
    expect(rangeProblem({ from: TODAY, to: '2026-12-01' })).toMatch(/before/);
    expect(rangeProblem({ from: '2025-01-01', to: '2026-12-03' })).toMatch(/at most 366/);
    expect(windowProblem({ from: '12:00', to: '11:59' })).toMatch(/before/);
    expect(windowProblem({ from: '09:00', to: '12:59' })).toBeNull();
  });
});
