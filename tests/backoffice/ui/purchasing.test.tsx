import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PurchaseOrders } from '../../../src/backoffice/ui/screens/PurchaseOrders';
import { Suppliers } from '../../../src/backoffice/ui/screens/Suppliers';
import { NAV, ROUTES } from '../../../src/backoffice/ui/routes';
import type { BoDeps } from '../../../src/backoffice/deps';
import { buildOrderWorkbook, listOrders, listSuppliers, loadOrder, loadOrderExport, loadReorderSuggestions, receiveOrder, saveOrder, saveSupplier, changeOrderStatus } from '../../../src/backoffice/services/purchasing';
import { loadExcelJs } from '../../../src/backoffice/services/exportData';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

describe('purchasing back office', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    await db.exec(`
      insert into categories (id, name) values ('c1', 'Bakery');
      insert into items (id, name, category_id) values ('i1', 'Loaf', 'c1'), ('i2', 'Flour', 'c1');
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold, sold_by) values
        ('va', 'A-1', 'i1', 'c1', 'Whole', 450, 200, 5, 'unit'),
        ('vk', 'K-1', 'i2', 'c1', 'Bread flour', 900, 1250, 2000, 'kg');
      insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id) values ('m1', 'T1', 'va', 'supplier_in', 3, now(), 'x');
    `);
  });

  it('is two writing routes under a Purchasing group, gated by the purchasing permission', () => {
    expect(ROUTES.find((r) => r.path === '/purchasing')).toMatchObject({ writes: true, permission: 'purchasing' });
    expect(ROUTES.find((r) => r.path === '/purchasing/suppliers')).toMatchObject({ writes: true, permission: 'purchasing' });
    expect(JSON.stringify(NAV)).toContain('/purchasing/suppliers');
  });

  it('suppliers screen: add, edit, switch off, refuse a bad email', async () => {
    const user = userEvent.setup();
    renderBo(<Suppliers />, deps);
    await screen.findByText('No suppliers yet.');
    await user.click(screen.getByRole('button', { name: '+ Add supplier' }));
    await user.type(screen.getByLabelText('Name'), 'Sweet Supplies');
    await user.type(screen.getByLabelText('Email'), 'nope');
    await user.click(screen.getByRole('button', { name: 'Save supplier' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/email/i);
    await user.clear(screen.getByLabelText('Email'));
    await user.type(screen.getByLabelText('Phone'), '012-3456789');
    await user.click(screen.getByRole('button', { name: 'Save supplier' }));
    expect(await screen.findByText('012-3456789')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Switch off Sweet Supplies' }));
    expect(await screen.findByRole('button', { name: 'Switch on Sweet Supplies' })).toBeInTheDocument();
    expect((await db.query(`select active from suppliers`)).rows).toEqual([{ active: false }]);
  });

  it('suppliers screen: a switch-off in progress disables the buttons and writes once', async () => {
    await saveSupplier(deps, { name: 'Sweet Supplies' });
    let saves = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => { release = r; });
    const gw = Object.create(deps.gw) as typeof deps.gw;
    gw.rpc = (async (fn: string, args: unknown) => {
      if (fn === 'bo_supplier_save') {
        saves += 1;
        await gate;
      }
      return deps.gw.rpc(fn, args as never);
    }) as typeof deps.gw.rpc;
    const user = userEvent.setup();
    renderBo(<Suppliers />, { ...deps, gw });
    const off = await screen.findByRole('button', { name: 'Switch off Sweet Supplies' });
    await user.click(off);
    expect(await screen.findByRole('status')).toHaveTextContent('Saving');
    expect(screen.getByRole('button', { name: 'Switch off Sweet Supplies' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Delete Sweet Supplies' })).toBeDisabled();
    await user.click(off).catch(() => undefined);
    release();
    expect(await screen.findByRole('button', { name: 'Switch on Sweet Supplies' })).toBeEnabled();
    expect(saves).toBe(1);
  });

  it('order flow in the screen: draft, send, receive part, receive the rest, with weighed units', async () => {
    const sid = await saveSupplier(deps, { name: 'Sweet Supplies' });
    const user = userEvent.setup();
    renderBo(<PurchaseOrders />, deps);
    await screen.findByText('No purchase orders match.');
    await user.click(screen.getByRole('button', { name: '+ New purchase order' }));
    await user.selectOptions(await screen.findByLabelText('Supplier'), sid);
    await user.click(screen.getByLabelText('Add item'));
    await user.click(await screen.findByRole('button', { name: 'Loaf - Whole' }));
    await user.click(screen.getByLabelText('Add item'));
    await user.click(await screen.findByRole('button', { name: 'Flour - Bread flour' }));
    await user.type(screen.getByLabelText('Quantity of Loaf - Whole'), '10');
    await user.type(screen.getByLabelText('Quantity of Flour - Bread flour'), '2.5kg');
    expect(screen.getByText('RM 31.25')).toBeInTheDocument(); // 2500 g at RM12.50/kg
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(await screen.findByRole('heading', { name: 'PO-0001' })).toBeInTheDocument();
    expect(screen.getByText('Total RM 51.25')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Mark as sent' }));
    await user.click(await screen.findByRole('button', { name: 'Receive stock' }));
    await user.type(screen.getByLabelText('Arrived: Loaf - Whole (A-1)'), '4');
    await user.click(screen.getByRole('button', { name: 'Save receipt' }));
    expect(await screen.findByText(/Receipt 1/)).toBeInTheDocument();
    expect(screen.getByText('Partly received')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Receive stock' }));
    await user.type(screen.getByLabelText('Arrived: Loaf - Whole (A-1)'), '9');
    await user.click(screen.getByRole('button', { name: 'Save receipt' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/more than ordered/i);
    await user.click(screen.getByLabelText(/I confirm the extra/));
    await user.type(screen.getByLabelText('Arrived: Flour - Bread flour (K-1)'), '2.5kg');
    await user.click(screen.getByRole('button', { name: 'Save receipt' }));
    expect(await screen.findByText(/Receipt 2/)).toBeInTheDocument();
    const stock = (await db.query<{ variant_id: string; n: number }>(`select variant_id, sum(qty)::int n from stock_movements where type = 'supplier_in' group by 1 order by 1`)).rows;
    expect(stock).toEqual([{ variant_id: 'va', n: 3 + 13 }, { variant_id: 'vk', n: 2500 }]);
  });

  it('prints a clean order view', async () => {
    const sid = await saveSupplier(deps, { name: 'Sweet Supplies', address: '1 Jalan Gula' });
    await saveOrder(deps, { supplierId: sid, reference: 'R1', remark: 'Rush', expectedDate: null, lines: [{ variantId: 'va', qty: 2, unitCostSen: 250 }] });
    let printed = 0;
    const user = userEvent.setup();
    renderBo(<PurchaseOrders print={() => { printed++; }} />, deps);
    await user.click(await screen.findByRole('button', { name: 'Open PO-0001' }));
    await user.click(await screen.findByRole('button', { name: 'Print view' }));
    const doc = await screen.findByLabelText('Printable purchase order');
    expect(within(doc).getByText('Purchase order PO-0001')).toBeInTheDocument();
    expect(within(doc).getByText('1 Jalan Gula')).toBeInTheDocument();
    expect(within(doc).getByText('Total RM 5.00')).toBeInTheDocument();
    await user.click(within(doc).getByRole('button', { name: 'Print' }));
    expect(printed).toBe(1);
  });

  it('list filters by status, supplier and date; reorder starts a draft from low stock', async () => {
    const s1 = await saveSupplier(deps, { name: 'One' });
    const s2 = await saveSupplier(deps, { name: 'Two' });
    const a = await saveOrder(deps, { supplierId: s1, reference: '', remark: '', expectedDate: null, lines: [{ variantId: 'va', qty: 1, unitCostSen: 200 }] });
    await saveOrder(deps, { supplierId: s2, reference: '', remark: '', expectedDate: null, lines: [{ variantId: 'va', qty: 1, unitCostSen: 200 }] });
    await changeOrderStatus(deps, a.id, 'send');
    expect((await listOrders(deps, { status: 'sent' })).map((o) => o.label)).toEqual(['PO-0001']);
    expect((await listOrders(deps, { supplierId: s2 })).map((o) => o.label)).toEqual(['PO-0002']);
    expect(await listOrders(deps, { from: '2999-01-01' })).toEqual([]);
    expect((await listOrders(deps, { from: '2000-01-01', to: '2999-01-01' })).length).toBe(2);
    const low = await loadReorderSuggestions(deps);
    expect(low.map((l) => [l.variantId, l.suggestedQty])).toEqual([['vk', 4000], ['va', 7]]);
    const user = userEvent.setup();
    renderBo(<PurchaseOrders />, deps);
    await screen.findByText('PO-0002');
    await user.selectOptions(screen.getByLabelText('Status'), 'sent');
    await waitFor(() => expect(screen.queryByText('PO-0002')).toBeNull());
    await user.click(screen.getByRole('button', { name: 'Reorder low stock' }));
    expect(await screen.findByLabelText('Quantity of Loaf - Whole')).toHaveValue('7');
    expect(screen.getByLabelText('Quantity of Flour - Bread flour')).toHaveValue('4000');
  });

  it('exports to a workbook with formula-safe text', async () => {
    const sid = await saveSupplier(deps, { name: '=HYPERLINK("x")' });
    const o = await saveOrder(deps, { supplierId: sid, reference: '+cmd', remark: '@x', expectedDate: null, lines: [{ variantId: 'vk', qty: 1000, unitCostSen: 1250 }] });
    await changeOrderStatus(deps, o.id, 'send');
    const d = await loadOrder(deps, o.id);
    await receiveOrder(deps, { poId: o.id, requestId: 'r1', lines: [{ poLineId: d.lines[0]!.id, qty: 400 }] });
    const orders = await listOrders(deps);
    const bytes = await buildOrderWorkbook(await loadOrderExport(deps, orders, await listSuppliers(deps)));
    const ExcelJS = await loadExcelJs();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bytes as unknown as ArrayBuffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Orders', 'Lines', 'Receipts']);
    const row = wb.getWorksheet('Orders')!.getRow(2);
    expect(row.getCell(2).value).toBe(`'=HYPERLINK("x")`);
    expect(row.getCell(3).value).toBe("'+cmd");
    expect(row.getCell(7).value).toBe(12.5);
    expect(wb.getWorksheet('Receipts')!.getRow(2).getCell(6).value).toBe(400);
  });
});
