import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TERMS_VERSION } from '../../../src/shared/terms';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../../../src/backoffice/ui/App';
import { Shell } from '../../../src/backoffice/ui/Shell';
import { ShopProvider, type ShopValue } from '../../../src/backoffice/ui/ShopContext';
import { Team } from '../../../src/backoffice/ui/screens/Team';
import { createShop, myInvites, setActiveShop, whoami } from '../../../src/backoffice/services/auth';
import { inviteMember, listTeam } from '../../../src/backoffice/services/team';
import { ROUTES } from '../../../src/backoffice/ui/routes';
import type { BoDeps } from '../../../src/backoffice/deps';
import { addShop, DEFAULT_SHOP, sharedServer } from '../../server/harness';
import { addFreshUser, bootOwner, renderBo, testBoDeps } from '../helpers';

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

/** A ShopValue from the real whoami, for screens rendered outside App. */
async function shopValue(deps: BoDeps, over: Partial<ShopValue> = {}): Promise<ShopValue> {
  const w = await whoami(deps);
  return { shopId: w.shopId, shopName: w.shopName, whoami: w, billingOn: true, readOnly: false, refresh: async () => undefined, switchShop: async () => undefined, ...over };
}

describe('multi-shop back office', () => {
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

  it('whoami carries the shop, plan and the list of shops', async () => {
    const owner = await bootOwner(db);
    const w = await whoami(owner.deps);
    expect(w).toMatchObject({ role: 'owner', shopId: DEFAULT_SHOP, shopName: 'Test shop', plan: 'trial', planStatus: 'trialing', canSync: true });
    expect(w.shops).toEqual([{ id: DEFAULT_SHOP, name: 'Test shop', role: 'owner' }]);
    expect(w.trialEndsAt).not.toBeNull();
  });

  it('asks before an invitation for the sign-in email becomes a membership', async () => {
    const owner = await bootOwner(db);
    const hire = await addFreshUser(db, false);
    await inviteMember(owner.deps, { shopId: DEFAULT_SHOP, email: ` ${hire.email.toUpperCase()} `, role: 'manager' });
    const deps = testBoDeps(db, { userId: null });
    const user = userEvent.setup();
    renderBo(<App />, deps);
    await signIn(user, hire.email);
    // No "Name your shop" and nothing joined until they say so.
    expect(await screen.findByText('Test shop')).toBeInTheDocument();
    expect((await db.query('select 1 from shop_members where user_id = $1', [hire.userId])).rows).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Join Test shop' }));
    expect(await screen.findByRole('navigation', { name: 'Main' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Name your shop' })).toBeNull();
    expect((await db.query('select role from shop_members where shop_id = $1 order by role', [DEFAULT_SHOP])).rows).toEqual([
      { role: 'manager' },
      { role: 'owner' },
    ]);
    expect((await db.query('select 1 from shop_invites')).rows).toHaveLength(0);
  });

  it('someone invited can still make a shop of their own, before and after joining', async () => {
    const owner = await bootOwner(db);
    const hire = await addFreshUser(db, false);
    await inviteMember(owner.deps, { shopId: DEFAULT_SHOP, email: hire.email, role: 'staff' });
    const deps = testBoDeps(db, { userId: null });
    const user = userEvent.setup();
    renderBo(<App />, deps);
    await signIn(user, hire.email);
    await user.click(await screen.findByRole('button', { name: 'Not now' }));
    expect(await screen.findByRole('heading', { name: 'Name your shop' })).toBeInTheDocument();
    await db.query(`insert into shop_members (shop_id, user_id, role) values ($1, $2, 'staff')`, [DEFAULT_SHOP, hire.userId]);
    cleanup();
    renderBo(<App />, testBoDeps(db, { userId: hire.userId }));
    await user.click(await screen.findByRole('button', { name: 'Not now' }));
    await user.click(await screen.findByRole('button', { name: 'Make my own shop' }));
    expect(await screen.findByRole('heading', { name: 'Name your shop' })).toBeInTheDocument();
  });

  it('an owner removes a person and withdraws an invitation from the Team screen', async () => {
    const owner = await bootOwner(db);
    const hire = await addFreshUser(db, false);
    await db.query(`insert into shop_members (shop_id, user_id, role) values ($1, $2, 'owner')`, [DEFAULT_SHOP, hire.userId]);
    await inviteMember(owner.deps, { shopId: DEFAULT_SHOP, email: 'soon@x.test', role: 'staff' });
    const user = userEvent.setup();
    renderBo(<ShopProvider value={await shopValue(owner.deps)}><Team /></ShopProvider>, owner.deps);
    await user.click(await screen.findByRole('button', { name: `Remove ${hire.email}` }));
    await user.click(screen.getByRole('button', { name: `Yes, remove ${hire.email}` }));
    await waitFor(() => expect(screen.queryByRole('button', { name: `Remove ${hire.email}` })).toBeNull());
    await user.click(screen.getByRole('button', { name: 'Withdraw the invitation to soon@x.test' }));
    await waitFor(() => expect(screen.queryByText('soon@x.test')).toBeNull());
    expect((await db.query('select 1 from shop_members where user_id = $1', [hire.userId])).rows).toHaveLength(0);
    expect((await db.query('select 1 from shop_invites')).rows).toHaveLength(0);
  });

  it('a failed invitation lookup is reported instead of hidden', async () => {
    const owner = await bootOwner(db);
    const broken: BoDeps = { ...owner.deps, gw: { ...owner.deps.gw, rpc: async () => { throw new Error('down'); } } };
    await expect(myInvites(broken)).rejects.toThrow('down');
  });

  describe('two shops for one owner', () => {
    let other: string;
    let deps: BoDeps;
    let userId: string;
    beforeEach(async () => {
      const owner = await bootOwner(db);
      deps = owner.deps;
      userId = owner.userId;
      other = await addShop(db, 'Second Branch');
      await db.query('insert into shop_members (shop_id, user_id, role) values ($1, $2, $3)', [other, userId, 'owner']);
      // The second branch has its own owner PIN row and its own staff member.
      await db.query(`select set_config('app.default_shop', $1, false)`, [other]);
      await db.query(`insert into staff (id, name, role, pin, active) values ('own-b', 'Branch Owner', 'owner', '{}', true), ('stf-b', 'Branch Barista', 'staff', '{}', true)`);
      await db.query(`select set_config('app.default_shop', $1, false)`, [DEFAULT_SHOP]);
    });

    it('shows the shop name and a switcher listing both shops', async () => {
      renderBo(<App />, deps);
      const nav = within(await screen.findByRole('navigation', { name: 'Main' }));
      expect(nav.getByText('Test shop', { selector: 'p' })).toBeInTheDocument();
      const select = nav.getByLabelText('Switch shop') as HTMLSelectElement;
      expect([...select.options].map((o) => o.text).sort()).toEqual(['Second Branch', 'Test shop']);
    });

    it('switching shop reloads the data of the new shop', async () => {
      window.location.hash = '#/staff';
      const user = userEvent.setup();
      renderBo(<App />, deps);
      await screen.findByText('Owner');
      expect(screen.queryByText('Branch Barista')).toBeNull();
      await user.selectOptions(screen.getByLabelText('Switch shop'), 'Second Branch');
      expect(await screen.findByText('Branch Barista')).toBeInTheDocument();
      expect(screen.queryByText('Owner', { selector: 'p.font-medium' })).toBeNull();
      expect(within(screen.getByRole('navigation', { name: 'Main' })).getByText('Second Branch', { selector: 'p' })).toBeInTheDocument();
      expect((await db.query('select active_shop_id from user_prefs where user_id = $1', [userId])).rows).toEqual([{ active_shop_id: other }]);
    });

    it('setActiveShop refuses a shop the user is not in', async () => {
      const stranger = await addShop(db, 'Not mine');
      await expect(setActiveShop(deps, stranger)).rejects.toThrow(/not a member/);
    });
  });

  describe('landing sign-up hand-over', () => {
    const withMeta = (deps: BoDeps, meta: Record<string, unknown> | null): BoDeps => ({
      ...deps,
      gw: { ...deps.gw, auth: { ...deps.gw.auth, metadata: async () => meta } },
    });

    it('prefills the shop name from user_metadata and finishes in one tap', async () => {
      const stranger = await addFreshUser(db, false);
      const deps = withMeta(testBoDeps(db, { userId: null }), { shop_name: 'Kopi Corner' });
      const user = userEvent.setup();
      renderBo(<App />, deps);
      await signIn(user, stranger.email);
      expect(await screen.findByLabelText('Shop name')).toHaveValue('Kopi Corner');
      await user.click(screen.getByRole('checkbox', { name: /Terms of Service/ }));
      await user.click(screen.getByRole('button', { name: 'Finish setting up Kopi Corner' }));
      expect(await screen.findByRole('heading', { name: 'Set up the owner' })).toBeInTheDocument();
      expect((await db.query('select name from shops where name = $1', ['Kopi Corner'])).rows).toHaveLength(1);
    });

    it('does not ask again when the sign-up form recorded the current terms', async () => {
      const stranger = await addFreshUser(db, false);
      const deps = withMeta(testBoDeps(db, { userId: null }), { shop_name: 'Kopi Corner', terms_version: TERMS_VERSION });
      const user = userEvent.setup();
      renderBo(<App />, deps);
      await signIn(user, stranger.email);
      await user.click(await screen.findByRole('button', { name: 'Finish setting up Kopi Corner' }));
      expect(await screen.findByRole('heading', { name: 'Set up the owner' })).toBeInTheDocument();
      expect(screen.queryByRole('checkbox')).toBeNull();
      expect((await db.query('select terms_version from shops where name = $1', ['Kopi Corner'])).rows).toEqual([{ terms_version: TERMS_VERSION }]);
    });

    it('offers no one-tap button without metadata', async () => {
      const stranger = await addFreshUser(db, false);
      const user = userEvent.setup();
      renderBo(<App />, testBoDeps(db, { userId: null }));
      await signIn(user, stranger.email);
      expect(await screen.findByLabelText('Shop name')).toHaveValue('');
      expect(screen.queryByRole('button', { name: /Finish setting up/ })).toBeNull();
    });

    it('createShop is safe to retry: an owner of a shop gets that shop back, no second one', async () => {
      const owner = await bootOwner(db);
      expect(await createShop(owner.deps, 'Another name')).toBe(DEFAULT_SHOP);
      expect((await db.query('select 1 from shops')).rows).toHaveLength(1);
    });
  });

  describe('Team screen', () => {
    it('is registered as a route', () => {
      expect(ROUTES.find((r) => r.path === '/team')?.label).toBe('Team');
    });

    it('lists members by email and invites someone, who then shows as waiting', async () => {
      const owner = await bootOwner(db);
      const user = userEvent.setup();
      renderBo(
        <ShopProvider value={await shopValue(owner.deps)}>
          <Team />
        </ShopProvider>,
        owner.deps,
      );
      const members = within(await screen.findByRole('list', { name: 'Members' }));
      expect(members.getByText(owner.email)).toBeInTheDocument();
      await user.type(screen.getByLabelText('Email to invite'), 'Aina@Example.com');
      await user.selectOptions(screen.getByLabelText('Role'), 'manager');
      await user.click(screen.getByRole('button', { name: 'Send invite' }));
      const waiting = within(await screen.findByRole('list', { name: 'Pending invites' }));
      expect(waiting.getByText('aina@example.com')).toBeInTheDocument();
      expect(await screen.findByText(/Invited aina@example.com/)).toBeInTheDocument();
      expect((await listTeam(owner.deps, DEFAULT_SHOP)).invites).toEqual([expect.objectContaining({ email: 'aina@example.com', role: 'manager' })]);
    });

    it('explains a bad email and an existing member', async () => {
      const owner = await bootOwner(db);
      const user = userEvent.setup();
      renderBo(
        <ShopProvider value={await shopValue(owner.deps)}>
          <Team />
        </ShopProvider>,
        owner.deps,
      );
      await screen.findByRole('list', { name: 'Members' });
      await user.type(screen.getByLabelText('Email to invite'), 'not-an-email');
      await user.click(screen.getByRole('button', { name: 'Send invite' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(/valid email/i);
      await user.clear(screen.getByLabelText('Email to invite'));
      await user.type(screen.getByLabelText('Email to invite'), owner.email);
      await user.click(screen.getByRole('button', { name: 'Send invite' }));
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/already a member/i));
    });

    it('only an owner may offer the Owner role', async () => {
      const owner = await bootOwner(db);
      const w = await whoami(owner.deps);
      const asManager = { ...w, shops: w.shops.map((s) => ({ ...s, role: 'manager' as const })) };
      renderBo(
        <ShopProvider value={await shopValue(owner.deps, { whoami: asManager })}>
          <Team />
        </ShopProvider>,
        owner.deps,
      );
      await screen.findByRole('list', { name: 'Members' });
      const options = [...(screen.getByLabelText('Role') as HTMLSelectElement).options].map((o) => o.value);
      expect(options).toEqual(['manager', 'staff']);
    });
  });

  it('the shell falls back to TenzPOS when it has no shop name, and offers no switcher for one shop', async () => {
    const owner = await bootOwner(db);
    renderBo(<Shell onSignOut={() => {}} />, owner.deps);
    expect(within(screen.getByRole('navigation', { name: 'Main' })).getByText('TenzPOS', { selector: 'p' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Switch shop')).toBeNull();
  });
});
