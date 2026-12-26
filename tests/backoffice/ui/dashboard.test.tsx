import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Dashboard } from '../../../src/backoffice/ui/screens/Dashboard';
import { SeriesChart, axisRM, niceScale } from '../../../src/backoffice/ui/components/SeriesChart';
import { ROUTES } from '../../../src/backoffice/ui/routes';
import { loadCatalog } from '../../../src/backoffice/services/catalog';
import type { BoDeps } from '../../../src/backoffice/deps';
import { addUser, sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';
import { resetFixtureSeq, seedSale } from '../reportFixtures';

const pdf = vi.hoisted(() => ({ made: 0 }));
vi.mock('jspdf', () => ({
  jsPDF: class {
    setFontSize() {}
    text() {}
    addPage() {}
    output() {
      pdf.made += 1;
      return new Uint8Array([37, 80, 68, 70]).buffer;
    }
  },
}));
vi.mock('jspdf-autotable', () => ({ autoTable: () => undefined }));

afterEach(cleanup);

const PANELS = ['Sales trend', 'Top items', 'Payment methods', 'Upcoming pickups', 'Profit', 'Low stock', 'Latest shift', 'Needs attention', 'Tablets'];
const panel = (name: string) => screen.getByRole('region', { name });
const value = (scope: HTMLElement, label: string) => within(scope).getByText(label).nextElementSibling?.textContent;
const card = (name: string) => screen.getByRole('article', { name });
const kpi = (name: string) => within(card(name)).getByTestId(/^value-/).textContent;

describe('niceScale and axisRM', () => {
  it('gives round tops and steps', () => {
    expect(niceScale(1350)).toMatchObject({ top: 1500, step: 500 });
    expect(niceScale(0).ticks).toEqual([0, 100, 200, 300, 400]);
    expect(niceScale(Number.NaN).top).toBe(400);
    expect(niceScale(98000).ticks.at(-1)).toBeGreaterThanOrEqual(98000);
    expect(axisRM(150000)).toBe('1,500');
    expect(axisRM(250)).toBe('2.50');
  });
});

describe('SeriesChart', () => {
  const points = [
    { label: '01/12', full: '01/12/2026', value: 900, prev: 500 },
    { label: '02/12', full: '02/12/2026', value: 1350, prev: 1000 },
    { label: '03/12', full: '03/12/2026', value: 0, prev: 250 },
  ];

  it('labels both axes, summarises itself and offers the numbers as a table', () => {
    const { container } = render(<SeriesChart points={points} kind="line" title="Bill nett by day" currentName="This period" previousName="Previous period" />);
    const group = screen.getByRole('group');
    expect(group.getAttribute('aria-label')).toMatch(/Bill nett by day\. Total RM 22\.50, highest RM 13\.50 at 02\/12\/2026/);
    const text = container.querySelector('svg')!.textContent!;
    for (const t of ['01/12', '02/12', '03/12', '0', '5', '10', '15', 'RM']) expect(text).toContain(t);
    expect(container.querySelectorAll('path[stroke-dasharray]')).toHaveLength(1);
    const table = screen.getByRole('table');
    expect(within(table).getAllByRole('row')).toHaveLength(4);
    expect(within(table).getByText('RM 13.50')).toBeTruthy();
    expect(screen.getAllByText('Previous period').length).toBeGreaterThan(0);
  });

  it('shows exact values in a tooltip from the arrow keys and hides it on Escape', () => {
    render(<SeriesChart points={points} kind="bars" title="t" currentName="This period" previousName="Previous period" />);
    const group = screen.getByRole('group');
    fireEvent.keyDown(group, { key: 'ArrowRight' });
    fireEvent.keyDown(group, { key: 'ArrowRight' });
    const tip = screen.getByTestId('chart-tooltip');
    expect(tip.textContent).toContain('02/12/2026');
    expect(tip.textContent).toContain('This period: RM 13.50');
    expect(tip.textContent).toContain('Previous period: RM 10.00');
    fireEvent.keyDown(group, { key: 'Escape' });
    expect(screen.queryByTestId('chart-tooltip')).toBeNull();
  });

  it('draws with no comparison, no points or all zeros, without NaN', () => {
    const { container, rerender } = render(<SeriesChart points={points.map(({ prev: _p, ...rest }) => rest)} kind="line" title="t" currentName="Now" />);
    expect(container.querySelectorAll('path[stroke-dasharray]')).toHaveLength(0);
    rerender(<SeriesChart points={[]} kind="bars" title="t" currentName="Now" />);
    expect(container.innerHTML).not.toMatch(/NaN|undefined/);
    rerender(<SeriesChart points={[{ label: 'a', full: 'a', value: 0 }]} kind="line" title="t" currentName="Now" />);
    expect(container.innerHTML).not.toMatch(/NaN|undefined/);
  });
});

describe('Dashboard screen', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    resetFixtureSeq();
    deps = (await bootOwner(db)).deps;
    await db.exec(`
      insert into categories (id, name) values ('c1', 'Bread');
      insert into items (id, name, category_id) values ('i1', 'Loaf', 'c1');
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold)
        values ('v1', 'L-1', 'i1', 'c1', 'Whole', 450, 200, 3);
    `);
  });

  it('is the landing route', () => {
    expect(ROUTES[0]).toMatchObject({ path: '/dashboard', label: 'Dashboard', element: Dashboard });
  });

  it('shows a calm empty state in every panel when there is no data', async () => {
    await db.exec(`delete from variants`); // a variant with no stock and a level above zero is, rightly, low
    const { container } = renderBo(<Dashboard />, deps);
    await screen.findByRole('region', { name: 'Sales trend' });
    for (const name of PANELS) expect(panel(name)).toBeTruthy();
    expect(await within(panel('Sales trend')).findByText('No sales in this period.')).toBeTruthy();
    expect(within(panel('Top items')).getByText('No sales in this period.')).toBeTruthy();
    expect(within(panel('Payment methods')).getByText('No sales in this period.')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Sales by hour' })).toBeNull();
    expect(within(panel('Upcoming pickups')).getByText(/No pick-ups/)).toBeTruthy();
    expect(kpi('Bill count')).toBe('0');
    expect(kpi('Bill nett')).toBe('RM 0.00');
    expect(kpi('Average bill')).toBe('RM 0.00');
    expect(within(panel('Low stock')).getByText(/Nothing is running low/)).toBeTruthy();
    expect(within(panel('Latest shift')).getByText('No shift yet.')).toBeTruthy();
    expect(within(panel('Needs attention')).getByText('Nothing needs your attention.')).toBeTruthy();
    expect(within(panel('Tablets')).getByText(/No tablets/)).toBeTruthy();
    expect(value(panel('Profit'), 'Today')).toBe('RM 0.00');
    expect(container.textContent).not.toMatch(/NaN|undefined|null/);
  });

  describe('with a day of trading', () => {
    beforeEach(async () => {
      // 12:00 MYT on 25 November.
      await seedSale(db, { id: 'a', at: '2026-11-25T04:00:00Z', method: 'cash', lines: [{ qty: 2, netSen: 900, costSen: 200, itemName: 'Loaf', variantName: 'Whole' }] });
      await seedSale(db, { id: 'b', at: '2026-11-25T04:30:00Z', method: 'card', lines: [{ qty: 1, netSen: 450, costSen: 200, itemName: 'Loaf', variantName: 'Whole' }] });
      await seedSale(db, { id: 'c', at: '2026-11-23T04:00:00Z', method: 'tng', lines: [{ netSen: 450, itemName: 'Loaf', variantName: 'Whole' }] });
      await db.exec(`
        insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id)
          values ('m1', 'T1', 'v1', 'supplier_in', 5, now(), 'x');
        insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen, closed_at, closed_by, counted_cash_sen, expected_cash_sen)
          values ('sh1', 'T1', '2026-11-24T00:00:00Z', 'x', 10000, '2026-11-24T10:00:00Z', 'x', 15800, 16000);
        insert into owner_flags (kind, device_id, record_id, detail) values ('auto_closed_shift', 'T1', 'sh1', '{}');
        insert into preorders (id, device_id, customer_name, phone, pickup_at, status, lines, sale_id, version, created_at, updated_at, staff_id)
          values ('p1', 'T1', 'Aisyah', '0', '2026-11-26T03:00:00Z', 'open',
                  '[{"variant_id":"v1","qty":3,"item_name":"Loaf","variant_name":"Whole"}]', 's1', 1, now(), now(), 'x');
      `);
      await addUser(db, 'device', 'T1');
      await addUser(db, 'device', 'T2');
      await db.query(`insert into device_status values ('T2', '2026-11-25T01:55:00Z', 0, 0, null)`);
    });

    it('shows the toolbar chips: outlet, date range, comparison and time window', async () => {
      renderBo(<Dashboard />, deps);
      await screen.findByRole('region', { name: 'Sales trend' });
      expect(screen.getByTestId('outlet-chip').textContent).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Date range' }).textContent).toContain('25 Nov – 25 Nov 2026');
      expect(screen.getByTestId('compare-chip').textContent).toContain('Compared to previous period: 24 Nov – 24 Nov 2026');
      expect(screen.getByRole('button', { name: 'Time of day' }).textContent).toContain('12:00AM–11:59PM');
    });

    it('shows the nine figures for today, with the change on yesterday', async () => {
      renderBo(<Dashboard />, deps);
      await waitFor(() => expect(kpi('Bill count')).toBe('2'));
      expect(kpi('Bill nett')).toBe('RM 13.50');
      expect(kpi('Item count')).toBe('3');
      expect(kpi('Discount')).toBe('RM 0.00');
      expect(kpi('SST')).toBe('RM 0.00');
      expect(kpi('Average bill')).toBe('RM 6.75');
      expect(kpi('Void bill count')).toBe('0');
      expect(kpi('Refunds')).toBe('RM 0.00');
      expect(kpi('Unpaid pre-orders')).toBe('0');
      // Nothing was sold yesterday, so there is no percentage to give.
      expect(within(card('Bill nett')).getByText('New, nothing before')).toBeTruthy();
    });

    it('follows a chosen preset, and the comparison moves with it', async () => {
      const user = userEvent.setup();
      renderBo(<Dashboard />, deps);
      await waitFor(() => expect(kpi('Bill count')).toBe('2'));
      await user.click(screen.getByRole('button', { name: 'Date range' }));
      await user.click(within(screen.getByRole('dialog', { name: 'Date range' })).getByRole('button', { name: 'Last 7 days' }));
      await waitFor(() => expect(kpi('Bill count')).toBe('3'));
      expect(kpi('Bill nett')).toBe('RM 18.00');
      expect(screen.getByRole('button', { name: 'Date range' }).textContent).toContain('19 Nov – 25 Nov 2026');
      expect(screen.getByTestId('compare-chip').textContent).toContain('12 Nov – 18 Nov 2026');
    });

    it('turns the comparison off and on', async () => {
      const user = userEvent.setup();
      renderBo(<Dashboard />, deps);
      await waitFor(() => expect(kpi('Bill count')).toBe('2'));
      await user.click(screen.getByRole('button', { name: 'Turn off comparison' }));
      await waitFor(() => expect(screen.queryByTestId('compare-chip')).toBeNull());
      expect(within(card('Bill nett')).queryByText('New, nothing before')).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Compare to previous period' }));
      await screen.findByTestId('compare-chip');
    });

    it('counts only the sales inside the time-of-day window', async () => {
      const user = userEvent.setup();
      renderBo(<Dashboard />, deps);
      await waitFor(() => expect(kpi('Bill count')).toBe('2'));
      await user.click(screen.getByRole('button', { name: 'Time of day' }));
      await user.selectOptions(screen.getByRole('combobox', { name: 'Start time' }), '12:30');
      await waitFor(() => expect(kpi('Bill count')).toBe('1'));
      expect(kpi('Bill nett')).toBe('RM 4.50');
      expect(screen.getByRole('button', { name: 'Time of day' }).textContent).toContain('12:30PM–11:59PM');
      await user.selectOptions(screen.getByRole('combobox', { name: 'Start time' }), '13:00');
      await waitFor(() => expect(kpi('Bill count')).toBe('0'));
    });

    it('opens a summary with the breakdown of a figure', async () => {
      const user = userEvent.setup();
      renderBo(<Dashboard />, deps);
      await waitFor(() => expect(kpi('Item count')).toBe('3'));
      await user.click(within(card('Item count')).getByRole('button', { name: 'Item count menu' }));
      await user.click(screen.getByRole('menuitem', { name: 'View summary' }));
      const dialog = screen.getByRole('dialog', { name: 'Item count summary' });
      expect(within(dialog).getByRole('region', { name: 'By hour' })).toBeTruthy();
      expect(within(dialog).getByRole('region', { name: 'By payment method' })).toBeTruthy();
      expect(within(within(dialog).getByRole('region', { name: 'By item' })).getByText('Loaf Whole')).toBeTruthy();
      expect(within(dialog).getByRole('region', { name: 'By category' })).toBeTruthy();
      await user.click(within(dialog).getByRole('button', { name: 'Close summary' }));
      expect(screen.queryByRole('dialog', { name: 'Item count summary' })).toBeNull();
    });

    it('downloads one figure as Excel or PDF, and all of them from the page menu', async () => {
      const user = userEvent.setup();
      const saved: string[] = [];
      renderBo(<Dashboard download={(name) => void saved.push(name)} />, deps);
      await waitFor(() => expect(kpi('Bill nett')).toBe('RM 13.50'));
      await user.click(within(card('Bill nett')).getByRole('button', { name: 'Bill nett menu' }));
      await user.click(screen.getByRole('menuitem', { name: 'Download Excel' }));
      await waitFor(() => expect(saved).toContain('bill-nett_25-11-2026_25-11-2026.xlsx'));
      await user.click(within(card('Bill nett')).getByRole('button', { name: 'Bill nett menu' }));
      await user.click(screen.getByRole('menuitem', { name: 'Download PDF' }));
      await waitFor(() => expect(saved).toContain('bill-nett_25-11-2026_25-11-2026.pdf'));
      await user.click(screen.getByRole('button', { name: 'Dashboard menu' }));
      await user.click(screen.getByRole('menuitem', { name: 'Download all (Excel)' }));
      await waitFor(() => expect(saved).toContain('dashboard_25-11-2026_25-11-2026.xlsx'));
      await user.click(screen.getByRole('button', { name: 'Dashboard menu' }));
      await user.click(screen.getByRole('menuitem', { name: 'Download all (PDF)' }));
      await waitFor(() => expect(saved).toContain('dashboard_25-11-2026_25-11-2026.pdf'));
      expect(pdf.made).toBe(2);
    });

    const chartLabel = (trend: HTMLElement) => within(trend).getByRole('group', { name: /Use the arrow keys/ }).getAttribute('aria-label');

    it('draws the trend by hour for one day, with a labelled axis and a previous-period line', async () => {
      renderBo(<Dashboard />, deps);
      const trend = await screen.findByRole('region', { name: 'Sales trend' });
      await waitFor(() => expect(chartLabel(trend)).toMatch(/Bill nett by hour\. Total RM 13\.50/));
      expect((within(trend).getByLabelText('Show') as HTMLSelectElement).value).toBe('hour');
      expect(within(trend).getAllByText('Previous period').length).toBeGreaterThan(0);
      expect(within(trend).getAllByRole('row').length).toBe(25);
      expect(screen.queryByRole('region', { name: 'Sales by hour' })).toBeNull();
    });

    it('defaults to by day over several days, and shows the other views of the same period', async () => {
      const user = userEvent.setup();
      renderBo(<Dashboard />, deps);
      await waitFor(() => expect(kpi('Bill count')).toBe('2'));
      await user.click(screen.getByRole('button', { name: 'Date range' }));
      await user.click(within(screen.getByRole('dialog', { name: 'Date range' })).getByRole('button', { name: 'Last 7 days' }));
      await waitFor(() => expect(kpi('Bill count')).toBe('3'));
      const trend = panel('Sales trend');
      expect((within(trend).getByLabelText('Show') as HTMLSelectElement).value).toBe('day');
      await waitFor(() => expect(chartLabel(trend)).toMatch(/Bill nett by day\. Total RM 18\.00/));
      expect(within(trend).getByRole('row', { name: /25\/11\/2026/ })).toBeTruthy();
      await user.selectOptions(within(trend).getByLabelText('Show'), 'dow');
      await waitFor(() => expect(chartLabel(trend)).toMatch(/Bill nett by day of week\. Total RM 18\.00/));
      expect(within(trend).getAllByRole('row').length).toBe(8);
      await user.selectOptions(within(trend).getByLabelText('Show'), 'hour');
      await waitFor(() => expect(chartLabel(trend)).toMatch(/Bill nett by hour\. Total RM 18\.00/));
      await user.click(within(trend).getByRole('button', { name: 'Bills' }));
      await waitFor(() => expect(chartLabel(trend)).toMatch(/Bills by hour\. Total 3/));
    });

    it('shows one item or one category, in RM or quantity, with a search to pick it', async () => {
      const user = userEvent.setup();
      renderBo(<Dashboard />, deps);
      await waitFor(() => expect(kpi('Bill count')).toBe('2'));
      const trend = panel('Sales trend');
      await user.selectOptions(within(trend).getByLabelText('Show'), 'item');
      await waitFor(() => expect(chartLabel(trend)).toMatch(/Loaf Whole sales \(RM\) by hour\. Total RM 13\.50/));
      await user.click(within(trend).getByRole('button', { name: 'Quantity' }));
      await waitFor(() => expect(chartLabel(trend)).toMatch(/Loaf Whole quantity by hour\. Total 3/));
      await user.click(within(trend).getByRole('combobox', { name: 'Item' }));
      await user.type(within(trend).getByRole('combobox', { name: 'Item' }), 'zzz');
      expect(within(trend).getByText('Nothing matches.')).toBeTruthy();
      await user.clear(within(trend).getByRole('combobox', { name: 'Item' }));
      await user.type(within(trend).getByRole('combobox', { name: 'Item' }), 'loaf');
      await user.click(within(trend).getByRole('option', { name: 'Loaf Whole' }));
      await user.selectOptions(within(trend).getByLabelText('Show'), 'category');
      await waitFor(() => expect(chartLabel(trend)).toMatch(/Bread quantity by hour\. Total 3/));
    });

    it('offers every active item and category, and states the basis of the figures', async () => {
      const user = userEvent.setup();
      renderBo(<Dashboard />, deps);
      const trend = await screen.findByRole('region', { name: 'Sales trend' });
      expect(within(trend).getByText('Bill nett (incl. SST, after discounts, voids excluded)')).toBeTruthy();
      await user.selectOptions(within(trend).getByLabelText('Show'), 'item');
      expect(within(trend).getByText('Item sales (after discounts, before SST)')).toBeTruthy();
      await user.click(within(trend).getByRole('combobox', { name: 'Item' }));
      const n = (await within(within(trend).getByRole('listbox')).findAllByRole('option')).length;
      const { variants } = await loadCatalog(deps);
      expect(n).toBe(variants.filter((v) => v.active).length);
    });

    it('disables the download items when the trend could not load', async () => {
      const user = userEvent.setup();
      const rpc = deps.gw.rpc.bind(deps.gw);
      const flaky: BoDeps = {
        ...deps,
        gw: { ...deps.gw, rpc: ((fn: string, args: never) => (fn === 'bo_sales_series' ? Promise.reject(new Error('offline')) : rpc(fn, args))) as typeof deps.gw.rpc },
      };
      renderBo(<Dashboard />, flaky);
      const trend = await screen.findByRole('region', { name: 'Sales trend' });
      await within(trend).findByText(/The chart could not load/);
      await user.click(within(trend).getByRole('button', { name: 'Sales trend menu' }));
      const item = screen.getByRole('menuitem', { name: 'Download Excel' });
      expect(item).toBeDisabled();
      expect(item).toHaveAttribute('title');
    });

    it('downloads the view on screen from the card menu', async () => {
      const user = userEvent.setup();
      const saved: string[] = [];
      renderBo(<Dashboard download={(name) => void saved.push(name)} />, deps);
      const trend = await screen.findByRole('region', { name: 'Sales trend' });
      await waitFor(() => expect(chartLabel(trend)).toMatch(/Total RM 13\.50/));
      await user.selectOptions(within(trend).getByLabelText('Show'), 'dow');
      await waitFor(() => expect(chartLabel(trend)).toMatch(/by day of week/));
      await user.click(within(trend).getByRole('button', { name: 'Sales trend menu' }));
      await user.click(screen.getByRole('menuitem', { name: 'Download Excel' }));
      await waitFor(() => expect(saved).toEqual(['sales-trend-dow_25-11-2026_25-11-2026.xlsx']), { timeout: 8000 });
    });

    it('lists top items with sales, payment shares and the pick-ups with their items', async () => {
      renderBo(<Dashboard />, deps);
      const top = await screen.findByRole('region', { name: 'Top items' });
      await within(top).findByText('Loaf Whole');
      expect(within(top).getByText('3 sold')).toBeTruthy();
      const methods = panel('Payment methods');
      expect(within(methods).getByText('Cash')).toBeTruthy();
      expect(within(methods).getByText('66.7%')).toBeTruthy();
      const pickups = panel('Upcoming pickups');
      expect(within(pickups).getByText('Aisyah')).toBeTruthy();
      const day = within(pickups).getByTestId('pickup-day-2026-11-26');
      expect(within(day).getByRole('heading', { name: 'Tomorrow · Thursday, 26/11/2026' })).toBeTruthy();
      const order = within(day).getByText('Aisyah').parentElement!;
      expect(within(order).getByText('Open')).toBeTruthy();
      expect(within(order).getByText('Paid')).toBeTruthy();
      expect(within(pickups).getByText(/26\/11\/2026 11:00/)).toBeTruthy();
      expect(within(pickups).getAllByText(/3× Loaf \(Whole\)/).length).toBe(2);
      expect(within(pickups).getByTestId('day-total-2026-11-26').textContent).toBe('To bake: 3× Loaf (Whole)');
      expect(within(pickups).getByRole('link', { name: 'Open pre-orders' }).getAttribute('href')).toBe('#/preorders');
    });

    it('lists low stock', async () => {
      renderBo(<Dashboard />, deps);
      await screen.findByRole('region', { name: 'Low stock' });
      const low = panel('Low stock');
      expect(within(low).getByText(/Loaf — Whole/)).toBeTruthy();
      expect(within(low).getByText(/2 available/)).toBeTruthy();
    });

    it('shows profit for today, the week and the month, without wastage in it', async () => {
      renderBo(<Dashboard />, deps);
      const profit = await screen.findByRole('region', { name: 'Profit' });
      await waitFor(() => expect(value(profit, 'Today')).toBe('RM 7.50'));
      expect(value(profit, 'This week')).toBe('RM 10.00');
      expect(value(profit, 'This month')).toBe('RM 10.00');
      expect(within(profit).getByText(/wastage/i)).toBeTruthy();
    });

    it('shows the latest shift: expected against counted', async () => {
      renderBo(<Dashboard />, deps);
      const shift = await screen.findByRole('region', { name: 'Latest shift' });
      await within(shift).findByText('RM 160.00');
      expect(value(shift, 'Expected')).toBe('RM 160.00');
      expect(value(shift, 'Counted')).toBe('RM 158.00');
      expect(within(shift).getByText('Short by RM 2.00')).toBeTruthy();
    });

    it('shows a flag in words and resolves it', async () => {
      const user = userEvent.setup();
      renderBo(<Dashboard />, deps);
      const flags = await screen.findByRole('region', { name: 'Needs attention' });
      await within(flags).findByText(/Shift sh1 on tablet T1 was closed automatically/);
      await user.click(within(flags).getByRole('button', { name: /Resolve/ }));
      await within(flags).findByText('Nothing needs your attention.');
      const rows = await db.query<{ resolved_at: string | null }>(`select resolved_at from owner_flags`);
      expect(rows.rows[0]!.resolved_at).not.toBeNull();
    });

    it('says when each tablet last synced, and "Never reported" for one that has not', async () => {
      renderBo(<Dashboard />, deps);
      const tablets = await screen.findByRole('region', { name: 'Tablets' });
      await within(tablets).findByText('Never reported');
      expect(within(tablets).getByText('Synced 5 min ago, nothing waiting')).toBeTruthy();
      expect(within(tablets).getByText('T1')).toBeTruthy();
      expect(within(tablets).getByText('T2')).toBeTruthy();
    });

    it('never prints NaN, undefined or null', async () => {
      const { container } = renderBo(<Dashboard />, deps);
      await screen.findByText('Aisyah');
      await waitFor(() => expect(kpi('Bill count')).toBe('2'));
      expect(container.textContent).not.toMatch(/NaN|undefined|null/);
    });
  });

  it('lists negative stock apart from low stock', async () => {
    await db.exec(`insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id) values ('m1', 'T1', 'v1', 'sale', -2, now(), 'x')`);
    renderBo(<Dashboard />, deps);
    const low = await screen.findByRole('region', { name: 'Low stock' });
    await within(low).findByText(/Below zero/);
    expect(within(low).getByText(/-2 on hand/)).toBeTruthy();
  });

  it('says so when the dashboard cannot load, and offers a retry', async () => {
    const broken: BoDeps = { ...deps, gw: { ...deps.gw, rpc: () => Promise.reject(new Error('offline')) } };
    renderBo(<Dashboard />, broken);
    expect((await screen.findAllByRole('alert')).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: 'Try again' }).length).toBeGreaterThan(0);
  });
});
