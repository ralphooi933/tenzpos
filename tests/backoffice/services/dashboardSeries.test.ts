import { describe, expect, it } from 'vitest';
import { grainOf, loadSeries, seriesSlots } from '../../../src/backoffice/services/dashboardSeries';
import type { BoDeps } from '../../../src/backoffice/deps';

describe('dashboardSeries', () => {
  it('draws item and category views by hour for one day and by day otherwise', () => {
    const one = { from: '2026-12-03', to: '2026-12-03' };
    const many = { from: '2026-12-01', to: '2026-12-03' };
    expect(grainOf('item', one)).toBe('hour');
    expect(grainOf('category', many)).toBe('day');
    expect(grainOf('dow', one)).toBe('dow');
    expect(grainOf('day', one)).toBe('day');
  });

  it('fills every slot: 24 hours, Monday to Sunday, each date', () => {
    const range = { from: '2026-12-01', to: '2026-12-03' };
    const rows = new Map([['2', { sen: 500, qty: 2, bills: 1 }], ['9', { sen: 100, qty: 1, bills: 1 }]]);
    const hours = seriesSlots('hour', range, rows);
    expect(hours).toHaveLength(24);
    expect(hours[9]).toMatchObject({ label: '9AM', full: '09:00–09:59', sen: 100 });
    const dow = seriesSlots('dow', range, rows);
    expect(dow.map((d) => d.label)).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    expect(dow[1]).toMatchObject({ full: 'Tuesday', sen: 500 });
    const days = seriesSlots('day', range, new Map([['2026-12-02', { sen: 7, qty: 1, bills: 1 }]]));
    expect(days.map((d) => d.label)).toEqual(['01/12', '02/12', '03/12']);
    expect(days[1]!.sen).toBe(7);
    expect(days[0]!.sen).toBe(0);
  });

  it('passes the view to bo_sales_series and reads its rows', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const deps = {
      gw: { rpc: async (_n: string, a: Record<string, unknown>) => (calls.push(a), [{ key: '9', bills: 1, sen: 450, qty: 2 }, { key: 'x', sen: 'bad' }]) },
    } as unknown as BoDeps;
    const m = await loadSeries(deps, { from: '2026-12-03', to: '2026-12-03' }, { from: '09:00', to: '12:00' }, { group: 'hour', itemId: 'v1' });
    expect(calls[0]).toEqual({
      p_from: '2026-12-03', p_to: '2026-12-03', p_time_from: '09:00', p_time_to: '12:00', p_group: 'hour', p_item_id: 'v1', p_category_id: null,
    });
    expect(m.get('9')).toEqual({ sen: 450, qty: 2, bills: 1 });
    expect(m.get('x')).toEqual({ sen: 0, qty: 0, bills: 0 });
  });
});
