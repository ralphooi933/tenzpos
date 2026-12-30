import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PGlite } from '@electric-sql/pglite';
import type { PaymentType } from '../../../src/domain';
import { seedDemo } from '../../../src/counter/db/seed';
import { createPreorder } from '../../../src/counter/services/preorders';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { fullResync } from '../../../src/counter/sync/pull';
import { pushOutbox } from '../../../src/counter/sync/push';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { addUser, sharedServer } from '../../server/harness';
import { cartOf, testDeps } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from '../sync/pgliteTransport';

/* Attack: what the counter screens let a plain cashier do, and whether the shop's records ever get the sale. */

const OWNER = '111111';
const AINA = '222222';
const pg = sharedServer();
let deps: ReturnType<typeof testDeps>;
let server: PGlite;
let device: string;
let aina: string;
let ben: string;

beforeEach(async () => {
  sessionStorage.clear();
  deps = { ...testDeps(), newId: () => randomUUID() } as ReturnType<typeof testDeps>;
  [aina, ben] = (await seedDemo(deps)).staffIds as [string, string];
  server = pg();
  device = await addUser(server, 'device', 'T1');
  await seedServerFromDexie(server, deps.db); // plain staff come out as managers
  await server.query(`update staff set role_id = (select r.id from shop_roles r where r.shop_id = staff.shop_id and r.preset = 'cashier') where id = $1`, [aina]);
  await fullResync(deps, pgliteTransport(server, device));
  await openShift(deps, aina, 10_000);
});
afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

const push = () => pushOutbox(deps, pgliteTransport(server, device), 'T1');
const problems = async () => (await deps.db.syncProblems.toArray()).map((p) => `${p.row.kind}: ${p.error}`);
const serverSales = async () => (await server.query<{ n: number }>('select count(*)::int as n from sales')).rows[0]!.n;

type User = ReturnType<typeof userEvent.setup>;
async function signIn(user: User, pin: string) {
  for (const d of pin) await user.click(await screen.findByRole('button', { name: d }));
  await screen.findByRole('tab', { name: 'Transaction' });
}
async function start(pin: string) {
  const user = userEvent.setup();
  render(<DepsProvider deps={deps}><App /></DepsProvider>);
  await signIn(user, pin);
  return user;
}
async function fillDiscount(user: User, pct: string) {
  const d = within(await screen.findByRole('dialog', { name: 'Discount sale' }));
  await user.click(d.getByRole('button', { name: '%' }));
  await user.type(d.getByLabelText('Percent'), pct);
  await user.type(d.getByLabelText('Reason'), 'friend');
  await user.click(d.getByRole('button', { name: 'Save' }));
}
async function managerPin(user: User) {
  const d = within(await screen.findByRole('dialog', { name: /Ask a manager/ }));
  for (const k of OWNER) await user.click(d.getByRole('button', { name: k }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: /Ask a manager/ })).toBeNull());
}
async function payByCard(user: User) {
  await user.click(await screen.findByRole('button', { name: /^Pay RM/ }));
  await user.click(await screen.findByRole('button', { name: 'Card' }));
  await user.click(screen.getByRole('button', { name: /^Complete/ }));
  await screen.findByRole('dialog', { name: 'Receipt' });
}
const discounted = async (user: User) => {
  await user.click(await screen.findByRole('tab', { name: 'Sell' }));
  await user.click(await screen.findByRole('button', { name: /^Butter Croissant RM 4\.50$/ }));
  await user.click(screen.getByRole('button', { name: 'Discount sale' }));
  await fillDiscount(user, '50');
};

describe('manual discounts by a plain cashier', () => {
  it('approved by the owner and paid at once: the shop records it', async () => {
    const user = await start(AINA);
    await discounted(user);
    await managerPin(user);
    await payByCard(user);
    await push();
    expect(await problems()).toEqual([]);
    expect(await serverSales()).toBe(1);
  }, 60_000);

  it('F: approved, then the cashier looks at another tab and comes back: the sale must still reach the shop', async () => {
    const user = await start(AINA);
    await discounted(user);
    await managerPin(user);
    await user.click(screen.getByRole('tab', { name: 'Transaction' }));
    await user.click(await screen.findByRole('tab', { name: 'Sell' }));
    await payByCard(user);
    await push();
    expect(await problems()).toEqual([]);
    expect(await serverSales()).toBe(1);
  }, 60_000);

  it('F: collecting a pre-order: a discount needs a manager, and the sale must reach the shop', async () => {
    await createPreorder(deps, {
      requestId: randomUUID(), staffId: aina, customerName: 'Siti', phone: '0123456789', pickupAt: '2026-11-20T02:00:00.000Z', notes: '',
      cart: cartOf([{ variantId: 'cake6', qty: 1 }], null), payment: 'later',
    });
    const user = await start(AINA);
    await user.click(await screen.findByRole('button', { name: /Collect & pay/ }));
    await user.click(await screen.findByRole('button', { name: 'Discount sale' }));
    await fillDiscount(user, '90');
    const asked = screen.queryByRole('dialog', { name: /Ask a manager/ }) !== null;
    if (asked) await managerPin(user);
    await user.click(await screen.findByRole('button', { name: 'Card' }));
    await user.click(within(screen.getByRole('dialog', { name: 'Collect & pay' })).getByRole('button', { name: 'Collect & pay' }));
    await screen.findByRole('dialog', { name: 'Receipt' });
    await push();
    const got = { asked, problems: await problems(), sales: await serverSales() };
    expect(got).toEqual({ asked: true, problems: [], sales: 1 });
  }, 60_000);

  it('F: a manager leaves a discounted cart and locks: the next cashier does not sell with that discount', async () => {
    const user = await start('333333');
    await discounted(user); // Ben is a manager: no PIN asked
    await user.click(screen.getByRole('tab', { name: 'Settings' }));
    await user.click(await screen.findByRole('button', { name: /^Lock/ }));
    await signIn(user, AINA);
    await user.click(screen.getByRole('tab', { name: 'Sell' }));
    await payByCard(user);
    await push();
    expect(await problems()).toEqual([]);
    expect((await deps.db.sales.toArray())[0]!.staffId).toBe(aina);
    expect(ben).not.toBe(aina);
  }, 60_000);
});

describe('a discount approved for one bill, used on another', () => {
  beforeEach(async () => {
    await server.query(`update staff set role_id = (select r.id from shop_roles r where r.shop_id = staff.shop_id and r.preset = 'supervisor') where id = $1`, [ben]);
    await fullResync(deps, pgliteTransport(server, device)).catch(async () => { await push(); await fullResync(deps, pgliteTransport(server, device)); });
  });

  it('F: a supervisor (20% at most) gives RM 2.00 off a big bill, then the big item is taken off', async () => {
    const user = await start('333333');
    await user.click(await screen.findByRole('tab', { name: 'Sell' }));
    await user.click(await screen.findByRole('button', { name: /^Butter Croissant RM 4\.50$/ }));
    await user.click(await screen.findByRole('button', { name: /^Chocolate Muffin RM 5\.50$/ }));
    await user.click(screen.getByRole('button', { name: 'Discount sale' }));
    const d = within(await screen.findByRole('dialog', { name: 'Discount sale' }));
    for (const k of '200') await user.click(d.getByRole('button', { name: k }));
    await user.type(d.getByLabelText('Reason'), 'regular');
    await user.click(d.getByRole('button', { name: 'Save' }));
    expect(screen.queryByRole('dialog', { name: /Ask a manager/ })).toBeNull(); // RM 2.00 of RM 10.00: 20%
    await user.click(screen.getByRole('button', { name: 'Edit Chocolate Muffin' }));
    await user.click(await screen.findByRole('button', { name: 'Remove' }));
    // RM 2.00 of RM 4.50 is 44%: a manager is asked when the sale is paid.
    await user.click(await screen.findByRole('button', { name: /^Pay RM/ }));
    await user.click(await screen.findByRole('button', { name: 'Card' }));
    await user.click(screen.getByRole('button', { name: /^Complete/ }));
    await managerPin(user);
    await screen.findByRole('dialog', { name: 'Receipt' });
    await push();
    expect(await problems()).toEqual([]);
    expect(await serverSales()).toBe(1);
  }, 60_000);

  it('F: the bill is emptied and the next customer starts: the old discount is gone', async () => {
    const user = await start('333333');
    await user.click(await screen.findByRole('tab', { name: 'Sell' }));
    await user.click(await screen.findByRole('button', { name: /^Butter Croissant RM 4\.50$/ }));
    await user.click(screen.getByRole('button', { name: 'Discount sale' }));
    await fillDiscount(user, '20');
    await user.click(screen.getByRole('button', { name: 'Edit Butter Croissant' }));
    await user.click(await screen.findByRole('button', { name: 'Remove' }));
    await user.click(await screen.findByRole('button', { name: /^Chocolate Muffin RM 5\.50$/ }));
    expect((await screen.findByRole('button', { name: /^Pay RM/ })).textContent).toMatch(/5\.50/);
  }, 60_000);
});

describe('a cash-kind payment type of the shop (e.g. foreign cash)', () => {
  it('F: the refund box and the receipt on the screen say what is recorded', async () => {
    const usd = { id: 'c0ffee00-0000-4000-8000-000000000001', name: 'Foreign cash', kind: 'cash', active: true, needsReference: false, opensDrawer: true, sortOrder: 9 } as PaymentType;
    await deps.db.paymentTypes.put(usd);
    await deps.db.variants.update('muffin', { priceSen: 103 });
    const { sale } = await completeSale(deps, { requestId: randomUUID(), staffId: aina, cart: cartOf([{ variantId: 'muffin', qty: 3 }], usd.id), tenderedSen: 500 });
    const user = await start(AINA);
    await user.click(screen.getByRole('tab', { name: 'Transaction' }));
    await user.click(await screen.findByRole('button', { name: new RegExp(sale.receiptNo) }));
    await user.click(await screen.findByRole('button', { name: 'Refund' }));
    const dlg = within(await screen.findByRole('dialog', { name: 'Refund' }));
    await user.click(dlg.getByRole('button', { name: /^More/ }));
    expect(dlg.getByTestId('refund-total')).toHaveTextContent('RM 1.05');
  }, 60_000);

  it('F: the receipt shown after the sale names the payment type and the change', async () => {
    const usd = { id: 'c0ffee00-0000-4000-8000-000000000001', name: 'Foreign cash', kind: 'cash', active: true, needsReference: false, opensDrawer: true, sortOrder: 9 } as PaymentType;
    await deps.db.paymentTypes.put(usd);
    const user = await start(AINA);
    await user.click(await screen.findByRole('tab', { name: 'Sell' }));
    await user.click(await screen.findByRole('button', { name: /^Butter Croissant RM 4\.50$/ }));
    await user.click(screen.getByRole('button', { name: /^Pay RM/ }));
    await user.click(await screen.findByRole('button', { name: 'Foreign cash' }));
    const pay = within(screen.getByRole('dialog', { name: 'Payment' }));
    for (const k of '500') await user.click(pay.getAllByRole('button', { name: k })[0]!);
    await user.click(pay.getByRole('button', { name: /^Complete/ }));
    const text = (await screen.findByTestId('receipt')).textContent!;
    expect(text).toContain('Foreign cash');
    expect(text).not.toContain('c0ffee00');
  }, 60_000);
});
