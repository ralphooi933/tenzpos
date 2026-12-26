import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PurchaseOrders } from '../../../src/backoffice/ui/screens/PurchaseOrders';
import { loadOutlets, saveOutlet } from '../../../src/backoffice/services/outlets';
import { buildOrderWorkbook, listOrders, loadOrderExport, loadReorderSuggestions, receiveOrder, saveOrder, saveSupplier, changeOrderStatus, loadOrder, listSuppliers } from '../../../src/backoffice/services/purchasing';
import { loadExcelJs } from '../../../src/backoffice/services/exportData';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

describe('purchase orders and outlets in the back office', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    await db.exec(`
      insert into categories (id, name) values ('c1', 'Bakery');
      insert into items (id, name, category_id) values ('i1', 'Loaf', 'c1');
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold, sold_by) values
        ('va', 'A-1', 'i1', 'c1', 'Whole', 450, 200, 5, 'unit');`);
  });
  const line = [{ variantId: 'va', qty: 10, unitCostSen: 200 }];
  const onHand = async (outlet: string) =>
    (await db.query<{ on_hand: number }>(`select on_hand from stock_levels_by_outlet where outlet_id = $1 and variant_id = 'va'`, [outlet])).rows[0]!.on_hand;

  it('a single-outlet shop sees no outlet anywhere in purchasing', async () => {
    const sid = await saveSupplier(deps, { name: 'Sweet' });
    await saveOrder(deps, { supplierId: sid, reference: '', remark: '', expectedDate: null, lines: line });
    const user = userEvent.setup();
    renderBo(<PurchaseOrders />, deps);
    await screen.findByRole('button', { name: 'Open PO-0001' });
    await new Promise((r) => setTimeout(r, 150));
    expect(screen.queryByRole('combobox', { name: 'Outlet' })).toBeNull();
    expect(screen.queryByText('Deliver to')).toBeNull();
    await user.click(screen.getByRole('button', { name: '+ New purchase order' }));
    await screen.findByLabelText('Supplier');
    await new Promise((r) => setTimeout(r, 150));
    expect(screen.queryByLabelText('Deliver to')).toBeNull();
  });

  it('with two outlets: the form picks the deliver-to outlet, receiving adds stock there, the list filters by outlet', async () => {
    const mall = (await saveOutlet(deps, { name: 'Mall', code: 'MALL', address: '', phone: '' })).id;
    const main = (await loadOutlets(deps)).all.find((o) => o.isDefault)!.id;
    const sid = await saveSupplier(deps, { name: 'Sweet' });
    await saveOrder(deps, { supplierId: sid, reference: 'main one', remark: '', expectedDate: null, lines: line });
    const user = userEvent.setup();
    renderBo(<PurchaseOrders />, deps);
    await screen.findByRole('button', { name: 'Open PO-0001' });
    await user.click(screen.getByRole('button', { name: '+ New purchase order' }));
    await user.selectOptions(await screen.findByLabelText('Supplier'), sid);
    await user.selectOptions(await screen.findByLabelText('Deliver to'), mall);
    await user.click(screen.getByLabelText('Add item'));
    await user.click(await screen.findByRole('button', { name: 'Loaf - Whole' }));
    await user.type(screen.getByLabelText('Quantity of Loaf - Whole'), '10');
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(await screen.findByRole('heading', { name: 'PO-0002' })).toBeInTheDocument();
    expect(screen.getByText(/Deliver to Mall/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Mark as sent' }));
    await user.click(await screen.findByRole('button', { name: 'Receive stock' }));
    expect(screen.getByText('The stock is added at Mall.')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Arrived: Loaf - Whole (A-1)'), '4');
    await user.click(screen.getByRole('button', { name: 'Save receipt' }));
    await screen.findByText(/Receipt 1/);
    expect(await onHand(mall)).toBe(4);
    expect(await onHand(main)).toBe(0);
    // The list: both orders under All outlets, one under each outlet.
    await user.click(screen.getByRole('button', { name: 'Back to orders' }));
    await screen.findByRole('button', { name: 'Open PO-0001' });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Outlet' }), mall);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Open PO-0001' })).toBeNull());
    expect(screen.getByRole('button', { name: 'Open PO-0002' })).toBeInTheDocument();
  });

  it('services: outlet filter, per-outlet reorder suggestions, export column only for several outlets', async () => {
    const mall = (await saveOutlet(deps, { name: 'Mall', code: 'MALL', address: '', phone: '' })).id;
    const main = (await loadOutlets(deps)).all.find((o) => o.isDefault)!.id;
    const sid = await saveSupplier(deps, { name: 'Sweet' });
    const a = await saveOrder(deps, { supplierId: sid, outletId: main, reference: '', remark: '', expectedDate: null, lines: line });
    const b = await saveOrder(deps, { supplierId: sid, outletId: mall, reference: '', remark: '', expectedDate: null, lines: line });
    expect((await listOrders(deps, { outletId: mall })).map((o) => o.id)).toEqual([b.id]);
    expect((await listOrders(deps)).map((o) => o.id).sort()).toEqual([a.id, b.id].sort());
    // Stock is plentiful at main, short at the mall: only the mall suggests a reorder for itself.
    await db.query(`insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id, outlet_id) values ('s1', 'BO', 'va', 'supplier_in', 50, now(), 'x', $1)`, [main]);
    expect(await loadReorderSuggestions(deps, main)).toHaveLength(0);
    expect((await loadReorderSuggestions(deps, mall)).map((s) => s.variantId)).toEqual(['va']);
    await changeOrderStatus(deps, b.id, 'send');
    const r = await receiveOrder(deps, { poId: b.id, requestId: 'r1', lines: [{ poLineId: (await loadOrder(deps, b.id)).lines[0]!.id, qty: 10 }] });
    expect(r.status).toBe('ok');
    expect(await onHand(mall)).toBe(10);
    expect(await loadReorderSuggestions(deps, mall)).toHaveLength(0);
    const orders = await listOrders(deps);
    const book = async (names?: (id: string) => string) => {
      const ExcelJS = await loadExcelJs();
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load((await buildOrderWorkbook(await loadOrderExport(deps, orders, await listSuppliers(deps), names))) as unknown as ArrayBuffer);
      return wb.getWorksheet('Orders')!.getRow(1).values as unknown[];
    };
    expect(await book()).not.toContain('Deliver to');
    expect(await book((id) => (id === mall ? 'Mall' : 'Main'))).toContain('Deliver to');
  });
});
