import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { seedDemo } from '../../../src/counter/db/seed';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { testDeps, grantManager } from '../helpers';

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

type User = ReturnType<typeof userEvent.setup>;

async function setup(member: { points?: number; creditSen?: number } = {}) {
  const deps = testDeps();
  await seedDemo(deps);
  const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
  await grantManager(deps, aina.id);
  await openShift(deps, aina.id, 10000);
  await deps.db.loyaltySettings.put({ id: 'loyalty', enabled: true, earnPointsPerRm: 1, redeemPointsPerRm: 100, minRedeemPoints: 100, expiryMonths: null });
  await deps.db.members.put({
    id: 'm1',
    name: 'Aisyah Rahman',
    phoneMask: '012-***-6789',
    phone: '+60123456789',
    tierId: null,
    pointsBalance: member.points ?? 0,
    creditBalanceSen: member.creditSen ?? 0,
    active: true,
  });
  // Synced already: the full phone is not kept once the server has the member.
  await deps.db.members.update('m1', { phone: undefined });
  const user = userEvent.setup();
  render(
    <DepsProvider deps={deps}>
      <App />
    </DepsProvider>,
  );
  for (const d of '222222') await user.click(screen.getByRole('button', { name: d }));
  await screen.findByRole('heading', { name: 'Sell' });
  return { deps, user, aina };
}

const croissant = /^Butter Croissant RM 4\.50$/;

async function twoCroissants(user: User) {
  await user.click(await screen.findByRole('button', { name: croissant }));
  await user.click(await screen.findByRole('button', { name: croissant }));
}

async function pickMember(user: User, query: string) {
  await user.click(screen.getByRole('button', { name: 'Add member' }));
  const dlg = await screen.findByRole('dialog', { name: 'Add member' });
  await user.type(within(dlg).getByLabelText('Phone or name'), query);
  await user.click(await within(dlg).findByRole('button', { name: /Aisyah Rahman/ }));
  return screen.findByRole('dialog', { name: 'Member' });
}

describe('member dialog at the counter', () => {
  it('shows a member by name with only the masked phone, never the full number', async () => {
    const { user } = await setup({ points: 300 });
    await user.click(screen.getByRole('button', { name: 'Add member' }));
    const dlg = await screen.findByRole('dialog', { name: 'Add member' });
    await user.type(within(dlg).getByLabelText('Phone or name'), 'aisyah');
    const hit = await within(dlg).findByRole('button', { name: /Aisyah Rahman/ });
    expect(hit).toHaveTextContent('012-***-6789');
    expect(hit).toHaveTextContent('300 pts');
    expect(document.body.textContent).not.toMatch(/0123456789|123456789/);
  });

  it('finds a member by the last four digits offline, and says a full number needs a connection', async () => {
    const { user } = await setup();
    await user.click(screen.getByRole('button', { name: 'Add member' }));
    const dlg = await screen.findByRole('dialog', { name: 'Add member' });
    const box = within(dlg).getByLabelText('Phone or name');
    await user.type(box, '6789');
    expect(await within(dlg).findByRole('button', { name: /Aisyah Rahman/ })).toBeInTheDocument();
    await user.clear(box);
    await user.type(box, '012-345 6789');
    expect(await within(dlg).findByText(/needs a connection/)).toBeInTheDocument();
    expect(within(dlg).queryByRole('button', { name: /Aisyah Rahman/ })).toBeNull();
  });

  it('limits redemption to the points held and the bill, and applies the discount to the total', async () => {
    const { user } = await setup({ points: 250 });
    await twoCroissants(user); // RM 9.00
    const dlg = await pickMember(user, 'aisyah');
    expect(within(dlg).getByTestId('member-points')).toHaveTextContent('250');
    // 100 points = RM1; the most is the 250 held (worth RM2.50, under the RM9.00 bill).
    await user.click(within(dlg).getByRole('button', { name: 'Use 250' }));
    expect(within(dlg).getByTestId('redeem-value')).toHaveTextContent('Takes RM 2.50 off');
    await user.click(within(dlg).getByRole('button', { name: 'Done' }));
    expect(within(screen.getByTestId('cart')).getByTestId('cart-total')).toHaveTextContent('RM 6.50');
  });

  it('refuses to redeem more than the member holds (the box clamps) and under the minimum', async () => {
    const { user } = await setup({ points: 250 });
    await twoCroissants(user);
    const dlg = await pickMember(user, 'aisyah');
    const box = within(dlg).getByLabelText('Points to redeem');
    await user.type(box, '900');
    expect((box as HTMLInputElement).value).toBe('250');
    await user.clear(box);
    await user.type(box, '50');
    expect(within(dlg).getByRole('alert')).toHaveTextContent('at least 100');
  });

  it('offers no redemption when the member has fewer points than the minimum', async () => {
    const { user } = await setup({ points: 40 });
    await twoCroissants(user);
    const dlg = await pickMember(user, 'aisyah');
    expect(within(dlg).queryByLabelText('Points to redeem')).not.toBeInTheDocument();
    expect(within(dlg).getByText(/at least 100 points/)).toBeInTheDocument();
  });

  it('shows points owed and allows no redemption while the balance is negative', async () => {
    const { user } = await setup({ points: -30 });
    await twoCroissants(user);
    const dlg = await pickMember(user, 'aisyah');
    expect(within(dlg).getByText('Points owed')).toBeInTheDocument();
    expect(within(dlg).getByTestId('member-points')).toHaveTextContent('30');
    expect(within(dlg).queryByLabelText('Points to redeem')).not.toBeInTheDocument();
    expect(within(dlg).getByText(/Owes 30 points/)).toBeInTheDocument();
  });

  it('marks balances as unconfirmed while a sale for the member is still queued', async () => {
    const { user, deps, aina } = await setup({ points: 300 });
    await completeSale(deps, {
      requestId: 'q1',
      staffId: aina.id,
      cart: { lines: [{ lineId: 'l1', variantId: 'croissant', qty: 1, manualDiscount: null }], cartManualDiscount: null, voucherCode: null, paymentMethod: 'card', memberId: 'm1' },
      tenderedSen: null,
    });
    await twoCroissants(user);
    const dlg = await pickMember(user, 'aisyah');
    expect(within(dlg).getByTestId('member-provisional')).toBeInTheDocument();
    // 300 + 4 earned on the queued RM4.50 sale
    expect(within(dlg).getByTestId('member-points')).toHaveTextContent('304');
  });
});

describe('paying with store credit', () => {
  async function toPayment(user: User, creditSen: number) {
    await twoCroissants(user); // RM 9.00
    const dlg = await pickMember(user, 'aisyah');
    await user.click(within(dlg).getByRole('button', { name: 'Done' }));
    await user.click(screen.getByRole('button', { name: /^Pay RM/ }));
    return screen.getByRole('dialog', { name: 'Payment' });
  }

  it('offers store credit only when the member has enough, and completes the sale on credit', async () => {
    const { user, deps } = await setup({ creditSen: 1000 });
    const pay = await toPayment(user, 1000);
    await user.click(await within(pay).findByRole('button', { name: 'Store credit' }));
    await user.click(within(pay).getByRole('button', { name: 'Complete sale' }));
    await screen.findByRole('dialog', { name: 'Receipt' });
    const sale = (await deps.db.sales.toArray())[0]!;
    expect(sale).toMatchObject({ paymentMethod: 'credit', creditUsedSen: 900, memberId: 'm1' });
    expect(screen.getByRole('dialog', { name: 'Receipt' })).toHaveTextContent(/Store credit balance/);
  });

  it('does not offer store credit when the credit is short of the total', async () => {
    const { user } = await setup({ creditSen: 500 });
    const pay = await toPayment(user, 500);
    await within(pay).findByRole('button', { name: 'Cash' });
    expect(within(pay).queryByRole('button', { name: 'Store credit' })).not.toBeInTheDocument();
  });
});

describe('refund to store credit', () => {
  it('offers Store credit for a member sale and not for a sale without a member', async () => {
    const { user, deps, aina } = await setup({ creditSen: 0 });
    const base = { cartManualDiscount: null, voucherCode: null, paymentMethod: 'card' as const };
    await completeSale(deps, { requestId: 'a', staffId: aina.id, cart: { ...base, lines: [{ lineId: 'l1', variantId: 'croissant', qty: 1, manualDiscount: null }], memberId: 'm1' }, tenderedSen: null });
    await completeSale(deps, { requestId: 'b', staffId: aina.id, cart: { ...base, lines: [{ lineId: 'l1', variantId: 'croissant', qty: 1, manualDiscount: null }] }, tenderedSen: null });
    await user.click(screen.getByRole('tab', { name: 'Transaction' }));
    const open = async (receipt: string) => {
      await user.click(await screen.findByRole('button', { name: new RegExp(receipt) }));
      const detail = await screen.findByRole('dialog', { name: new RegExp(`Sale ${receipt}`) });
      await user.click(within(detail).getByRole('button', { name: 'Refund' }));
      return screen.findByRole('dialog', { name: 'Refund' });
    };
    const withMember = await open('T1-000001');
    expect(within(withMember).getByRole('button', { name: 'Store credit' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await user.keyboard('{Escape}');
    const without = await open('T1-000002');
    expect(within(without).queryByRole('button', { name: 'Store credit' })).not.toBeInTheDocument();
  });
});
