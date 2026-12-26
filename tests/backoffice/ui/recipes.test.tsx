import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Recipes } from '../../../src/backoffice/ui/screens/Recipes';
import { Catalog } from '../../../src/backoffice/ui/screens/Catalog';
import { setRecipeTarget, takeRecipeTarget } from '../../../src/backoffice/ui/recipeTarget';
import { NAV, ROUTES } from '../../../src/backoffice/ui/routes';
import type { BoDeps } from '../../../src/backoffice/deps';
import { listRecipes, saveIngredient, saveRecipe } from '../../../src/backoffice/services/ingredients';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(() => {
  cleanup();
  setRecipeTarget(null);
  window.location.hash = '';
});

describe('recipes screen', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    await db.exec(`
      insert into categories (id, name) values ('c1', 'Bakery');
      insert into items (id, name, category_id) values ('i1', 'Bun', 'c1'), ('i2', 'Latte', 'c1');
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold, sold_by) values
        ('vb', 'B-1', 'i1', 'c1', 'Plain', 300, 50, 5, 'unit'),
        ('vl', 'L-1', 'i2', 'c1', 'Hot', 900, 100, 0, 'unit');
    `);
  });

  it('is a catalog-gated writing route under Stock', () => {
    expect(ROUTES.find((r) => r.path === '/stock/recipes')).toMatchObject({ writes: true, permission: 'catalog' });
    expect(JSON.stringify(NAV)).toContain('/stock/recipes');
  });

  it('creates a recipe, shows its cost next to the item cost, and the button sets the item cost', async () => {
    await saveIngredient(deps, { name: 'Flour', baseUnit: 'g', purchaseUnitName: '25 kg bag', purchaseUnitSize: 25000, costPerPurchaseUnitSen: 8500 });
    await saveIngredient(deps, { name: 'Sugar', baseUnit: 'g', purchaseUnitName: '1 kg', purchaseUnitSize: 1000, costPerPurchaseUnitSen: 450 });
    const user = userEvent.setup();
    renderBo(<Recipes />, deps);
    await screen.findByText('No recipes yet.');
    await user.click(screen.getByLabelText('New recipe for'));
    await user.click(await screen.findByRole('button', { name: 'Bun - Plain' }));
    const form = await screen.findByRole('form', { name: 'Recipe for Bun - Plain' });
    expect(form).toBeInTheDocument();
    await user.type(screen.getByLabelText(/This recipe makes/), '10');
    await user.click(screen.getByLabelText('Add ingredient'));
    await user.click(await screen.findByRole('button', { name: 'Flour' }));
    await user.click(screen.getByLabelText('Add ingredient'));
    await user.click(await screen.findByRole('button', { name: 'Sugar' }));
    await user.type(screen.getByLabelText('Quantity of Flour'), '400');
    await user.type(screen.getByLabelText('Quantity of Sugar'), '30');
    // (400 x 85.00 / 25000 + 30 x 4.50 / 1000) / 10 = 14.95 sen -> RM 0.15, against an item cost of RM 0.50
    expect(screen.getByLabelText('Recipe cost')).toHaveTextContent('Recipe cost per piece: RM 0.15');
    expect(screen.getByLabelText('Recipe cost')).toHaveTextContent('Item cost now: RM 0.50');
    expect(screen.getByRole('button', { name: 'Set item cost from recipe' })).toBeDisabled();
    await user.click(screen.getByRole('radio', { name: /When sold/ }));
    await user.click(screen.getByRole('button', { name: 'Save recipe' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Recipe saved.');
    expect((await listRecipes(deps))[0]).toMatchObject({ variantId: 'vb', yieldQty: 10, useMode: 'when_sold' });
    expect((await db.query<{ made_to_order: boolean }>(`select made_to_order from variants where id = 'vb'`)).rows[0]!.made_to_order).toBe(true);
    // The saved lines can come back in another order; that must not count as an unsaved change and keep the button disabled.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Set item cost from recipe' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Set item cost from recipe' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Item cost set to RM 0.15 (was RM 0.50)'));
    expect((await db.query<{ cost_sen: number }>(`select cost_sen from variants where id = 'vb'`)).rows[0]!.cost_sen).toBe(15);
    expect((await db.query(`select 1 from audit_log where action like 'recipe.%'`)).rows.length).toBeGreaterThan(0);
  });

  it('edits and deletes an existing recipe; a bad quantity is refused before the server', async () => {
    const f = await saveIngredient(deps, { name: 'Flour', baseUnit: 'g', purchaseUnitSize: 1000, costPerPurchaseUnitSen: 600 });
    await saveRecipe(deps, { variantId: 'vb', yieldQty: 4, useMode: 'when_baked', lines: [{ ingredientId: f, qty: 200 }] });
    const user = userEvent.setup();
    renderBo(<Recipes />, deps);
    await user.click(await screen.findByRole('button', { name: 'Open recipe Bun - Plain' }));
    await user.clear(screen.getByLabelText('Quantity of Flour'));
    await user.type(screen.getByLabelText('Quantity of Flour'), '1.5');
    await user.click(screen.getByRole('button', { name: 'Save recipe' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/whole quantity/);
    await user.clear(screen.getByLabelText('Quantity of Flour'));
    await user.type(screen.getByLabelText('Quantity of Flour'), '300');
    await user.click(screen.getByRole('button', { name: 'Save recipe' }));
    await waitFor(async () => expect((await listRecipes(deps))[0]!.lines[0]!.qty).toBe(300));
    await user.click(screen.getByRole('button', { name: 'Delete recipe' }));
    await screen.findByText('No recipes yet.');
    expect(await listRecipes(deps)).toEqual([]);
  });

  it('opens on the variant chosen from the catalog', async () => {
    const f = await saveIngredient(deps, { name: 'Milk', baseUnit: 'ml', purchaseUnitSize: 1000, costPerPurchaseUnitSen: 700 });
    await saveRecipe(deps, { variantId: 'vl', yieldQty: 1, useMode: 'when_sold', lines: [{ ingredientId: f, qty: 200 }] });
    setRecipeTarget('vl');
    renderBo(<Recipes />, deps);
    expect(await screen.findByRole('form', { name: 'Recipe for Latte - Hot' })).toBeInTheDocument();
  });

  it('the catalog has a Recipe button on a variant that goes to the recipes screen', async () => {
    const user = userEvent.setup();
    renderBo(<Catalog />, deps);
    await user.click(await screen.findByRole('button', { name: 'Recipe for Bun' }));
    expect(window.location.hash).toBe('#/stock/recipes');
    expect(takeRecipeTarget()).toBe('vb');
  });
});
