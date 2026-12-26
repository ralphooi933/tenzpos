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

type User = ReturnType<typeof userEvent.setup>;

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

const pad = async (user: User, digits: string, scope?: HTMLElement) => {
  for (const d of digits) await user.click(within(scope ?? screen.getByRole('dialog')).getByRole('button', { name: new RegExp(`^${d}$`) }));
};

async function fillAndSave(user: User, name: string, stock?: string) {
  const dialog = await screen.findByRole('dialog', { name: 'Add item' });
  await user.type(within(dialog).getByLabelText('Name'), name);
  await user.selectOptions(within(dialog).getByLabelText('Category'), within(dialog).getAllByRole('option')[1]!);
  await pad(user, '750', dialog);
  if (stock !== undefined) await user.type(within(dialog).getByLabelText(/Opening stock/), stock);
  await user.click(within(dialog).getByRole('button', { name: 'Save item' }));
}

describe('Add item tile', () => {
  it('is shown to staff, who must enter the owner PIN before the form opens', async () => {
    const { user } = await setup('222222');
    await user.click(await screen.findByRole('button', { name: 'Add item' }));
    expect(screen.queryByRole('dialog', { name: 'Add item' })).toBeNull();
    const pin = screen.getByRole('dialog', { name: 'Ask a manager to add an item' });
    // A staff PIN is not enough.
    for (const d of '222222') await user.click(within(pin).getByRole('button', { name: d }));
    expect(await screen.findByRole('dialog', { name: 'Ask a manager to add an item' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Add item' })).toBeNull();
  });

  it('opens the form after the owner PIN, and the new item is in the grid and sellable', async () => {
    const { deps, user } = await setup('222222');
    await user.click(await screen.findByRole('button', { name: 'Add item' }));
    for (const d of '111111') await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: d }));
    await fillAndSave(user, 'Cheese Tart', '8');
    const tile = await screen.findByRole('button', { name: 'Cheese Tart RM 7.50' });
    expect(screen.queryByRole('dialog', { name: 'Add item' })).toBeNull();
    await user.click(tile);
    expect(within(screen.getByTestId('cart')).getByTestId('cart-total')).toHaveTextContent('RM 7.50');
    expect((await deps.db.outbox.toArray()).map((r) => r.kind)).toEqual(['shift', 'catalog_item', 'stock']);
    // The owner who typed the PIN, not the signed-in staff member, is sent as the approver.
    const owner = (await deps.db.staff.toArray()).find((s) => s.role === 'owner')!;
    const row = (await deps.db.outbox.toArray()).find((r) => r.kind === 'catalog_item')!;
    expect(row.payload).toMatchObject({ approvedBy: owner.id });
  });

  it('sends the signed-in owner as the approver', async () => {
    const { deps, user } = await setup('111111');
    await user.click(await screen.findByRole('button', { name: 'Add item' }));
    await fillAndSave(user, 'Egg Tart');
    await screen.findByRole('button', { name: 'Egg Tart RM 7.50' });
    const owner = (await deps.db.staff.toArray()).find((s) => s.role === 'owner')!;
    const row = (await deps.db.outbox.toArray()).find((r) => r.kind === 'catalog_item')!;
    expect(row.payload).toMatchObject({ approvedBy: owner.id });
  });

  it('skips the PIN when the owner is signed in', async () => {
    await setup('111111');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Add item' }));
    expect(await screen.findByRole('dialog', { name: 'Add item' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Ask a manager to add an item' })).toBeNull();
  });

  it('validates the form before saving', async () => {
    const { deps, user } = await setup('111111');
    await user.click(await screen.findByRole('button', { name: 'Add item' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add item' });
    const save = within(dialog).getByRole('button', { name: 'Save item' });
    await user.click(save);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Enter a name');
    await user.type(within(dialog).getByLabelText('Name'), 'Tart');
    await user.click(save);
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Pick a category');
    await user.selectOptions(within(dialog).getByLabelText('Category'), within(dialog).getAllByRole('option')[1]!);
    await user.click(save);
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Enter a price');
    await pad(user, '500', dialog);
    await user.type(within(dialog).getByLabelText(/Opening stock/), '1.5');
    await user.click(save);
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Opening stock must be a whole number');
    expect(await deps.db.items.filter((i) => i.name === 'Tart').count()).toBe(0);
  });
});
