import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { seedDemo } from '../../../src/counter/db/seed';
import { openShift } from '../../../src/counter/services/shift';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { testDeps } from '../helpers';

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

async function setup() {
  const deps = testDeps();
  await seedDemo(deps);
  const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
  await openShift(deps, aina.id, 10000);
  await deps.db.itemAddons.bulkAdd([
    { id: 'milk', itemId: 'croissant', name: 'Milk', priceSen: 100, sortOrder: 1, active: true },
    { id: 'shot', itemId: 'croissant', name: 'Extra shot', priceSen: 250, sortOrder: 2, active: true },
    { id: 'off', itemId: 'croissant', name: 'Retired', priceSen: 50, sortOrder: 3, active: false },
  ]);
  await deps.db.items.update('muffin', { ingredients: 'Flour, eggs, cocoa.' });
  const user = userEvent.setup();
  render(
    <DepsProvider deps={deps}>
      <App />
    </DepsProvider>,
  );
  for (const d of '222222') await user.click(screen.getByRole('button', { name: d }));
  await screen.findByRole('heading', { name: 'Sell' });
  return { deps, user };
}

describe('sell screen add-ons and ingredients', () => {
  it('an item with add-ons opens a sheet; picking add-ons and a quantity adds one priced line', async () => {
    const { user } = await setup();
    await user.click(await screen.findByRole('button', { name: /^Butter Croissant RM 4\.50$/ }));
    const sheet = screen.getByRole('dialog', { name: 'Butter Croissant' });
    expect(within(sheet).queryByText('Retired')).not.toBeInTheDocument(); // inactive add-ons are not offered
    expect(within(sheet).getByText('+RM 1.00')).toBeInTheDocument();
    await user.click(within(sheet).getByRole('checkbox', { name: /Milk/ }));
    await user.click(within(sheet).getByRole('checkbox', { name: /Extra shot/ }));
    await user.click(within(sheet).getByRole('button', { name: 'More' }));
    const add = within(sheet).getByRole('button', { name: /Add to cart/ });
    expect(add).toHaveTextContent('RM 16.00'); // 2 x (4.50 + 1.00 + 2.50)
    await user.click(add);

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const cart = screen.getByTestId('cart');
    const lines = within(cart).getAllByTestId('cart-line');
    expect(lines).toHaveLength(1);
    expect(within(lines[0]!).getByTestId('cart-line-addons')).toHaveTextContent('+ Milk, + Extra shot');
    expect(within(cart).getByTestId('cart-total')).toHaveTextContent('RM 16.00');
  });

  it('the same item with other add-ons is a separate line; the same add-ons merge', async () => {
    const { user } = await setup();
    const addOne = async (names: RegExp[]) => {
      await user.click(await screen.findByRole('button', { name: /^Butter Croissant RM 4\.50$/ }));
      const sheet = screen.getByRole('dialog', { name: 'Butter Croissant' });
      for (const n of names) await user.click(within(sheet).getByRole('checkbox', { name: n }));
      await user.click(within(sheet).getByRole('button', { name: /Add to cart/ }));
    };
    await addOne([]);
    await addOne([/Milk/]);
    await addOne([/Milk/]);
    const lines = within(screen.getByTestId('cart')).getAllByTestId('cart-line');
    expect(lines).toHaveLength(2);
    expect(within(lines[0]!).queryByTestId('cart-line-addons')).not.toBeInTheDocument(); // one-line rule holds without add-ons
    expect(within(screen.getByTestId('cart')).getByTestId('cart-total')).toHaveTextContent('RM 15.50'); // 4.50 + 2 x 5.50
  });

  it('cancelling the sheet adds nothing, and an item without add-ons still adds in one tap', async () => {
    const { user } = await setup();
    await user.click(await screen.findByRole('button', { name: /^Butter Croissant RM 4\.50$/ }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));
    expect(within(screen.getByTestId('cart')).queryAllByTestId('cart-line')).toHaveLength(0);
    await user.click(await screen.findByRole('button', { name: /^Gift Box M RM 45\.00$/ }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(within(screen.getByTestId('cart')).getAllByTestId('cart-line')).toHaveLength(1);
  });

  it('the i button shows ingredients without adding to the cart; tiles without ingredients have none', async () => {
    const { user } = await setup();
    expect(screen.queryByRole('button', { name: 'Ingredients of Gift Box M' })).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Ingredients of Chocolate Muffin' }));
    const d = screen.getByRole('dialog', { name: 'Chocolate Muffin: ingredients' });
    expect(within(d).getByText('Flour, eggs, cocoa.')).toBeInTheDocument();
    expect(within(screen.getByTestId('cart')).queryAllByTestId('cart-line')).toHaveLength(0);
    await user.click(within(d).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('an item whose variants need picking and has add-ons shows the variant choice in the sheet', async () => {
    const { deps, user } = await setup();
    await deps.db.variants.update('cake8', { itemId: 'cake' }); // cake already has 6" and 8"
    await deps.db.itemAddons.add({ id: 'cand', itemId: 'cake', name: 'Candle', priceSen: 200, sortOrder: 1, active: true });
    await user.click(await screen.findByRole('button', { name: /^Cake from RM 68\.00$/ }));
    const sheet = screen.getByRole('dialog', { name: 'Cake' });
    await user.click(within(sheet).getByRole('button', { name: /^Cake 8" RM 98\.00$/ }));
    await user.click(within(sheet).getByRole('checkbox', { name: /Candle/ }));
    await user.click(within(sheet).getByRole('button', { name: /Add to cart/ }));
    expect(within(screen.getByTestId('cart')).getByTestId('cart-total')).toHaveTextContent('RM 100.00');
  });
});
