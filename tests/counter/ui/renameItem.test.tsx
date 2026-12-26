import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { seedDemo } from '../../../src/counter/db/seed';
import { openShift } from '../../../src/counter/services/shift';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { testDeps } from '../helpers';

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  sessionStorage.clear();
});

async function setup(pin: string) {
  const deps = testDeps();
  await seedDemo(deps);
  const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
  await openShift(deps, aina.id, 10000);
  const user = userEvent.setup();
  render(
    <DepsProvider deps={deps}>
      <App />
    </DepsProvider>,
  );
  for (const d of pin) await user.click(screen.getByRole('button', { name: d }));
  await screen.findByRole('heading', { name: 'Sell' });
  return { deps, user };
}

const TILE = /^Butter Croissant RM 4\.50$/;

function hold(el: Element, moveBy = 0) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  fireEvent.pointerDown(el, { clientX: 50, clientY: 50, button: 0 });
  if (moveBy) fireEvent.pointerMove(el, { clientX: 50, clientY: 50 + moveBy });
  act(() => void vi.advanceTimersByTime(500));
  vi.useRealTimers();
}

describe('hold an item tile to rename', () => {
  it('opens the rename dialog straight away for the signed-in owner, and saves', async () => {
    const { deps, user } = await setup('111111');
    const tile = await screen.findByRole('button', { name: TILE });
    hold(tile);
    fireEvent.pointerUp(tile);
    fireEvent.click(tile); // the click that ends the hold
    const dialog = await screen.findByRole('dialog', { name: 'Rename item' });
    expect(within(dialog).getByLabelText('Name')).toHaveValue('Butter Croissant');
    expect(within(screen.getByTestId('cart')).queryByText(/Butter Croissant/)).toBeNull();
    const box = within(dialog).getByLabelText('Name');
    await user.clear(box);
    await user.type(box, 'Plain Croissant');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('button', { name: /^Plain Croissant RM 4\.50$/ })).toBeInTheDocument();
    const rows = await deps.db.outbox.where('kind').equals('item_rename').toArray();
    const owner = (await deps.db.staff.toArray()).find((s) => s.role === 'owner')!;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ itemId: 'croissant', name: 'Plain Croissant', approvedBy: owner.id });
  });

  it('asks a cashier for the owner PIN first, then opens the dialog', async () => {
    const { user } = await setup('222222');
    const tile = await screen.findByRole('button', { name: TILE });
    hold(tile);
    fireEvent.pointerUp(tile);
    const pin = await screen.findByRole('dialog', { name: 'Ask a manager to rename an item' });
    expect(screen.queryByRole('dialog', { name: 'Rename item' })).toBeNull();
    for (const d of '111111') await user.click(within(pin).getByRole('button', { name: d }));
    expect(await screen.findByRole('dialog', { name: 'Rename item' })).toBeInTheDocument();
  });

  it('a hold does not add the item, and a plain tap still does', async () => {
    const { user } = await setup('111111');
    const tile = await screen.findByRole('button', { name: TILE });
    hold(tile);
    fireEvent.pointerUp(tile);
    fireEvent.click(tile);
    await screen.findByRole('dialog', { name: 'Rename item' });
    expect(within(screen.getByTestId('cart')).getByTestId('cart-total')).toHaveTextContent('RM 0.00');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(tile);
    expect(within(screen.getByTestId('cart')).getByTestId('cart-total')).toHaveTextContent('RM 4.50');
  });

  it('a hold that turns into a scroll opens nothing, and the tap still adds', async () => {
    const { user } = await setup('111111');
    const tile = await screen.findByRole('button', { name: TILE });
    hold(tile, 30);
    fireEvent.pointerUp(tile);
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(tile);
    expect(within(screen.getByTestId('cart')).getByTestId('cart-total')).toHaveTextContent('RM 4.50');
  });

  it('shows an error for an empty name and for a name used in the same category', async () => {
    const { deps, user } = await setup('111111');
    const tile = await screen.findByRole('button', { name: TILE });
    hold(tile);
    fireEvent.pointerUp(tile);
    const dialog = await screen.findByRole('dialog', { name: 'Rename item' });
    const box = within(dialog).getByLabelText('Name');
    await user.clear(box);
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Enter a name');
    const other = (await deps.db.items.toArray()).find((i) => i.id !== 'croissant' && i.categoryId === 'pastry' && i.active)!;
    await user.type(box, other.name.toLowerCase());
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('already has that name');
    expect(await deps.db.outbox.where('kind').equals('item_rename').count()).toBe(0);
  });
});
