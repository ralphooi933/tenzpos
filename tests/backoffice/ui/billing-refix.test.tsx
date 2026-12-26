// @vitest-environment jsdom
// What the owner can do on the Billing page when a card failed or is ending (finding R1), and with a payment left open (R8).
import '../../setup-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Billing } from '../../../src/backoffice/ui/screens/Billing';
import { BoDepsProvider } from '../../../src/backoffice/ui/BoDepsContext';
import { ShopProvider, type ShopValue } from '../../../src/backoffice/ui/ShopContext';
import type { BoDeps } from '../../../src/backoffice/deps';

afterEach(cleanup);
const NOW = new Date('2027-06-01T04:00:00Z');
const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000).toISOString();

/** As bo_billing_status and bo_whoami answer for a Starter shop with a card subscription that is not cancelled. */
function show(planStatus: string, paidUntil: string, ending: boolean, more: object = {}) {
  const asked: unknown[] = [];
  const books = { product: null, paidUntil: null, nextProduct: null, card: false, trialUntil: null, trialOpen: false, on: false };
  const status = {
    plan: 'starter', paidUntil, nextPlan: null, card: true, cardProblem: planStatus === 'past_due' ? 'failed' : ending ? 'ending' : null, edition: 'full', maxOutlets: 1, maxDevices: 2, outlets: 1, devices: 1, foundingUntil: null,
    prices: { event: 2000, starter: 34800, pro: 70800, books: 22800, books_plus: 46800 }, books, invoices: [], laterPlan: null, over: null, secondSubscription: false, ...more,
  };
  const deps = { gw: { rpc: async () => status, invoke: async (_fn: string, body: unknown) => (asked.push(body), { done: 'dropped' }) }, now: () => NOW, redirect: () => {} } as unknown as BoDeps;
  const whoami = {
    role: 'owner', ownerExists: true, shopId: 's', shopName: 'Kopi', plan: 'starter', planStatus, trialEndsAt: null, currentPeriodEnd: paidUntil,
    cancelAtPeriodEnd: ending, canSync: true, shops: [{ id: 's', name: 'Kopi', role: 'owner' }],
  };
  const value = { shopId: 's', shopName: 'Kopi', whoami, billingOn: true, readOnly: false, refresh: async () => undefined, switchShop: async () => undefined } as unknown as ShopValue;
  render(<BoDepsProvider deps={deps}><ShopProvider value={value}><Billing /></ShopProvider></BoDepsProvider>);
  return asked;
}

describe('R1: a card that failed or is ending can be replaced by a bank payment, as the help page says', () => {
  it('failed: the page offers FPX for the year', async () => {
    show('past_due', day(-3), false);
    await screen.findByRole('heading', { name: /Starter, RM/ });
    expect(screen.queryAllByRole('button', { name: /FPX/ }).length).toBeGreaterThan(0);
  });
  it('failed: the page does not say that it renews on a day that has passed', async () => {
    show('past_due', day(-3), false);
    await screen.findByRole('heading', { name: /Starter, RM/ });
    expect(screen.queryByText(/Renews by card on/)).toBeNull();
  });
  it('ending: the page offers FPX for the next year', async () => {
    show('active', day(15), true);
    await screen.findByRole('heading', { name: /Starter, RM/ });
    // (the bookkeeping cards have FPX buttons of their own)
    expect(screen.queryByRole('button', { name: 'Pay the next year by FPX bank transfer' })).not.toBeNull();
  });
});

it('R8: a payment page left open is said, and can be dropped', async () => {
  const asked = show('active', day(100), false, { openPayment: true, maxDevices: 2, maxOutlets: 1 });
  fireEvent.click(await screen.findByRole('button', { name: 'Drop the unfinished payment' }));
  await waitFor(() => expect(asked).toEqual([{ shop_id: 's', drop: true }]));
});
