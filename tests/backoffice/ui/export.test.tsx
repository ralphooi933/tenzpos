import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Export } from '../../../src/backoffice/ui/screens/Export';
import { Catalog } from '../../../src/backoffice/ui/screens/Catalog';
import { ROUTES } from '../../../src/backoffice/ui/routes';
import { saveCategory, saveItem, saveVariant } from '../../../src/backoffice/services/catalog';
import { exportedRangesThisSession, resetExportSession } from '../../../src/backoffice/services/exportData';
import { IMPORT_COLUMNS } from '../../../src/backoffice/services/itemImport';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';
import { resetFixtureSeq, seedSale } from '../reportFixtures';

afterEach(cleanup);

const noon = (d: string) => `${d}T04:00:00Z`;

describe('Export screen', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  let downloads: Array<{ name: string; blob: Blob }>;
  const download = (name: string, blob: Blob) => {
    downloads.push({ name, blob });
  };
  beforeEach(async () => {
    db = server();
    resetFixtureSeq();
    resetExportSession();
    downloads = [];
    deps = (await bootOwner(db)).deps;
    await seedSale(db, { id: 'a', at: noon('2026-11-20'), receiptNo: 'T1-000101' });
  });

  async function pickRange(user: ReturnType<typeof userEvent.setup>, from: string, to: string) {
    const f = screen.getByLabelText('From');
    const t = screen.getByLabelText('To');
    await user.clear(f);
    await user.type(f, from);
    await user.clear(t);
    await user.type(t, to);
  }

  it('is registered as a route', () => {
    expect(ROUTES.find((r) => r.path === '/export')?.label).toBe('Export');
  });

  it('downloads an Excel Blob named after the range, and records the range for this session', async () => {
    const user = userEvent.setup();
    renderBo(<Export download={download} />, deps);
    await pickRange(user, '2026-11-01', '2026-11-25');
    await user.click(screen.getByRole('button', { name: 'Excel' }));
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(downloads[0]!.name).toBe('tenzpos-sales_2026-11-01_to_2026-11-25.xlsx');
    expect(downloads[0]!.blob).toBeInstanceOf(Blob);
    expect(downloads[0]!.blob.size).toBeGreaterThan(100);
    expect(downloads[0]!.blob.type).toContain('spreadsheetml');
    expect(exportedRangesThisSession()).toEqual([{ from: '2026-11-01', to: '2026-11-25' }]);
    expect(await screen.findByText(/tenzpos-sales_2026-11-01_to_2026-11-25\.xlsx/)).toBeInTheDocument();
  });

  it('downloads the Sales CSV and the Lines CSV, and does not count them as the Excel export', async () => {
    const user = userEvent.setup();
    renderBo(<Export download={download} />, deps);
    await pickRange(user, '2026-11-20', '2026-11-20');
    await user.click(screen.getByRole('button', { name: 'Sales CSV' }));
    await waitFor(() => expect(downloads).toHaveLength(1));
    await user.click(screen.getByRole('button', { name: 'Lines CSV' }));
    await waitFor(() => expect(downloads).toHaveLength(2));
    expect(downloads.map((d) => d.name)).toEqual(['tenzpos-sales_2026-11-20_to_2026-11-20.csv', 'tenzpos-lines_2026-11-20_to_2026-11-20.csv']);
    expect(downloads[0]!.blob.type).toContain('text/csv');
    expect(await downloads[0]!.blob.text()).toContain('T1-000101');
    expect(exportedRangesThisSession()).toEqual([]);
  });

  it('refuses an unreal date inline and downloads nothing', async () => {
    const user = userEvent.setup();
    renderBo(<Export download={download} />, deps);
    await pickRange(user, '2026-02-30', '2026-03-01');
    expect(screen.getByText('A date must be a real day like 2026-11-25')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Excel' })).toBeDisabled();
    expect(downloads).toHaveLength(0);
  });
});

describe('Catalog import dialog', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    const cat = await saveCategory(deps, { name: 'Bread', sortOrder: 1, active: true });
    const item = await saveItem(deps, { name: 'Loaf', categoryId: cat.id, sortOrder: 1, active: true });
    await saveVariant(deps, { itemId: item.id, name: 'Whole', sku: 'LOAF-W', priceSen: 500, costSen: 200, lowStockThreshold: 2, active: true });
  });

  const csvFile = (name: string, ...lines: string[]) => new File([[IMPORT_COLUMNS.slice(0, 8).join(','), ...lines].join('\r\n')], name, { type: 'text/csv' });

  async function openDialog(user: ReturnType<typeof userEvent.setup>) {
    renderBo(<Catalog />, deps);
    await user.click(await screen.findByRole('button', { name: 'Upload a menu' }));
    return screen.findByRole('dialog', { name: 'Upload my menu' });
  }

  it('previews error rows in red and keeps Apply disabled until the file has none', async () => {
    const user = userEvent.setup();
    const dialog = await openDialog(user);
    const apply = within(dialog).getByRole('button', { name: 'Save to my menu' });
    expect(apply).toBeDisabled();

    await user.upload(
      within(dialog).getByLabelText('Choose my file'),
      csvFile('items.csv', 'BUN-1,Pastry,Bun,Plain,abc,1,0,', 'LOAF-W,Bread,Loaf,Whole,5.00,2.00,2,'),
    );
    const bad = await within(dialog).findByRole('row', { name: /Bun Plain/ });
    expect(bad).toHaveAttribute('data-action', 'error');
    expect(bad.className).toMatch(/danger/);
    expect(within(bad).getByText(/Price is not a valid amount/)).toBeInTheDocument();
    expect(within(dialog).getByRole('row', { name: /Loaf Whole/ })).toHaveAttribute('data-action', 'unchanged');
    expect(within(dialog).getByText(/1 to fix/)).toBeInTheDocument();
    expect(apply).toBeDisabled();

    await user.upload(
      within(dialog).getByLabelText('Choose my file'),
      csvFile('items.csv', 'BUN-1,Pastry,Bun,Plain,2.00,1,0,', 'LOAF-W,Bread,Loaf,Whole,6.00,2.00,2,'),
    );
    await waitFor(() => expect(within(dialog).getByRole('row', { name: /Bun Plain/ })).toHaveAttribute('data-action', 'create'));
    expect(within(dialog).getByRole('row', { name: /Loaf Whole/ })).toHaveAttribute('data-action', 'update');
    expect(within(dialog).getByRole('button', { name: 'Save to my menu' })).toBeEnabled();
  });

  it('applies a good file, shows what it did and reloads the catalog', async () => {
    const user = userEvent.setup();
    const dialog = await openDialog(user);
    await user.upload(within(dialog).getByLabelText('Choose my file'), csvFile('items.csv', 'BUN-1,Pastry,Bun,Plain,2.00,1,0,'));
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Save to my menu' })).toBeEnabled());
    await user.click(within(dialog).getByRole('button', { name: 'Save to my menu' }));
    expect(await within(dialog).findByText('Saved: 1 new, 0 changed')).toBeInTheDocument();
    const rows = await db.query('select sku, price_sen from variants order by sku');
    expect(rows.rows).toEqual([{ sku: 'BUN-1', price_sen: 200 }, { sku: 'LOAF-W', price_sen: 500 }]);
    expect(await screen.findByText('Bun')).toBeInTheDocument();
  });

  it('says so when a file cannot be read', async () => {
    const user = userEvent.setup({ applyAccept: false });
    const dialog = await openDialog(user);
    await user.upload(within(dialog).getByLabelText('Choose my file'), new File(['x'], 'notes.txt', { type: 'text/plain' }));
    expect(await within(dialog).findByText('Choose an .xlsx or .csv file')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Save to my menu' })).toBeDisabled();
  });
});
