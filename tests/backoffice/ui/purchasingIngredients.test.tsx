import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PurchaseOrders } from '../../../src/backoffice/ui/screens/PurchaseOrders';
import type { BoDeps } from '../../../src/backoffice/deps';
import { loadIngredientLevels, moveIngredient, saveIngredient } from '../../../src/backoffice/services/ingredients';
import { buildOrderWorkbook, loadOrder, loadOrderExport, listOrders, listSuppliers, saveOrder, saveSupplier } from '../../../src/backoffice/services/purchasing';
import { loadExcelJs } from '../../../src/backoffice/services/exportData';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

describe('purchase orders with ingredient lines', () => {
  let db: PGlite;
  let deps: BoDeps;
  let flour: string;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    await db.exec(`
      insert into categories (id, name) values ('c1', 'Bakery');
      insert into items (id, name, category_id) values ('i1', 'Loaf', 'c1');
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold, sold_by) values
        ('va', 'A-1', 'i1', 'c1', 'Whole', 450, 200, 5, 'unit');
      insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id) values ('m1', 'T1', 'va', 'supplier_in', 30, now(), 'x');
    `);
    flour = await saveIngredient(deps, { name: 'Bread flour', baseUnit: 'g', lowStockThreshold: 10000, purchaseUnitName: '25 kg bag', purchaseUnitSize: 25000, costPerPurchaseUnitSen: 8500 });
  });

  it('orders an ingredient in purchase units, receives it, and the stock is in base units', async () => {
    const sid = await saveSupplier(deps, { name: 'Mill' });
    const user = userEvent.setup();
    renderBo(<PurchaseOrders />, deps);
    await screen.findByText('No purchase orders match.');
    await user.click(screen.getByRole('button', { name: '+ New purchase order' }));
    await user.selectOptions(await screen.findByLabelText('Supplier'), sid);
    await user.click(screen.getByLabelText('Add ingredient'));
    await user.click(await screen.findByRole('button', { name: 'Bread flour' }));
    await user.type(screen.getByLabelText('Quantity of Bread flour'), '3');
    expect(screen.getAllByText('RM 255.00').length).toBeGreaterThan(0); // 3 bags x RM 85.00
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(await screen.findByRole('heading', { name: 'PO-0001' })).toBeInTheDocument();
    expect(screen.getByText('Total RM 255.00')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Mark as sent' }));
    await user.click(await screen.findByRole('button', { name: 'Receive stock' }));
    await user.type(screen.getByLabelText(/^Arrived: Bread flour/), '2');
    await user.click(screen.getByLabelText(/Update ingredient cost to this price/));
    await user.clear(screen.getByLabelText(/^Delivery cost: Bread flour/));
    await user.type(screen.getByLabelText(/^Delivery cost: Bread flour/), '90');
    await user.click(screen.getByRole('button', { name: 'Save receipt' }));
    expect(await screen.findByText(/ingredient cost updated/)).toBeInTheDocument();
    const levels = await loadIngredientLevels(deps);
    expect(levels[0]).toMatchObject({ name: 'Bread flour', onHand: 50000 });
    expect((await db.query<{ c: number }>(`select cost_per_purchase_unit_sen c from ingredients`)).rows[0]!.c).toBe(9000);
  });

  it('Reorder low stock includes low ingredients next to low items', async () => {
    await moveIngredient(deps, { ingredientId: flour, kind: 'stock_in', qty: 4000 });
    await db.exec(`update variants set low_stock_threshold = 100 where id = 'va'`);
    const user = userEvent.setup();
    renderBo(<PurchaseOrders />, deps);
    await user.click(await screen.findByRole('button', { name: 'Reorder low stock' }));
    expect(await screen.findByLabelText('Quantity of Loaf - Whole')).toBeInTheDocument();
    // 4,000 g on hand, level 10,000 g: back to 20,000 g needs 16,000 g = 1 bag.
    expect(screen.getByLabelText('Quantity of Bread flour')).toHaveValue('1');
    expect(screen.getByLabelText('Unit cost of Bread flour')).toHaveValue('85.00');
  });

  it('exports ingredient lines as purchase units', async () => {
    const sid = await saveSupplier(deps, { name: 'Mill' });
    await saveOrder(deps, { supplierId: sid, reference: '', remark: '', expectedDate: null, lines: [{ ingredientId: flour, qty: 2, unitCostSen: 8500 }, { variantId: 'va', qty: 5, unitCostSen: 200 }] });
    const orders = await listOrders(deps);
    const detail = await loadOrder(deps, orders[0]!.id);
    expect(detail.lines.map((l) => [l.ingredientId === flour, l.packSize, l.qtyOrdered, l.lineTotalSen])).toEqual([[true, 25000, 2, 17000], [false, null, 5, 1000]]);
    const data = await loadOrderExport(deps, orders, await listSuppliers(deps));
    const ExcelJS = await loadExcelJs();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await buildOrderWorkbook(data)) as never);
    const lines = wb.getWorksheet('Lines')!;
    expect(String(lines.getRow(2).getCell(3).value)).toBe('purchase unit');
    expect(lines.getRow(2).getCell(4).value).toBe(2);
  });

  it('refuses a mixed line', async () => {
    const sid = await saveSupplier(deps, { name: 'Mill' });
    await expect(saveOrder(deps, { supplierId: sid, reference: '', remark: '', expectedDate: null, lines: [{ variantId: 'va', ingredientId: flour, qty: 1, unitCostSen: 1 }] })).rejects.toThrow(/item or an ingredient/);
  });
});
