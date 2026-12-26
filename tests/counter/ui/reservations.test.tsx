import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { seedDemo } from '../../../src/counter/db/seed';
import { openShift } from '../../../src/counter/services/shift';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { testDeps, grantManager } from '../helpers';

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

async function setup(manager = true) {
  const deps = testDeps();
  await seedDemo(deps);
  const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
  if (manager) await grantManager(deps, aina.id);
  await openShift(deps, aina.id, 10000);
  await deps.db.settings.update('settings', { orderTypes: ['takeaway', 'dine_in'] });
  await deps.db.floorAreas.add({ id: 'a', name: 'Inside', sortOrder: 0 });
  await deps.db.floorTables.add({ id: 't1', areaId: 'a', name: '5', seats: 4, posX: 0, posY: 0 });
  const user = userEvent.setup();
  render(
    <DepsProvider deps={deps}>
      <App />
    </DepsProvider>,
  );
  for (const d of '222222') await user.click(screen.getByRole('button', { name: d }));
  await screen.findByRole('heading', { name: 'Sell' });
  await user.click(await screen.findByRole('tab', { name: 'Bookings' }));
  await screen.findByRole('heading', { name: 'Reservations' });
  return { deps, user };
}

describe('reservations at the counter', () => {
  it('books, takes a deposit, seats at a table and takes it off the bill', async () => {
    const { deps, user } = await setup();
    await user.click(screen.getByRole('button', { name: 'New reservation' }));
    const form = screen.getByRole('dialog', { name: 'New reservation' });
    await user.type(within(form).getByLabelText('Name'), 'Mei');
    await user.type(within(form).getByLabelText('Phone'), '0123456789');
    await user.selectOptions(within(form).getByLabelText('Table'), '5');
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('012-***-6789')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Take deposit' }));
    const dep = screen.getByRole('dialog', { name: 'Deposit from Mei' });
    for (const k of ['2', '0', '0', '0']) await user.click(within(dep).getByRole('button', { name: k }));
    await user.click(within(dep).getByRole('button', { name: 'Cash' }));
    await user.click(within(dep).getByRole('button', { name: 'Take deposit' }));
    const slip = await screen.findByRole('dialog', { name: 'Deposit receipt' });
    expect(within(slip).getByTestId('deposit-slip').textContent).toContain('RM 20.00');
    await user.click(within(slip).getByRole('button', { name: 'Done' }));

    await user.click(screen.getByRole('button', { name: 'Seat' }));
    // The table's order opens on the Sell screen.
    await user.click(await screen.findByRole('button', { name: /^Butter Croissant RM 4\.50$/ }));
    await user.click(screen.getByRole('button', { name: 'Add to table 5' }));
    await user.click(await screen.findByRole('button', { name: /^Table 5, .*open/ }));
    await user.click(screen.getByRole('button', { name: /^Pay all|^Take payment|^Pay/ }));
    expect((await screen.findByTestId('deposit-split')).textContent).toContain('Give back RM 15.50');
    await user.click(screen.getByRole('button', { name: /^Complete/ }));
    await user.click(await screen.findByRole('button', { name: 'Done' }));
    const sale = (await deps.db.sales.toArray())[0]!;
    expect(sale).toMatchObject({ depositSen: 450, depositReturnedSen: 1550, paymentMethod: 'cash' });
    expect((await deps.db.reservations.toArray())[0]!.deposits[0]!.status).toBe('applied');
  });

  it('does not offer a table\'s deposit on a walk-in sale', async () => {
    const { deps, user } = await setup();
    const at = deps.now().toISOString();
    const held = (id: string, tableId: string | null, name: string) => ({
      id, tableId, name, phoneMask: null, partySize: 2, at, note: '', status: 'seated', createdAt: at, createdBy: 'x',
      deposits: [{ id: `d-${id}`, sen: 2000, method: 'cash', status: 'held', receiptNo: 'T1-D1', takenAt: at }],
    });
    await deps.db.reservations.bulkAdd([held('r1', 't1', 'Mei'), held('r2', null, 'Raj')] as never);
    await user.click(screen.getByRole('tab', { name: 'Sell' }));
    await user.click(await screen.findByRole('button', { name: /^Butter Croissant RM 4\.50$/ }));
    await user.click(screen.getByRole('button', { name: /^Charge|^Pay/ }));
    expect(await screen.findByRole('button', { name: /Deposit RM 20\.00 · Raj/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Deposit RM 20\.00 · Mei/ })).not.toBeInTheDocument();
  });

  it('asks a manager before a cashier may see a booking phone', async () => {
    const { deps, user } = await setup(false);
    const at = deps.now().toISOString();
    await deps.db.reservations.add({
      id: 'r1', tableId: null, name: 'Mei', phoneMask: '012-***-6789', partySize: 2, at, note: '', status: 'booked',
      createdAt: at, createdBy: 'x', deposits: [],
    } as never);
    await user.click(await screen.findByRole('button', { name: 'Show phone' }));
    expect(await screen.findByRole('dialog', { name: 'Ask a manager' })).toBeInTheDocument();
  });

  it('asks a manager before keeping a no-show deposit', async () => {
    const { user } = await setup();
    await user.click(screen.getByRole('button', { name: 'New reservation' }));
    const form = screen.getByRole('dialog', { name: 'New reservation' });
    await user.type(within(form).getByLabelText('Name'), 'Raj');
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: 'Take deposit' }));
    const dep = screen.getByRole('dialog', { name: 'Deposit from Raj' });
    for (const k of ['5', '0', '0']) await user.click(within(dep).getByRole('button', { name: k }));
    await user.click(within(dep).getByRole('button', { name: 'Cash' }));
    await user.click(within(dep).getByRole('button', { name: 'Take deposit' }));
    await user.click(within(await screen.findByRole('dialog', { name: 'Deposit receipt' })).getByRole('button', { name: 'Done' }));
    await user.click(screen.getByRole('button', { name: 'No-show' }));
    await user.click(within(screen.getByRole('dialog', { name: 'No-show' })).getByRole('button', { name: 'Keep deposit' }));
    expect(screen.getByRole('dialog', { name: 'Allow keeping the deposit' })).toBeInTheDocument();
    for (const d of '111111') await user.click(screen.getByRole('button', { name: d }));
    expect(await screen.findByText('No-show', { selector: 'span' })).toBeInTheDocument();
    expect(screen.getByText(/Kept/)).toBeInTheDocument();
  });
});
