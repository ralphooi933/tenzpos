import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { seedDemo } from '../../../src/counter/db/seed';
import type { PrintService } from '../../../src/counter/printing/service';
import { ownKeyFor } from '../../../src/counter/services/approvalKeys';
import { hashPin } from '../../../src/counter/services/pin';
import { openShift } from '../../../src/counter/services/shift';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { PrintProvider } from '../../../src/counter/ui/PrintContext';
import { grantManager, testDeps } from '../helpers';

/* Attack on the screens: lock, restart, a person switched off, the printed bill and archived items. */
beforeEach(() => sessionStorage.clear());
afterEach(() => { cleanup(); sessionStorage.clear(); });
type User = ReturnType<typeof userEvent.setup>;

const signIn = async (user: User, pin: string) => {
  for (const d of pin) await user.click(await screen.findByRole('button', { name: d }));
  await screen.findByRole('tab', { name: 'Sell' });
  await user.click(screen.getByRole('tab', { name: 'Sell' }));
};
const printed: Array<{ totalSen: number }> = [];
const print = new Proxy({}, { get: (_t, k) => vi.fn(async (x: { totalSen: number }) => { if (k === 'printBill') printed.push(x); return k === 'isConfigured' ? false : undefined; }) }) as unknown as PrintService;
const show = (deps: ReturnType<typeof testDeps>) => render(<DepsProvider deps={deps}><PrintProvider service={print}><App /></PrintProvider></DepsProvider>);

async function start(tables = false) {
  const deps = testDeps();
  const [aina, ben] = (await seedDemo(deps)).staffIds as [string, string];
  await deps.db.staff.update(aina, { roleId: undefined });
  await grantManager(deps, ben);
  await openShift(deps, ben, 10_000);
  if (tables) {
    await deps.db.settings.update('settings', { orderTypes: ['takeaway', 'dine_in'] });
    await deps.db.floorAreas.add({ id: 'a', name: 'Inside', sortOrder: 0 });
    await deps.db.floorTables.add({ id: 't1', areaId: 'a', name: '5', seats: 4, posX: 0, posY: 0 });
  }
  return { deps, user: userEvent.setup(), aina, ben, view: show(deps) };
}
const croissant = /^Butter Croissant RM 4\.50$/;
const add = async (user: User) => user.click(await screen.findByRole('button', { name: croissant }));
const discount = async (user: User, pct = '50') => {
  await user.click(screen.getByRole('button', { name: 'Discount sale' }));
  const d = within(await screen.findByRole('dialog', { name: 'Discount sale' }));
  await user.click(d.getByRole('button', { name: '%' }));
  await user.type(d.getByLabelText('Percent'), pct);
  await user.type(d.getByLabelText('Reason'), 'friend');
  await user.click(d.getByRole('button', { name: 'Save' }));
};
const payCard = async (user: User) => {
  await user.click(screen.getByRole('button', { name: /^Pay RM/ }));
  await user.click(await screen.findByRole('button', { name: 'Card' }));
  await user.click(screen.getByRole('button', { name: /^Complete/ }));
};
const idle = (deps: ReturnType<typeof testDeps>) => { deps.advance(6 * 60_000); fireEvent(window, new Event('focus')); };
const signedOut = () => waitFor(() => expect(screen.queryByRole('tab', { name: 'Sell' })).toBeNull());

describe('restart and lock', () => {
  it('after a restart nobody is signed in, and the PIN brings back the key that signs their own discount', async () => {
    const { deps, user, ben, view } = await start();
    await signIn(user, '333333');
    await add(user);
    await discount(user);
    await waitFor(() => expect(screen.getByRole('button', { name: /^Pay RM/ })).toHaveTextContent('2.25'));
    view.unmount();
    deps.advance(60_000);
    show(deps);
    await signedOut();
    await signIn(user, '333333');
    expect(ownKeyFor(deps, ben)!.at).toBe(deps.now().getTime());
    expect(screen.getByRole('button', { name: /^Pay RM/ })).toHaveTextContent('2.25');
    await payCard(user);
    await waitFor(async () => expect(await deps.db.sales.count()).toBe(1));
  }, 60_000);

  it('locks with the payment box open, records nothing, and the sale is still there', async () => {
    const { deps, user } = await start();
    await signIn(user, '222222');
    await add(user);
    await user.click(screen.getByRole('button', { name: /^Pay RM/ }));
    await screen.findByRole('dialog', { name: 'Payment' });
    idle(deps);
    await signedOut();
    expect(screen.queryByRole('dialog', { name: 'Payment' })).toBeNull();
    expect(await deps.db.sales.count()).toBe(0);
    await signIn(user, '222222');
    await payCard(user);
    await waitFor(async () => expect(await deps.db.sales.count()).toBe(1));
  }, 60_000);

  it('a table round being typed is still there after the lock', async () => {
    const { deps, user } = await start(true);
    await signIn(user, '333333');
    await user.click(screen.getByRole('tab', { name: 'Tables' }));
    await user.click(await screen.findByRole('button', { name: 'Table 5, free' }));
    await user.click(screen.getByRole('button', { name: 'Open order' }));
    await add(user); await add(user);
    await screen.findByRole('button', { name: 'Add to table 5' });
    idle(deps);
    await signedOut();
    for (const d of '333333') await user.click(await screen.findByRole('button', { name: d }));
    await screen.findByRole('tab', { name: 'Sell' });
    expect(screen.queryByRole('button', { name: 'Add to table 5' })).toBeInTheDocument();
  }, 60_000);

  it('locks when the signed-in person\'s PIN was changed at the back office', async () => {
    const { deps, user, ben } = await start();
    await signIn(user, '333333');
    await deps.db.staff.update(ben, { pin: await hashPin('987654', 1000) });
    await signedOut();
  }, 60_000);
});

describe('people switched off and archived items', () => {
  it('a manager switched off after approving a discount is not enough at payment', async () => {
    const { deps, user, ben } = await start();
    await signIn(user, '222222');
    await add(user);
    await discount(user);
    const d = within(await screen.findByRole('dialog', { name: /Ask a manager/ }));
    for (const k of '333333') await user.click(d.getByRole('button', { name: k }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Ask a manager/ })).toBeNull());
    await deps.db.staff.update(ben, { active: false });
    await payCard(user);
    expect(await screen.findByRole('dialog', { name: /Ask a manager/ })).toBeInTheDocument();
    expect(await deps.db.sales.count()).toBe(0);
  }, 60_000);

  it('an item archived while in the cart is named, and cannot be sold until taken off', async () => {
    const { deps, user } = await start();
    await signIn(user, '333333');
    await add(user);
    await user.click(await screen.findByRole('button', { name: /^Blueberry Muffin|^.*Muffin RM/ }));
    await deps.db.variants.update('croissant', { active: false });
    expect(await screen.findByText(/no longer available/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Pay/ })).toBeDisabled();
  }, 60_000);

  it('Print bill at a table prints the amount Pay all then takes, for an archived item', async () => {
    const { deps, user } = await start(true);
    await signIn(user, '333333');
    await user.click(screen.getByRole('tab', { name: 'Tables' }));
    await user.click(await screen.findByRole('button', { name: 'Table 5, free' }));
    await user.click(screen.getByRole('button', { name: 'Open order' }));
    await add(user); await add(user);
    await user.click(screen.getByRole('button', { name: 'Add to table 5' }));
    await user.click(await screen.findByRole('button', { name: /^Table 5, .*9\.00 open/ }));
    await deps.db.variants.update('croissant', { active: false, priceSen: 999 });
    printed.length = 0;
    await user.click(screen.getByRole('button', { name: 'Print bill' }));
    await waitFor(() => expect(printed).toHaveLength(1));
    await user.click(screen.getByRole('button', { name: 'Pay all' }));
    await user.click(await screen.findByRole('button', { name: 'Card' }));
    await user.click(screen.getByRole('button', { name: /^Complete/ }));
    await waitFor(async () => expect(await deps.db.sales.count()).toBe(1));
    const sale = (await deps.db.sales.toArray())[0]!;
    expect([printed[0]!.totalSen, sale.summary.totalSen, sale.queueNo]).toEqual([900, 900, 'T1-001']);
  }, 60_000);
});
