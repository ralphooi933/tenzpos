import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen } from '@testing-library/react';
import { Dashboard } from '../../../src/backoffice/ui/screens/Dashboard';
import type { BoDeps } from '../../../src/backoffice/deps';
import { loadDashboard } from '../../../src/backoffice/services/dashboard';
import { moveIngredient, saveIngredient, saveRecipe } from '../../../src/backoffice/services/ingredients';
import { loadStock } from '../../../src/backoffice/services/stock';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

describe('low and negative alerts with ingredients', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    await db.exec(`
      insert into categories (id, name) values ('c1', 'Bakery');
      insert into items (id, name, category_id) values ('i1', 'Bun', 'c1'), ('i2', 'Latte', 'c1');
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold) values
        ('vb', 'B-1', 'i1', 'c1', 'Plain', 300, 50, 5), ('vl', 'L-1', 'i2', 'c1', 'Hot', 900, 100, 5);
      insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id) values
        ('m1', 'T1', 'vb', 'sale', -3, now(), 'x'), ('m2', 'T1', 'vl', 'sale', -3, now(), 'x');
    `);
  });

  it('a made-to-order variant is never low or negative; a baked one still is', async () => {
    const milk = await saveIngredient(deps, { name: 'Milk', baseUnit: 'ml' });
    await saveRecipe(deps, { variantId: 'vl', yieldQty: 1, useMode: 'when_sold', lines: [{ ingredientId: milk, qty: 200 }] });
    const rows = await loadStock(deps);
    const byId = new Map(rows.map((r) => [r.variantId, r]));
    expect(byId.get('vb')).toMatchObject({ negative: true, low: true });
    expect(byId.get('vl')).toMatchObject({ negative: false, low: false, madeToOrder: true, onHand: -3 });
    const d = await loadDashboard(deps);
    expect(d.negativeStock.map((s) => s.variantId)).toEqual(['vb']);
  });

  it('the dashboard lists low and negative ingredients', async () => {
    const a = await saveIngredient(deps, { name: 'Yeast', baseUnit: 'g', lowStockThreshold: 100 });
    await moveIngredient(deps, { ingredientId: a, kind: 'stock_in', qty: 50 });
    const b = await saveIngredient(deps, { name: 'Salt', baseUnit: 'g', lowStockThreshold: 10 });
    await moveIngredient(deps, { ingredientId: b, kind: 'adjustment', qty: -30, reason: 'oops' });
    const ok = await saveIngredient(deps, { name: 'Flour', baseUnit: 'g', lowStockThreshold: 10 });
    await moveIngredient(deps, { ingredientId: ok, kind: 'stock_in', qty: 5000 });
    const d = await loadDashboard(deps);
    expect(d.lowIngredients.map((l) => l.name)).toEqual(['Yeast']);
    expect(d.negativeIngredients.map((l) => l.name)).toEqual(['Salt']);
    renderBo(<Dashboard />, deps);
    expect(await screen.findByText(/Yeast: 50 g on hand, warns at 100 g/)).toBeInTheDocument();
    expect(screen.getByText(/Salt: -30 g on hand/)).toBeInTheDocument();
  });
});
