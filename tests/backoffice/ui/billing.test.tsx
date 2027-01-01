import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Billing } from '../../../src/backoffice/ui/screens/Billing';
import { BillingBanner } from '../../../src/backoffice/ui/components/BillingBanner';
import { Shell } from '../../../src/backoffice/ui/Shell';
import { ShopProvider, type ShopValue } from '../../../src/backoffice/ui/ShopContext';
import { GatewayError } from '../../../src/backoffice/data/gateway';
import type { Whoami } from '../../../src/backoffice/services/auth';
import { billingEnabled, billingState, trialDaysLeft } from '../../../src/backoffice/services/billing';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner, NOW, renderBo } from '../helpers';

afterEach(() => {
  cleanup();
  window.location.hash = '';
  window.history.replaceState(null, '', '/');
});

const SHOP = '00000000-0000-4000-8000-000000000001';
const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000).toISOString();

const who = (over: Partial<Whoami> = {}): Whoami => ({
  role: 'owner',
  ownerExists: true,
  shopId: SHOP,
  shopName: 'Kopi Corner',
  plan: 'trial',
  planStatus: 'trialing',
  trialEndsAt: day(10),
  currentPeriodEnd: null,
  canSync: true,
  shops: [{ id: SHOP, name: 'Kopi Corner', role: 'owner' }],
  ...over,
});

const value = (w: Whoami, over: Partial<ShopValue> = {}): ShopValue => ({
  shopId: w.shopId,
  shopName: w.shopName,
  whoami: w,
  billingOn: true,
  readOnly: w.canSync === false,
  refresh: async () => undefined,
  switchShop: async () => undefined,
  ...over,
});

describe('billing logic', () => {
  it('counts trial days left, rounding up and never below zero', () => {
    expect(trialDaysLeft(day(10), NOW)).toBe(10);
    expect(trialDaysLeft(new Date(NOW.getTime() + 3_600_000).toISOString(), NOW)).toBe(1);
    expect(trialDaysLeft(day(-3), NOW)).toBe(0);
    expect(trialDaysLeft(null, NOW)).toBeNull();
  });

  it('picks the banner for each plan state', () => {
    const s = (w: Whoami, on = true) => billingState(w, NOW, on);
    expect(s(who())).toMatchObject({ banner: 'trial', trialDaysLeft: 10, lapsed: false });
    expect(s(who({ trialEndsAt: day(-2) }))).toMatchObject({ banner: 'trial-ended', lapsed: false });
    expect(s(who({ trialEndsAt: day(-9), canSync: false }))).toMatchObject({ banner: 'lapsed', lapsed: true });
    expect(s(who({ plan: 'starter', planStatus: 'active', currentPeriodEnd: day(20) }))).toMatchObject({ banner: 'none', subscribed: true });
    expect(s(who({ plan: 'starter', planStatus: 'past_due', currentPeriodEnd: day(-1) }))).toMatchObject({ banner: 'past-due' });
    expect(s(who({ plan: 'pro', planStatus: 'canceled', currentPeriodEnd: day(5) }))).toMatchObject({ banner: 'canceled' });
    expect(s(who({ plan: 'starter', planStatus: 'canceled', canSync: false }))).toMatchObject({ banner: 'lapsed', lapsed: true });
  });

  it('shows nothing at all in self-host mode', () => {
    expect(billingEnabled({ billingMode: 'selfhost' })).toBe(false);
    expect(billingEnabled({})).toBe(true);
    expect(billingState(who({ canSync: false }), NOW, false)).toEqual({ trialDaysLeft: null, lapsed: false, banner: 'none', subscribed: false });
    expect(billingState(who({ plan: 'selfhost', planStatus: 'active', canSync: true }), NOW, true).banner).toBe('none');
  });
});

describe('billing screens', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  const calls: Array<{ fn: string; body: unknown }> = [];
  const redirects: string[] = [];
  let invokeResult: () => unknown;

  beforeEach(async () => {
    db = server();
    const owner = await bootOwner(db);
    calls.length = 0;
    redirects.length = 0;
    invokeResult = () => ({ url: 'https://checkout.stripe.com/c/abc' });
    deps = {
      ...owner.deps,
      gw: {
        ...owner.deps.gw,
        invoke: (async (fn: string, body: unknown) => {
          calls.push({ fn, body });
          return invokeResult();
        }) as BoDeps['gw']['invoke'],
      },
      redirect: (u) => void redirects.push(u),
    };
  });

  const renderBilling = (w: Whoami, over: Partial<ShopValue> = {}) =>
    renderBo(
      <ShopProvider value={value(w, over)}>
        <Billing />
      </ShopProvider>,
      deps,
    );

  it('shows the plan, status, trial days left and period end', () => {
    renderBilling(who({ currentPeriodEnd: day(30) }));
    expect(screen.getByRole('heading', { name: 'Billing' })).toBeInTheDocument();
    expect(screen.getByText('Free trial')).toBeInTheDocument();
    expect(screen.getByText('Trialing')).toBeInTheDocument();
    expect(screen.getByText(/10 days left/)).toBeInTheDocument();
    expect(screen.getByText('Current period ends').nextSibling).toHaveTextContent(/2026/);
  });

  it('paying Starter by card calls billing-checkout with the product and method, then redirects to its url', async () => {
    const user = userEvent.setup();
    renderBilling(who());
    await user.click((await screen.findAllByRole('button', { name: 'Pay RM348 by card' }))[0]!);
    expect(calls).toEqual([{ fn: 'billing-checkout', body: { shop_id: SHOP, product: 'starter', method: 'card' } }]);
    expect(redirects).toEqual(['https://checkout.stripe.com/c/abc']);
  });

  it('paying Pro by FPX asks for the bank method', async () => {
    const user = userEvent.setup();
    renderBilling(who());
    await user.click(await screen.findByRole('button', { name: 'Pay RM708 by FPX bank transfer' }));
    expect(calls).toEqual([{ fn: 'billing-checkout', body: { shop_id: SHOP, product: 'pro', method: 'bank' } }]);
    expect(redirects).toHaveLength(1);
  });

  it('shows the limits in use, and offers the free bookkeeping trial', async () => {
    renderBilling(who());
    expect(await screen.findByText('0 of 6 used')).toBeInTheDocument();
    expect(screen.getByText(/of 3 used/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try bookkeeping free for 14 days' })).toBeInTheDocument();
    expect(screen.getByText(/FPX does not/)).toBeInTheDocument();
  });

  it('says so when the person cancelled at Stripe, and confirms nothing was charged', () => {
    window.history.replaceState(null, '', '/backoffice.html?billing=cancel#/billing');
    renderBilling(who());
    expect(screen.getByRole('status')).toHaveTextContent('Checkout was cancelled. You have not been charged.');
    window.history.replaceState(null, '', '/');
  });

  it('thanks the person who comes back after paying', () => {
    window.history.replaceState(null, '', '/backoffice.html?billing=success#/billing');
    renderBilling(who({ plan: 'starter', planStatus: 'active', trialEndsAt: null, currentPeriodEnd: day(20) }));
    expect(screen.getByRole('status')).toHaveTextContent('Thank you. Your subscription is active.');
    window.history.replaceState(null, '', '/');
  });

  it('an active subscriber sees Manage billing, which opens the portal', async () => {
    const user = userEvent.setup();
    invokeResult = () => ({ url: 'https://billing.stripe.com/p/xyz' });
    renderBilling(who({ plan: 'starter', planStatus: 'active', trialEndsAt: null, currentPeriodEnd: day(20) }));
    expect(screen.queryByRole('button', { name: /^Pay / })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Manage billing' }));
    expect(calls).toEqual([{ fn: 'billing-portal', body: { shop_id: SHOP } }]);
    expect(redirects).toEqual(['https://billing.stripe.com/p/xyz']);
  });

  it('shows a readable error and does not redirect when checkout fails or returns no url', async () => {
    const user = userEvent.setup();
    renderBilling(who());
    invokeResult = () => {
      throw new GatewayError('other', 'Already subscribed. Use Manage billing.');
    };
    await user.click((await screen.findAllByRole('button', { name: 'Pay RM348 by card' }))[0]!);
    expect(await screen.findByRole('alert')).toHaveTextContent('Already subscribed');
    invokeResult = () => ({});
    await user.click(screen.getAllByRole('button', { name: 'Pay RM348 by card' })[0]!);
    expect(await screen.findByRole('alert')).toHaveTextContent(/not available/i);
    invokeResult = () => ({ url: 'javascript:alert(1)' });
    await user.click(screen.getAllByRole('button', { name: 'Pay RM348 by card' })[0]!);
    expect(redirects).toEqual([]);
  });

  it('a manager is told only the owner can pay, with no buttons', () => {
    renderBilling(who({ shops: [{ id: SHOP, name: 'Kopi Corner', role: 'manager' }] }));
    expect(screen.getByText(/Only the shop owner/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('self-host hides the billing screen content, its nav entry and every banner', () => {
    window.location.hash = '#/dashboard';
    const w = who({ canSync: false });
    const off = value(w, { billingOn: false, readOnly: false });
    renderBo(
      <ShopProvider value={off}>
        <Shell onSignOut={() => {}} />
      </ShopProvider>,
      { ...deps, billingMode: 'selfhost' },
    );
    expect(document.querySelector('nav a[href="#/billing"]')).toBeNull();
    expect(screen.queryByTestId('paywall-banner')).toBeNull();
    expect(screen.queryByText(/trial/i)).toBeNull();
  });

  it('hosted shows a Billing link in the nav', () => {
    window.location.hash = '#/dashboard';
    renderBo(
      <ShopProvider value={value(who())}>
        <Shell onSignOut={() => {}} />
      </ShopProvider>,
      deps,
    );
    expect(document.querySelector('nav a[href="#/billing"]')).not.toBeNull();
  });

  describe('banners', () => {
    const banner = (w: Whoami, on = true) =>
      renderBo(
        <ShopProvider value={value(w, { billingOn: on })}>
          <BillingBanner />
        </ShopProvider>,
        deps,
      );

    it('says how many trial days are left', () => {
      // deps.now is the fixed test clock (NOW)
      banner(who({ trialEndsAt: day(4) }));
      expect(screen.getByRole('status')).toHaveTextContent('Free trial: 4 days left');
    });

    it('shows the paywall when lapsed', () => {
      banner(who({ plan: 'starter', planStatus: 'past_due', currentPeriodEnd: day(-20), canSync: false }));
      expect(screen.getByTestId('paywall-banner')).toHaveTextContent(/read-only/);
      expect(screen.getByRole('link', { name: 'Billing' })).toHaveAttribute('href', '#/billing');
    });

    it('warns about a failed payment within grace', () => {
      banner(who({ plan: 'starter', planStatus: 'past_due', currentPeriodEnd: day(-2) }));
      expect(screen.getByRole('status')).toHaveTextContent(/payment failed/i);
    });

    it('shows nothing for an active subscription, or when billing is off', () => {
      const { unmount } = banner(who({ plan: 'pro', planStatus: 'active', currentPeriodEnd: day(100) }));
      expect(screen.queryByRole('status')).toBeNull();
      unmount();
      banner(who({ canSync: false }), false);
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });

  describe('read-only while lapsed', () => {
    const lapsed = who({ plan: 'starter', planStatus: 'canceled', currentPeriodEnd: day(-30), canSync: false });

    it('disables the save actions of a writing screen but keeps the nav and Billing usable', async () => {
      window.location.hash = '#/staff';
      renderBo(
        <ShopProvider value={value(lapsed)}>
          <Shell onSignOut={() => {}} />
        </ShopProvider>,
        deps,
      );
      expect(screen.getByTestId('paywall-banner')).toBeInTheDocument();
      expect(await screen.findByRole('button', { name: 'Add staff' })).toBeDisabled();
      expect(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Settings' })).toBeEnabled(); // Billing is in it
      expect(document.querySelector('nav a[href="#/billing"]')).not.toBeNull();
      expect(screen.getByRole('button', { name: 'Sign out' })).toBeEnabled();
    });

    it('leaves the Billing screen live so the owner can subscribe', async () => {
      window.location.hash = '#/billing';
      renderBo(
        <ShopProvider value={value(lapsed)}>
          <Shell onSignOut={() => {}} />
        </ShopProvider>,
        deps,
      );
      expect((await screen.findAllByRole('button', { name: 'Pay RM348 by card' }))[0]).toBeEnabled();
    });

    it('an active shop is never frozen', async () => {
      window.location.hash = '#/staff';
      renderBo(
        <ShopProvider value={value(who({ plan: 'starter', planStatus: 'active', currentPeriodEnd: day(20) }))}>
          <Shell onSignOut={() => {}} />
        </ShopProvider>,
        deps,
      );
      expect(await screen.findByRole('button', { name: 'Add staff' })).toBeEnabled();
    });
  });

  it('returning from Stripe with ?billing=success shows a thank-you note', () => {
    window.history.replaceState(null, '', '/?billing=success');
    renderBilling(who({ plan: 'starter', planStatus: 'active', currentPeriodEnd: day(30) }));
    expect(screen.getByRole('status')).toHaveTextContent(/subscription is active/i);
  });
});
