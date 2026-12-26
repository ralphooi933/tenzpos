import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Ingredients } from '../../../src/backoffice/ui/screens/Ingredients';
import { NAV, ROUTES } from '../../../src/backoffice/ui/routes';
import type { BoDeps } from '../../../src/backoffice/deps';
import { listIngredients, moveIngredient, saveIngredient } from '../../../src/backoffice/services/ingredients';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

describe('ingredients screen', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
  });

  it('is a writing route under Stock gated by the stock permission', () => {
    expect(ROUTES.find((r) => r.path === '/stock/ingredients')).toMatchObject({ writes: true, permission: 'stock' });
    expect(JSON.stringify(NAV)).toContain('/stock/ingredients');
  });

  it('adds an ingredient, stocks it in by purchase units, disposes, adjusts, and flags low stock', async () => {
    const user = userEvent.setup();
    renderBo(<Ingredients />, deps);
    await screen.findByText('No ingredients yet.');
    await user.click(screen.getByRole('button', { name: '+ New ingredient' }));
    const form = screen.getByRole('form', { name: 'Ingredient form' });
    await user.type(within(form).getByLabelText('Name'), 'Bread flour');
    await user.type(within(form).getByLabelText('Low-stock level'), '5000');
    await user.type(within(form).getByLabelText('Bought as (for example 25 kg bag)'), '25 kg bag');
    await user.clear(within(form).getByLabelText('Units in one purchase unit'));
    await user.type(within(form).getByLabelText('Units in one purchase unit'), '25000');
    await user.clear(within(form).getByLabelText('Cost of one purchase unit (RM)'));
    await user.type(within(form).getByLabelText('Cost of one purchase unit (RM)'), '85');
    await user.click(within(form).getByRole('button', { name: 'Save ingredient' }));
    expect(await screen.findByText('Bread flour')).toBeInTheDocument();
    expect(screen.getByText('Low')).toBeInTheDocument(); // 0 on hand is at or below 5,000

    await user.click(screen.getByRole('button', { name: 'Stock in Bread flour' }));
    await user.type(screen.getByLabelText(/Purchase units received/), '2');
    await user.click(screen.getByRole('button', { name: 'Save entry' }));
    await waitFor(() => expect(screen.getAllByText('50,000 g').length).toBeGreaterThan(0));
    expect(screen.queryByText('Low')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Dispose Bread flour' }));
    await user.type(screen.getByLabelText('Quantity'), '1.5kg');
    await user.click(screen.getByRole('button', { name: 'Save entry' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/reason/i);
    await user.type(screen.getByLabelText('Reason'), 'spilled');
    await user.click(screen.getByRole('button', { name: 'Save entry' }));
    await waitFor(() => expect(screen.getAllByText('48,500 g').length).toBeGreaterThan(0));

    await user.click(screen.getByRole('button', { name: 'Adjust Bread flour' }));
    await user.type(screen.getByLabelText('Change (use - to take away)'), '-48600');
    await user.type(screen.getByLabelText('Reason'), 'recount');
    await user.click(screen.getByRole('button', { name: 'Save entry' }));
    expect(await screen.findByText('Negative stock')).toBeInTheDocument();
    const rows = (await db.query<{ type: string; qty: number }>(`select type, qty::int from ingredient_movements order by created_at, id`)).rows;
    expect(rows).toEqual([
      { type: 'supplier_in', qty: 50000 }, { type: 'disposal', qty: -1500 }, { type: 'adjustment', qty: -48600 },
    ]);
    await user.click(screen.getByLabelText('Low stock only'));
    expect(screen.getByText('Bread flour')).toBeInTheDocument();
  });

  it('hides switched-off ingredients unless asked, and the low filter narrows the list', async () => {
    const a = await saveIngredient(deps, { name: 'Sugar', baseUnit: 'g', lowStockThreshold: 100 });
    await saveIngredient(deps, { name: 'Salt', baseUnit: 'g', lowStockThreshold: 0, active: false });
    await moveIngredient(deps, { ingredientId: a, kind: 'stock_in', qty: 5000 });
    const b = await saveIngredient(deps, { name: 'Yeast', baseUnit: 'g', lowStockThreshold: 100 });
    await moveIngredient(deps, { ingredientId: b, kind: 'stock_in', qty: 50 });
    const user = userEvent.setup();
    renderBo(<Ingredients />, deps);
    await screen.findByText('Sugar');
    expect(screen.queryByText('Salt')).toBeNull();
    await user.click(screen.getByLabelText('Show ingredients switched off'));
    expect(await screen.findByText('Salt')).toBeInTheDocument();
    await user.click(screen.getByLabelText('Low stock only'));
    expect(screen.queryByText('Sugar')).toBeNull();
    expect(screen.getByText('Yeast')).toBeInTheDocument();
    expect((await listIngredients(deps)).length).toBe(3);
  });

  it('shows the server refusal when the unit is changed on a used ingredient', async () => {
    const id = await saveIngredient(deps, { name: 'Milk', baseUnit: 'ml' });
    await moveIngredient(deps, { ingredientId: id, kind: 'stock_in', qty: 1000 });
    const user = userEvent.setup();
    renderBo(<Ingredients />, deps);
    await user.click(await screen.findByRole('button', { name: 'Edit Milk' }));
    await user.selectOptions(screen.getByLabelText('Unit'), 'g');
    await user.click(screen.getByRole('button', { name: 'Save ingredient' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });
});
