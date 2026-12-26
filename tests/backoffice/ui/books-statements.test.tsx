import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccountantExport } from '../../../src/backoffice/ui/books/AccountantExport';
import { ArCustomers } from '../../../src/backoffice/ui/books/ArCustomers';
import { Assets } from '../../../src/backoffice/ui/books/Assets';
import { Sst } from '../../../src/backoffice/ui/books/Sst';
import { Statements } from '../../../src/backoffice/ui/books/Statements';
import { YearEnd } from '../../../src/backoffice/ui/books/YearEnd';
import { areaOf } from '../../../src/backoffice/ui/books/areas';
import { ROUTES } from '../../../src/backoffice/ui/routes';
import { accounts, enableBooks, saveJournal } from '../../../src/backoffice/services/books';
import { buildCsvZip, buildExcel, photoGroups, photoName, zipParts } from '../../../src/backoffice/services/booksExport';
import { periodOf, sstPeriod } from '../../../src/backoffice/services/booksPeriods';
import { cashTable } from '../../../src/backoffice/services/statementTables';
import { sstDue } from '../../../src/backoffice/services/sstReturn';
import { zipFiles } from '../../../src/backoffice/services/zip';
import type { BoDeps } from '../../../src/backoffice/deps';
import { DEFAULT_SHOP, sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

const PATHS = ['/books/profit', '/books/assets', '/books/year-end', '/books/sst', '/books/export'];
const text = (blob: Blob) => new Promise<string>((done) => {
  const r = new FileReader();
  r.onload = () => done(new TextDecoder().decode(r.result as ArrayBuffer));
  r.readAsArrayBuffer(blob);
});

describe('periods', () => {
  it('follows the financial year for quarters and years, and two months for SST', () => {
    expect(periodOf('month', '2026-03-15', 1, 1)).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(periodOf('quarter', '2026-03-15', 4)).toEqual({ from: '2026-01-01', to: '2026-03-31' });
    expect(periodOf('year', '2026-03-15', 4)).toEqual({ from: '2025-04-01', to: '2026-03-31' });
    expect(periodOf('year', '2026-03-15', 4, 1)).toEqual({ from: '2024-04-01', to: '2025-03-31' });
    expect(sstPeriod('2026-01-10', 1, 1)).toEqual({ from: '2025-11-01', to: '2025-12-31' });
    expect(sstPeriod('2026-01-10', 2)).toEqual({ from: '2025-12-01', to: '2026-01-31' });
    expect(sstDue('2025-12-31')).toBe('2026-01-31');
  });
});

describe('the cash flow table', () => {
  it('has lines that add up to each section total', () => {
    const t = cashTable({
      from: '2026-01-01', to: '2026-01-31', profitSen: 500, depreciationSen: 100, disposalSen: 20, workingSen: -50, operatingSen: 570,
      investingSen: -920, financingSen: 0, changeSen: -350, openingSen: 1000, closingSen: 650, money: [],
      rows: [{ id: 'e', code: '1500', name: 'Equipment', group: 'fixed', sen: -800 }, { id: 'w', code: '1590', name: 'Wear', group: 'fixed', sen: 0 }],
    }, [], [], []);
    const at = t.rows.findIndex((r) => r.label === 'Equipment, renovation and vehicles');
    const end = t.rows.findIndex((r) => r.label === 'From equipment and vehicles');
    expect(t.rows.slice(at + 1, end).reduce((n, r) => n + (r.values[0] ?? 0), 0)).toBe(t.rows[end]!.values[0]);
  });
});

describe('export files', () => {
  it('writes the same zip as the old writer, groups photos, and keeps names inside their folder', async () => {
    const data = new TextEncoder().encode('hello');
    const a = await text(zipParts([{ name: 'a.txt', parts: [data.slice(0, 2), data.slice(2)] }, { name: 'b.txt', parts: [data] }]));
    expect(a).toBe(new TextDecoder().decode(zipFiles([{ name: 'a.txt', data }, { name: 'b.txt', data }])));
    const photo = { id: 'x', date: '2026-01-02', supplier: '../../etc', number: '=1+1', page: 1, mime: 'image/jpeg', size: 30 };
    expect(photoName(photo, 7)).toBe('bills/0007_2026-01-02__etc__1_1_p1.jpg');
    expect(photoGroups([photo, photo, photo], 60).map((g) => g.length)).toEqual([2, 1]);
  });
});

describe('the statement screens', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  let today: string;
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    await db.query(`insert into app.books_entitlements (shop_id) values ($1) on conflict do nothing`, [DEFAULT_SHOP]);
    today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    await enableBooks(deps, `${today.slice(0, 8)}01`);
    const chart = await accounts(deps, today, today);
    const id = (key: string) => chart.find((a) => a.systemKey === key)!.id;
    await saveJournal(deps, today, 'test', [{ account: id('cash'), debit_sen: 12345, credit_sen: 0 }, { account: id('sales'), debit_sen: 0, credit_sen: 12345 }], crypto.randomUUID());
  });

  it('are under Bookkeeping, behind the permission, and readable for a lapsed shop', () => {
    for (const path of PATHS) {
      expect(areaOf(path)?.path).toBe('/books/reports');
      expect(ROUTES.filter((r) => r.path === path)).toHaveLength(1);
      const route = ROUTES.find((r) => r.path === path)!;
      expect(route).toMatchObject({ permission: 'bookkeeping' });
      expect(route.writes).toBeFalsy();
    }
  });

  it('shows the profit in words, opens a figure, and draws every report', async () => {
    const user = userEvent.setup();
    renderBo(<Statements />, deps);
    expect(await screen.findByText(/You made RM 123.45/)).toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: /^Sales.*show what is behind it/ })[0]!);
    expect(await screen.findByText('RM 123.45 out')).toBeInTheDocument();
    for (const [value, words] of [['balance', /The business has RM 123.45/], ['cash', /went up by RM 123.45/], ['trial', /two totals/], ['journal', /1 entries/]] as const) {
      await user.selectOptions(screen.getByLabelText('Report'), value);
      expect(await screen.findByText(words)).toBeInTheDocument();
    }
    await user.selectOptions(screen.getByLabelText('Report'), 'ledger');
    const cash = (await accounts(deps, today, today)).find((a) => a.systemKey === 'cash')!;
    await user.selectOptions(screen.getByLabelText('Account'), cash.id);
    expect(await screen.findByText(/ends the period at RM 123.45/)).toBeInTheDocument();
  });

  it('says a long account is cut short only when it is, and shows as many lines as it says', async () => {
    const line = (i: number) => ({ entryId: `e${i}`, no: i + 1, date: today, late: false, happened: today, source: 'manual', memo: `Line ${i + 1}`, debitSen: 100, creditSen: 0, balanceSen: (i + 1) * 100 });
    const withLines = (n: number): BoDeps => {
      const gw: BoDeps['gw'] = Object.create(deps.gw);
      gw.rpc = (async (fn: string, args: { p?: { op?: string } }) => {
        const real = await deps.gw.rpc<object>(fn, args);
        return args?.p?.op === 'account' ? { ...real, rows: Array.from({ length: n }, (_, i) => line(i)) } : real;
      }) as typeof gw.rpc;
      return { ...deps, gw };
    };
    const user = userEvent.setup();
    const cash = (await accounts(deps, today, today)).find((a) => a.systemKey === 'cash')!;
    for (const [n, words] of [[200, 'This account ends the period at RM 200.00.'], [201, 'This account shows its first 200 lines.']] as const) {
      const view = renderBo(<Statements />, withLines(n));
      await user.selectOptions(await screen.findByLabelText('Report'), 'ledger');
      await user.selectOptions(screen.getByLabelText('Account'), cash.id);
      expect(await screen.findByText(words)).toBeInTheDocument();
      expect(screen.getAllByText(/Line \d+ \(entry/)).toHaveLength(200);
      view.unmount();
    }
  });

  it('adds equipment, shows the year end and SST', async () => {
    const user = userEvent.setup();
    renderBo(<Assets />, deps);
    await user.click(await screen.findByRole('button', { name: 'Add equipment or a vehicle' }));
    await user.type(screen.getByLabelText('What it is'), 'Oven');
    await user.type(screen.getByLabelText('What it cost, RM'), '600');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/About RM 10.00 a month/)).toBeInTheDocument();
    cleanup();
    renderBo(<YearEnd />, deps);
    expect(await screen.findByText(/No financial year has ended yet/)).toBeInTheDocument();
    cleanup();
    renderBo(<Sst />, deps);
    expect(await screen.findByText(/SST charged in this period: RM 0.00/)).toBeInTheDocument();
  });

  it('takes goods from stock on an invoice and keeps the link when the draft is changed', async () => {
    await db.query(`insert into categories (id, name) values ('cx', 'C')`);
    await db.query(`insert into items (id, name, category_id) values ('ix', 'Jam', 'cx')`);
    await db.query(`insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen) values ('vx', 'JAM', 'ix', 'cx', 'Jar', 800, 300)`);
    const user = userEvent.setup();
    renderBo(<ArCustomers />, deps);
    await user.click(await screen.findByRole('button', { name: 'Add a customer' }));
    await user.type(screen.getByLabelText('Name of the person or company'), 'Maju');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: 'New invoice' }));
    await user.click(screen.getByRole('button', { name: 'Take line 1 from stock' }));
    await user.click(await screen.findByRole('button', { name: /Jam/ }));
    expect(screen.getByLabelText('Price each, RM')).toHaveValue('8.00');
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await user.click(await screen.findByRole('button', { name: 'Change' }));
    expect(await screen.findByText(/From stock:/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(await screen.findByText(/out of stock/)).toBeInTheDocument();
    await user.click(screen.getByLabelText('Go ahead even if the stock count is too low'));
    await user.click(screen.getByRole('button', { name: 'Issue invoice' }));
    await user.click(await screen.findByRole('button', { name: 'Take some money off (credit note)' }));
    await user.type(screen.getByLabelText('Amount to take off, RM (with SST)'), '8');
    await user.type(screen.getByLabelText(/up to 1/), '1');
    await user.type(screen.getByLabelText('Why'), 'returned');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText(/Credit note CN-/)).toBeInTheDocument();
    const rows = await db.query<{ n: number }>(`select coalesce(sum(qty), 0)::int as n from stock_movements where variant_id = 'vx'`);
    expect(rows.rows[0]!.n).toBe(0);
  });

  it('builds the files with formulas made harmless', async () => {
    const chart = await accounts(deps, today, today);
    const id = (key: string) => chart.find((a) => a.systemKey === key)!.id;
    await saveJournal(deps, today, '=HYPERLINK("x")', [{ account: id('cash'), debit_sen: 100, credit_sen: 0 }, { account: id('sales'), debit_sen: 0, credit_sen: 100 }], crypto.randomUUID());
    const zip = await text(await buildCsvZip(deps, today, today));
    for (const name of ['chart_of_accounts.csv', 'trial_balance.csv', 'supplier_balances.csv', 'customer_balances.csv', 'journal.csv']) expect(zip).toContain(name);
    expect(zip).toContain(`"'=HYPERLINK(""x"")"`);
    expect(zip).toContain('123.45');
    const excel = await buildExcel(deps, today, today);
    expect(excel.cut).toBe(false);
    expect(excel.blob.size).toBeGreaterThan(1000);

    const user = userEvent.setup();
    const names: string[] = [];
    renderBo(<AccountantExport download={(n) => names.push(n)} />, deps);
    await user.click(await screen.findByRole('button', { name: 'CSV files (zip)' }));
    expect(await screen.findByText('Done. Look in your downloads.')).toBeInTheDocument();
    expect(names[0]).toMatch(/_csv\.zip$/);
    await user.click(screen.getByRole('button', { name: 'Find the photos' }));
    expect(await screen.findByText('No bill photos are dated in this period.')).toBeInTheDocument();
  });
});
