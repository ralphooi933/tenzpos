import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Reports } from '../../../src/backoffice/ui/screens/Reports';
import { NAV, ROUTES } from '../../../src/backoffice/ui/routes';
import type { BoDeps } from '../../../src/backoffice/deps';
import { loadExcelJs } from '../../../src/backoffice/services/exportData';
import { loadReport, REPORTS, reportCsv } from '../../../src/backoffice/services/reportLibrary';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';
import { resetFixtureSeq, seedSale } from '../reportFixtures';

afterEach(cleanup);

const def = (id: string) => REPORTS.find((r) => r.id === id)!;
const week = { from: '2026-11-19', to: '2026-11-25' };

describe('report library screen', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    resetFixtureSeq();
    await seedSale(db, { id: 's1', at: '2026-11-24T04:00:00Z', lines: [{ itemName: '=Cake', variantId: 'v-cake', netSen: 1200, costSen: 400 }] });
    await seedSale(db, { id: 's2', at: '2026-11-23T04:00:00Z', lines: [{ netSen: 500, costSen: 200 }] });
    // The period before: only the loaf sold.
    await seedSale(db, { id: 's3', at: '2026-11-17T04:00:00Z', lines: [{ netSen: 1000, costSen: 400 }] });
  });

  it('is a reports-gated read route, and every listed report exists on the server', async () => {
    expect(ROUTES.find((r) => r.path === '/reports')).toMatchObject({ permission: 'reports' });
    expect(ROUTES.find((r) => r.path === '/reports')!.writes).toBeFalsy();
    expect(JSON.stringify(NAV)).toContain('/reports');
    for (const r of REPORTS) await expect(loadReport(deps, r, week, { compare: true })).resolves.toBeTruthy();
  });

  it('totals, compares with the period before, and keeps what only sold before', async () => {
    const r = await loadReport(deps, def('sales_by_item'), week, { compare: true });
    expect(r.rows.map((x) => [x.item, x.netSen, x.netSen__prev, x.netSen__change])).toEqual([
      ['=Cake', 1200, 0, null],
      ['Loaf', 500, 1000, -50],
    ]);
    expect(r.totals).toMatchObject({ netSen: 1700, netSen__prev: 1000, netSen__change: 70 });
    const days = await loadReport(deps, def('sales_summary'), week, { compare: true });
    // 17 November lines up with 24 November, a week later.
    expect(days.rows.map((x) => [x.date, x.netSen, x.netSen__prev])).toEqual([['2026-11-23', 500, 0], ['2026-11-24', 1200, 1000]]);
    expect(days.totals).toMatchObject({ bills: 2, netSen: 1700, profitSen: 1100, avgBillSen: 850 });
    const profit = await loadReport(deps, def('profit'), week);
    expect(profit.totals).toMatchObject({ netSen: 1700, costSen: 600, profitSen: 1100, marginPct: 64.7 });
    await expect(loadReport(deps, def('tax'), { from: '2025-01-01', to: '2026-11-25' })).rejects.toThrow('at most 366 days');
  });

  it('shows the weight of weighed items', async () => {
    await db.query(`update sale_lines set weight_g = 1250, sold_by = 'kg', rate_sen = 400 where sale_id = 's2'`);
    const r = await loadReport(deps, def('sales_by_item'), week);
    expect(r.rows.find((x) => x.item === 'Loaf')).toMatchObject({ qty: 1, weightKg: 1.25 });
    expect(r.totals).toMatchObject({ weightKg: 1.25 });
  });

  it('writes CSV and marks a capped list', async () => {
    const r = await loadReport(deps, def('sales_by_item'), week);
    const csv = reportCsv(r);
    expect(csv).toContain("'=Cake,Whole,Uncategorised,1,,12.00,0.00");
    expect(csv).toContain('Total,,,2,0,17.00,0.00');
    expect(reportCsv({ ...r, truncated: { shown: 1000, count: 1200 } })).toContain('Showing the first 1000 of 1200 rows');
    expect(reportCsv(await loadReport(deps, def('sales_summary'), week))).toContain('23/11/2026');
  });

  it('opens a report, shows totals and exports it with formula-safe cells', async () => {
    const downloads: Array<{ name: string; blob: Blob }> = [];
    const user = userEvent.setup();
    renderBo(<Reports download={(name, blob) => { downloads.push({ name, blob }); }} />, deps);
    // One outlet: the reports that compare outlets are not offered.
    expect(screen.queryByRole('button', { name: /Sales by outlet/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Transfers/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: /^Sales by item/ }));
    const table = await screen.findByRole('table');
    expect(within(table).getByText('=Cake')).toBeInTheDocument();
    expect(within(table).getByText('RM 17.00')).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: 'Compare with the previous period' }));
    expect(await screen.findByText('Sales before SST change')).toBeInTheDocument();
    expect(screen.getByText(/Compared with 12\/11\/2026 to 18\/11\/2026/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Export to Excel' }));
    await waitFor(() => expect(downloads.length).toBe(1));
    expect(downloads[0]!.name).toBe('sales-by-item_2026-11-19_to_2026-11-25.xlsx');
    const ExcelJS = await loadExcelJs();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await downloads[0]!.blob.arrayBuffer());
    const ws = wb.getWorksheet('Sales by item')!;
    expect(ws.getRow(2).getCell(1).value).toBe("'=Cake");
    await user.click(screen.getByRole('button', { name: 'Export to CSV' }));
    await waitFor(() => expect(downloads.length).toBe(2));
    await user.click(screen.getByRole('button', { name: 'All reports' }));
    expect(screen.getByRole('button', { name: /^Stock balance/ })).toBeInTheDocument();
  });
});
