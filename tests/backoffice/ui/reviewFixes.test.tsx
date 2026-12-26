import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../../../src/backoffice/ui/App';
import { BillingBanner } from '../../../src/backoffice/ui/components/BillingBanner';
import { Billing } from '../../../src/backoffice/ui/screens/Billing';
import { ShopProvider, type ShopValue } from '../../../src/backoffice/ui/ShopContext';
import { whoami, type Whoami } from '../../../src/backoffice/services/auth';
import { isStripeUrl, startCheckout } from '../../../src/backoffice/services/billing';
import type { BoDeps } from '../../../src/backoffice/deps';
import { addShop, addUser, DEFAULT_SHOP, sharedServer } from '../../server/harness';
import { addFreshUser, bootOwner, NOW, renderBo, testBoDeps } from '../helpers';

afterEach(() => {
  cleanup();
  window.location.hash = '';
  window.history.replaceState(null, '', '/');
});

const withRpc = (deps: BoDeps, hook: (name: string) => void | Promise<void>): BoDeps => ({
  ...deps,
  gw: { ...deps.gw, rpc: async (name: string, args?: Record<string, unknown>) => (await hook(name), deps.gw.rpc(name, args)) } as BoDeps['gw'],
});

describe('Stripe redirect allowlist', () => {
  it('accepts only the two Stripe hosts over https with no credentials or port', () => {
    expect(isStripeUrl('https://checkout.stripe.com/c/pay/cs_test_1')).toBe(true);
    expect(isStripeUrl('https://billing.stripe.com/p/session/x')).toBe(true);
    for (const bad of [
      'http://checkout.stripe.com/x',
      'https://evil.example/checkout.stripe.com',
      'https://checkout.stripe.com.evil.example/',
      'https://user:pw@checkout.stripe.com/',
      'https://checkout.stripe.com:8443/',
      'https://stripe.com/',
      'https://js.stripe.com/',
      'javascript:alert(1)',
      'not a url',
    ]) {
      expect(isStripeUrl(bad), bad).toBe(false);
    }
  });

  it('startCheckout refuses any other url the edge function returns', async () => {
    const deps = {
      gw: { invoke: async () => ({ url: 'https://phish.example/pay' }) },
      now: () => NOW,
    } as unknown as BoDeps;
    await expect(startCheckout(deps, DEFAULT_SHOP, 'starter', 'card')).rejects.toThrow(/not available/);
  });
});

describe('back office review fixes', () => {
  let db: PGlite;
  const server = sharedServer();
  beforeEach(() => {
    db = server();
  });

  async function signIn(user: ReturnType<typeof userEvent.setup>, email: string) {
    await user.type(await screen.findByLabelText('Email'), email);
    await user.type(screen.getByLabelText('Password'), 'pw');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
  }

  it('a failed invite lookup shows a retry, never "Name your shop"; retry then finds the invite', async () => {
    const owner = await bootOwner(db);
    const hire = await addFreshUser(db, false);
    await db.query(`insert into shop_invites (shop_id, email, role, invited_by) values ($1, $2, 'manager', $3)`, [DEFAULT_SHOP, hire.email, owner.userId]);
    let failing = true;
    const deps = withRpc(testBoDeps(db, { userId: null }), (name) => {
      if (name === 'my_invites' && failing) throw new Error('network down');
    });
    const user = userEvent.setup();
    renderBo(<App />, deps);
    await signIn(user, hire.email);
    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not check your invitations/);
    expect(screen.queryByRole('heading', { name: 'Name your shop' })).toBeNull();
    expect((await db.query(`select 1 from shops`)).rows).toHaveLength(1);
    failing = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await user.click(await screen.findByRole('button', { name: 'Join Test shop' }));
    expect(await screen.findByRole('navigation', { name: 'Main' })).toBeInTheDocument();
  });

  it('a manager gets the back office without Billing; staff are told to use the tablet', async () => {
    const manager = await addUser(db, 'manager');
    const staff = await addUser(db, 'staff');
    const mDeps = testBoDeps(db, { userId: manager });
    expect((await whoami(mDeps)).role).toBe('manager');
    renderBo(<App />, mDeps);
    const nav = within(await screen.findByRole('navigation', { name: 'Main' }));
    expect(nav.getByText('Manager')).toBeInTheDocument();
    expect(nav.queryByRole('link', { name: 'Billing' })).toBeNull();
    cleanup();
    const sDeps = testBoDeps(db, { userId: staff });
    expect((await whoami(sDeps)).role).toBe('staff');
    renderBo(<App />, sDeps);
    expect(await screen.findByRole('heading', { name: 'Use the tablet' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Main' })).toBeNull();
  });

  describe('switching shops', () => {
    let deps: BoDeps;
    beforeEach(async () => {
      const owner = await bootOwner(db);
      deps = owner.deps;
      const other = await addShop(db, 'Second Branch');
      await db.query('insert into shop_members (shop_id, user_id, role) values ($1, $2, $3)', [other, owner.userId, 'owner']);
      await db.query(`select set_config('app.default_shop', $1, false)`, [other]);
      await db.query(`insert into staff (id, name, role, pin, active) values ('own-b', 'Branch Owner', 'owner', '{}', true)`);
      await db.query(`select set_config('app.default_shop', $1, false)`, [DEFAULT_SHOP]);
    });

    it('disables the switcher while a switch runs and ignores a second switch', async () => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((r) => (release = r));
      let sets = 0;
      const slow = withRpc(deps, async (name) => {
        if (name === 'set_active_shop') {
          sets++;
          await gate;
        }
      });
      const user = userEvent.setup();
      renderBo(<App />, slow);
      const select = (await screen.findByLabelText('Switch shop')) as HTMLSelectElement;
      await user.selectOptions(select, 'Second Branch');
      await waitFor(() => expect(select).toBeDisabled());
      // The old shop stays on screen until the switch finished.
      expect(within(screen.getByRole('navigation', { name: 'Main' })).getByText('Test shop', { selector: 'p' })).toBeInTheDocument();
      release();
      await waitFor(() => expect(within(screen.getByRole('navigation', { name: 'Main' })).getByText('Second Branch', { selector: 'p' })).toBeInTheDocument());
      expect(select).toBeEnabled();
      expect(sets).toBe(1);
    });

    it('keeps the old shop, shows the error, and puts the server back when the fresh whoami fails', async () => {
      let setCalls: string[] = [];
      let whoamiFails = false;
      const flaky = withRpc(deps, (name) => {
        if (name === 'set_active_shop') setCalls.push(name);
        if (name === 'bo_whoami' && whoamiFails) throw new Error('boom');
      });
      const user = userEvent.setup();
      renderBo(<App />, flaky);
      const select = await screen.findByLabelText('Switch shop');
      whoamiFails = true;
      await user.selectOptions(select, 'Second Branch');
      expect(await screen.findByText(/Could not switch shop/)).toBeInTheDocument();
      whoamiFails = false;
      expect(within(screen.getByRole('navigation', { name: 'Main' })).getByText('Test shop', { selector: 'p' })).toBeInTheDocument();
      expect((select as HTMLSelectElement).value).toBe(DEFAULT_SHOP);
      expect(setCalls).toHaveLength(2); // the switch and the way back
      expect((await whoami(deps)).shopId).toBe(DEFAULT_SHOP);
    });
  });

  describe('billing display guards', () => {
    const who = (over: Partial<Whoami> = {}): Whoami => ({
      role: 'owner', ownerExists: true, shopId: DEFAULT_SHOP, shopName: 'K', plan: 'trial', planStatus: 'trialing',
      trialEndsAt: null, currentPeriodEnd: null, canSync: true, shops: [{ id: DEFAULT_SHOP, name: 'K', role: 'owner' }], ...over,
    });
    const value = (w: Whoami, refresh = async () => undefined): ShopValue => ({
      shopId: w.shopId, shopName: w.shopName, whoami: w, billingOn: true, readOnly: false, refresh, switchShop: async () => undefined,
    });

    it('whoami drops a trialEndsAt that is not a date', async () => {
      const owner = await bootOwner(db);
      await db.query(`update shops set trial_ends_at = null`);
      const bad = { ...owner.deps, gw: { ...owner.deps.gw, rpc: async () => ({ role: 'owner', shopId: DEFAULT_SHOP, trialEndsAt: 'garbage', planStatus: 'trialing', plan: 'trial', shops: [] }) } } as unknown as BoDeps;
      expect((await whoami(bad)).trialEndsAt).toBeNull();
    });

    it('the trial banner never prints "null days"', () => {
      renderBo(
        <ShopProvider value={value(who())}>
          <BillingBanner />
        </ShopProvider>,
        testBoDeps(db, { userId: null }),
      );
      expect(screen.getByRole('status')).toHaveTextContent('Free trial.');
      expect(screen.getByRole('status').textContent).not.toMatch(/null/);
    });

    it('?billing=success is only a note: it asks the server for the plan and does not claim success', async () => {
      window.history.replaceState(null, '', '/?billing=success');
      let refreshed = 0;
      renderBo(
        <ShopProvider value={value(who({ trialEndsAt: new Date(NOW.getTime() + 86_400_000).toISOString() }), async () => void refreshed++)}>
          <Billing />
        </ShopProvider>,
        testBoDeps(db, { userId: null }),
      );
      await waitFor(() => expect(refreshed).toBe(1));
      expect(screen.getByRole('status')).toHaveTextContent(/being confirmed/i);
      expect(screen.queryByText(/subscription is active/i)).toBeNull();
    });
  });
});
