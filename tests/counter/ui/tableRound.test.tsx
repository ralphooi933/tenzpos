import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { seedDemo } from '../../../src/counter/db/seed';
import type { PrintService } from '../../../src/counter/printing/service';
import { openShift } from '../../../src/counter/services/shift';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { PrintProvider } from '../../../src/counter/ui/PrintContext';
import { testDeps } from '../helpers';

/* The table round being typed, across a lock. */
beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  sessionStorage.clear();
});
const print = new Proxy({}, { get: () => vi.fn(async () => undefined) }) as unknown as PrintService;
type User = ReturnType<typeof userEvent.setup>;

const tap = async (user: User, pin: string) => {
  for (const d of pin) await user.click(await screen.findByRole('button', { name: d }));
  await screen.findByRole('tab', { name: 'Sell' });
};

async function typedRound() {
  const deps = testDeps();
  const [, ben] = (await seedDemo(deps)).staffIds as [string, string];
  await openShift(deps, ben, 10_000);
  await deps.db.settings.update('settings', { orderTypes: ['takeaway', 'dine_in'] });
  await deps.db.floorAreas.add({ id: 'a', name: 'Inside', sortOrder: 0 });
  await deps.db.floorTables.add({ id: 't1', areaId: 'a', name: '5', seats: 4, posX: 0, posY: 0 });
  render(
    <DepsProvider deps={deps}>
      <PrintProvider service={print}>
        <App />
      </PrintProvider>
    </DepsProvider>,
  );
  const user = userEvent.setup();
  await tap(user, '333333');
  await user.click(screen.getByRole('tab', { name: 'Tables' }));
  await user.click(await screen.findByRole('button', { name: 'Table 5, free' }));
  await user.click(screen.getByRole('button', { name: 'Open order' }));
  await user.click(await screen.findByRole('button', { name: /^Butter Croissant RM 4\.50$/ }));
  return { deps, user };
}
const lock = async (deps: ReturnType<typeof testDeps>) => {
  deps.advance(6 * 60_000);
  fireEvent(window, new Event('focus'));
  await waitFor(() => expect(screen.queryByRole('tab', { name: 'Sell' })).toBeNull());
};

describe('a table round across a lock', () => {
  it('is there for whoever signs in next, and is sent to the table', async () => {
    const { deps, user } = await typedRound();
    await lock(deps);
    await tap(user, '222222');
    await user.click(await screen.findByRole('button', { name: 'Add to table 5' }));
    await waitFor(async () => expect((await deps.db.openOrders.toArray()).map((o) => o.lines.length)).toEqual([1]));
    expect(sessionStorage.getItem('tableRound')).toBeNull();
    expect(sessionStorage.getItem('tableRoundCart')).toBeNull();
  }, 60_000);

  it('is dropped when the person leaves it, and never becomes the counter sale', async () => {
    const { user } = await typedRound();
    await user.click(screen.getByRole('button', { name: 'Back to tables' }));
    await user.click(screen.getByRole('tab', { name: 'Sell' }));
    expect(screen.queryByRole('button', { name: 'Add to table 5' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Pay/ })).toBeDisabled();
    expect(sessionStorage.getItem('tableRoundCart')).toBeNull();
  }, 60_000);

  it('says so when the order was closed meanwhile, and can go on a new one', async () => {
    const { deps, user } = await typedRound();
    await user.click(screen.getByRole('button', { name: 'Add to table 5' }));
    await user.click(await screen.findByRole('button', { name: /^Table 5, .*open/ }));
    await user.click(screen.getByRole('button', { name: 'Add items' }));
    await user.click(await screen.findByRole('button', { name: /^Butter Croissant RM 4\.50$/ }));
    await lock(deps);
    const [order] = await deps.db.openOrders.toArray();
    await deps.db.openOrders.update(order!.id, { status: 'closed' });
    await tap(user, '333333');
    expect(await screen.findByRole('alert')).toHaveTextContent('was paid or closed');
    await user.click(screen.getByRole('button', { name: 'Put them on a new order' }));
    await user.click(await screen.findByRole('button', { name: 'Add to table 5' }));
    await waitFor(async () => expect(await deps.db.openOrders.where('status').equals('open').count()).toBe(1));
  }, 60_000);
});
