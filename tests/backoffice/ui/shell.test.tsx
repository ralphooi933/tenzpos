import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Shell } from '../../../src/backoffice/ui/Shell';
import { NAV, ROUTES } from '../../../src/backoffice/ui/routes';
import { areaOf } from '../../../src/backoffice/ui/books/areas';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { ShopProvider, type ShopValue } from '../../../src/backoffice/ui/ShopContext';
import { BoDepsProvider } from '../../../src/backoffice/ui/BoDepsContext';
import { render } from '@testing-library/react';
import { bootOwner, renderBo } from '../helpers';

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

describe('back office sidebar', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
  });

  const nav = () => within(screen.getByRole('navigation', { name: 'Main' }));

  it('opens the group that holds the current page and hides the others', async () => {
    window.location.hash = '#/promotions/vouchers';
    renderBo(<Shell onSignOut={() => {}} />, deps);
    await nav().findByRole('button', { name: 'Customers' });
    expect(nav().getByRole('button', { name: 'Customers' })).toHaveAttribute('aria-expanded', 'true');
    expect(nav().getByRole('link', { name: 'Vouchers' })).toHaveAttribute('aria-current', 'page');
    expect(nav().getByRole('link', { name: 'Promotions' })).toBeInTheDocument();
    expect(nav().getByRole('button', { name: 'Staff' })).toHaveAttribute('aria-expanded', 'false');
    expect(nav().queryByRole('link', { name: 'Shifts' })).toBeNull();
  });

  it('toggles a group when its header is clicked', async () => {
    window.location.hash = '#/dashboard';
    const user = userEvent.setup();
    renderBo(<Shell onSignOut={() => {}} />, deps);
    const sales = await nav().findByRole('button', { name: 'Sales' });
    expect(sales).toHaveAttribute('aria-expanded', 'false');
    await user.click(sales);
    expect(sales).toHaveAttribute('aria-expanded', 'true');
    expect(nav().getByRole('link', { name: 'Shifts' })).toBeInTheDocument();
    await user.click(sales);
    expect(nav().queryByRole('link', { name: 'Shifts' })).toBeNull();
  });

  it('has at most nine entries, each screen once, and opening a group closes the other', async () => {
    window.location.hash = '#/dashboard';
    const user = userEvent.setup();
    renderBo(<Shell onSignOut={() => {}} />, deps);
    await user.click(await nav().findByRole('button', { name: 'Sales' }));
    await user.click(nav().getByRole('button', { name: 'Settings' }));
    expect(nav().getByRole('button', { name: 'Sales' })).toHaveAttribute('aria-expanded', 'false');
    expect(NAV.length).toBeLessThanOrEqual(9);
    const listed = NAV.flatMap((e) => ('path' in e ? [e.path] : e.children));
    expect(new Set(listed).size).toBe(listed.length);
    for (const p of listed) expect(ROUTES.some((r) => r.path === p), p).toBe(true);
    // Every screen can be reached: from the sidebar, or as a tab of a bookkeeping area.
    for (const r of ROUTES) expect(listed.includes(r.path) || areaOf(r.path) !== undefined, r.path).toBe(true);
  });

  it('keeps the old /vouchers and /shifts paths working', async () => {
    window.location.hash = '#/vouchers';
    renderBo(<Shell onSignOut={() => {}} />, deps);
    await waitFor(() => expect(window.location.hash).toBe('#/promotions/vouchers'));
    act(() => {
      window.location.hash = '#/shifts';
    });
    await waitFor(() => expect(window.location.hash).toBe('#/staff/shifts'));
    // The address changes before the sidebar hears of it (the hashchange event comes later), so wait for the sidebar too.
    await waitFor(() => expect(nav().getByRole('link', { name: 'Shifts' })).toHaveAttribute('aria-current', 'page'));
  });
});

describe('back office sidebar by permission', () => {
  const server = sharedServer();
  const limited = async (permissions: string[]): Promise<BoDeps> => {
    const { deps } = await bootOwner(server());
    const gw = Object.create(deps.gw) as typeof deps.gw;
    gw.rpc = (async (fn: string, args: unknown) =>
      fn === 'bo_my_permissions'
        ? { role: 'manager', unrestricted: false, permissions }
        : deps.gw.rpc(fn, args as never)) as typeof deps.gw.rpc;
    return { ...deps, gw };
  };

  it('hides the sections a limited manager does not hold', async () => {
    window.location.hash = '#/dashboard';
    renderBo(<Shell onSignOut={() => {}} />, await limited(['reports']));
    const nav = within(screen.getByRole('navigation', { name: 'Main' }));
    await waitFor(() => expect(nav.queryByRole('button', { name: 'Customers' })).toBeNull());
    expect(nav.queryByRole('button', { name: 'Sales' })).not.toBeNull(); // Shifts is under reports
    expect(nav.queryByRole('link', { name: 'Stock' })).toBeNull();
    expect(nav.queryByRole('link', { name: 'Items' })).toBeNull();
  });

  it('shows a no-permission panel on a direct visit', async () => {
    window.location.hash = '#/stock';
    renderBo(<Shell onSignOut={() => {}} />, await limited(['reports']));
    expect(await screen.findByText(/does not include this part/i)).toBeInTheDocument();
  });
});

describe('back office fails closed', () => {
  const server = sharedServer();
  const broken = async (fnName: string, result: unknown | Error): Promise<BoDeps> => {
    const { deps } = await bootOwner(server());
    const gw = Object.create(deps.gw) as typeof deps.gw;
    gw.rpc = (async (fn: string, args: unknown) => {
      if (fn !== fnName) return deps.gw.rpc(fn, args as never);
      if (result instanceof Error) throw result;
      return result;
    }) as typeof deps.gw.rpc;
    return { ...deps, gw };
  };
  const shopAs = (role: 'owner' | 'manager'): ShopValue =>
    ({ shopId: 's', shopName: 'Shop', whoami: null, billingOn: false, readOnly: false, refresh: async () => undefined, role, switchShop: async () => undefined } as ShopValue);
  const renderAs = (role: 'owner' | 'manager', deps: BoDeps) =>
    render(
      <BoDepsProvider deps={deps}>
        <ShopProvider value={shopAs(role)}>
          <Shell onSignOut={() => {}} />
        </ShopProvider>
      </BoDepsProvider>,
    );

  it('a manager whose permissions cannot be read gets no gated screen, and can retry', async () => {
    window.location.hash = '#/stock';
    renderAs('manager', await broken('bo_my_permissions', new Error('network down')));
    expect(await screen.findByText(/could not load your permissions/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    const nav = within(screen.getByRole('navigation', { name: 'Main' }));
    expect(nav.queryByRole('link', { name: 'Stock' })).toBeNull();
  });

  it('a user with no membership (role none) is denied, not shown everything', async () => {
    window.location.hash = '#/stock';
    renderAs('manager', await broken('bo_my_permissions', { role: 'none', unrestricted: false, permissions: [] }));
    expect(await screen.findByText(/does not include this part/i)).toBeInTheDocument();
  });

  it('an owner keeps every screen even when the permission call fails', async () => {
    window.location.hash = '#/stock';
    renderAs('owner', await broken('bo_my_permissions', new Error('network down')));
    expect(await screen.findByRole('heading', { name: /stock/i })).toBeInTheDocument();
    expect(screen.queryByText(/could not load your permissions/i)).toBeNull();
    expect(document.querySelector('nav a[href="#/catalog"]')).not.toBeNull();
  });

  it('an outlet-scoped screen shows the outlet load failure instead of acting like a single outlet', async () => {
    window.location.hash = '#/sales';
    const { deps } = await bootOwner(server());
    const gw = Object.create(deps.gw) as typeof deps.gw;
    gw.select = (async (table: string, ...rest: unknown[]) => {
      if (table === 'outlets') throw new Error('outlets unreachable');
      return (deps.gw.select as (...a: unknown[]) => Promise<unknown>)(table, ...rest);
    }) as typeof deps.gw.select;
    renderAs('owner', { ...deps, gw });
    expect(await screen.findByText(/could not load this shop's outlets/i)).toBeInTheDocument();
    expect(screen.getByText(/outlets unreachable/)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Receipts' })).toBeNull();
    // A screen that does not depend on outlets is untouched.
    act(() => {
      window.location.hash = '#/catalog';
    });
    await waitFor(() => expect(screen.queryByText(/could not load this shop's outlets/i)).toBeNull());
  });
});
