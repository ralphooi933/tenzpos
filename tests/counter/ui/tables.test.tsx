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

async function setup(dineIn: boolean) {
  const deps = testDeps();
  await seedDemo(deps);
  const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
  await grantManager(deps, aina.id);
  await openShift(deps, aina.id, 10000);
  if (dineIn) await deps.db.settings.update('settings', { orderTypes: ['takeaway', 'dine_in'] });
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
  return { deps, user };
}

const croissant = /^Butter Croissant RM 4\.50$/;

describe('tables at the counter', () => {
  it('shows nothing of tables while dine-in is off', async () => {
    await setup(false);
    expect(screen.queryByRole('tab', { name: 'Tables' })).toBeNull();
  });

  it('opens an order, voids with a reason, splits and pays the rest', async () => {
    const { deps, user } = await setup(true);
    await user.click(await screen.findByRole('tab', { name: 'Tables' }));
    await user.click(await screen.findByRole('button', { name: 'Table 5, free' }));
    await user.click(screen.getByRole('button', { name: 'Open order' }));
    for (let i = 0; i < 3; i++) await user.click(await screen.findByRole('button', { name: croissant }));
    await user.click(screen.getByRole('button', { name: 'Add to table 5' }));
    await user.click(await screen.findByRole('button', { name: /^Table 5, .*13\.50 open/ }));

    await user.click(screen.getByRole('button', { name: 'Void Butter Croissant' }));
    const voiding = screen.getByRole('dialog', { name: 'Void Butter Croissant' });
    await user.clear(within(voiding).getByLabelText('Quantity'));
    await user.type(within(voiding).getByLabelText('Quantity'), '1');
    await user.type(within(voiding).getByLabelText('Reason'), 'fell');
    await user.click(within(voiding).getByRole('button', { name: 'Void item' }));
    expect(await screen.findByText(/Items RM\s?9\.00/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Split by item' }));
    await user.click(screen.getByRole('button', { name: 'More Butter Croissant' }));
    await user.click(screen.getByRole('button', { name: /Pay these items/ }));
    await user.click(await screen.findByRole('button', { name: 'Card' }));
    await user.click(screen.getByRole('button', { name: /^Complete/ }));
    await user.click(await screen.findByRole('button', { name: 'Done' }));
    expect(await screen.findByText(/Items RM\s?4\.50/)).toBeInTheDocument();
    const sales = await deps.db.sales.toArray();
    expect(sales.map((s) => [s.orderType, s.summary.totalSen])).toEqual([['dine_in', 450]]);
    expect(sales[0]!.openOrderItems).toHaveLength(1);
  });
});
