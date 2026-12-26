import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PGlite } from '@electric-sql/pglite';
import { App } from '../../../src/backoffice/ui/App';
import { BoDepsProvider } from '../../../src/backoffice/ui/BoDepsContext';
import { TypePicker } from '../../../src/backoffice/ui/promotions/ConditionCard';
import { FirstRun } from '../../../src/backoffice/ui/screens/FirstRun';
import { Reports } from '../../../src/backoffice/ui/screens/Reports';
import { Shell } from '../../../src/backoffice/ui/Shell';
import { ROUTES } from '../../../src/backoffice/ui/routes';
import { startEvent, endEvent, listEvents } from '../../../src/backoffice/services/events';
import { loadShopEdition } from '../../../src/backoffice/services/edition';
import { loadOwed } from '../../../src/backoffice/services/owed';
import { appMode, setMode } from '../../../src/shared/mode';
import { sharedServer } from '../../server/harness';
import { push, saleAction, seedPushServer, resetReceipts, shift } from '../../server/fixtures';
import { addFreshUser, bootOwner, renderBo, testBoDeps } from '../helpers';

const server = sharedServer();

beforeEach(() => setMode({ edition: 'full', run: 'server' }));
afterEach(() => {
  cleanup();
  window.location.hash = '';
  setMode({ edition: 'full', run: 'server' });
});

const HIDDEN = [
  '/members', '/members/loyalty', '/promotions/vouchers', '/stock/ingredients', '/stock/ingredient-usage', '/stock/recipes', '/stock/takes',
  '/stock/transfers', '/purchasing', '/purchasing/suppliers', '/reservations', '/einvoice', '/staff/roles', '/audit', '/settings/tables',
  '/settings/outlets', '/settings/qr',
];

const go = async (path: string) => {
  await act(async () => {
    window.location.hash = `#${path}`;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
};

describe('the event back office', () => {
  it('has no link to a hidden screen, and its address shows the dashboard', async () => {
    const { deps } = await bootOwner(server());
    setMode({ edition: 'event', run: 'server' });
    window.location.hash = '#/dashboard';
    renderBo(<Shell onSignOut={() => {}} />, deps);
    await screen.findByRole('heading', { name: 'Dashboard' });
    for (const path of HIDDEN) {
      expect(ROUTES.some((r) => r.path === path), path).toBe(true);
      await go(path);
      expect(await screen.findByRole('heading', { name: 'Dashboard' }), path).toBeInTheDocument();
      expect(document.querySelector(`a[href="#${path}"]`), path).toBeNull();
    }
    // The old address of a hidden screen ends on the dashboard too.
    await go('/vouchers');
    expect(await screen.findByRole('heading', { name: 'Dashboard' })).toBeInTheDocument();
    for (const kept of ['/catalog', '/stock', '/event', '/promotions', '/settings/kitchen', '/history']) {
      await go(kept);
      await waitFor(() => expect(screen.queryByRole('heading', { name: 'Dashboard' }), kept).toBeNull());
    }
  });

  it('offers only simple discounts and buy X get Y, and only its own reports', () => {
    const picker = () => render(<TypePicker onPick={() => {}} onCancel={() => {}} />);
    picker();
    expect(screen.getByText('Combo')).toBeInTheDocument();
    cleanup();
    setMode({ edition: 'event', run: 'server' });
    picker();
    for (const t of ['Bill discount', 'Item discount', 'Buy X Get Y (same product)']) expect(screen.getByText(t)).toBeInTheDocument();
    expect(screen.queryByText('Combo')).toBeNull();
    expect(screen.queryByText('Use different price')).toBeNull();
    cleanup();
    renderBo(<Reports />, testBoDeps(server(), { userId: null }));
    expect(screen.getByText('Sales by item')).toBeInTheDocument();
    for (const gone of ['Top customers', 'Purchase orders', 'Table turnover', 'Reservation deposits', 'Ingredient usage', 'Stock-take variance']) {
      expect(screen.queryByText(gone), gone).toBeNull();
    }
    expect(screen.queryByRole('heading', { name: 'Members' })).toBeNull();
  });
});

describe('switching editions in Settings', () => {
  let db: PGlite;
  const snapshot = async () =>
    JSON.stringify(
      await Promise.all(
        ['items', 'variants', 'sales', 'sale_lines', 'stock_movements', 'events', 'event_items', 'staff', 'shifts'].map(
          async (t) => (await db.query(`select * from ${t} order by 1, 2, 3`)).rows,
        ),
      ),
    );

  it('goes both ways, needs the event ended, and changes no data', async () => {
    resetReceipts();
    db = server();
    const { owner, t1 } = await seedPushServer(db);
    await db.query(`insert into settings (id) values ('settings') on conflict do nothing`);
    await push(db, t1, 'sync_push_shift', { action_id: crypto.randomUUID(), shift: shift() });
    await push(db, t1, 'sync_push_sale', saleAction('s1'));
    const deps = testBoDeps(db, { userId: owner });
    const before = await snapshot();
    window.location.hash = '#/settings';
    const user = userEvent.setup();
    renderBo(<Shell onSignOut={() => {}} />, deps);

    await user.click(await screen.findByRole('button', { name: 'Switch to Event' }));
    const ask = within(screen.getByRole('group', { name: 'Switch to Event' }));
    expect(ask.getByText(/Nothing is deleted or changed/)).toBeInTheDocument();
    await user.click(ask.getByRole('button', { name: 'Yes, switch' }));
    expect(await screen.findByText(/You are now using Event/)).toBeInTheDocument();
    expect(await loadShopEdition(deps)).toBe('event');
    expect(appMode().edition).toBe('event');
    expect(screen.queryByRole('button', { name: 'Members' })).toBeNull();
    expect(await snapshot()).toBe(before);

    await startEvent(deps, { name: 'Bazaar', startsOn: '2026-11-25', endsOn: '2026-11-26', floatSen: 0 });
    await user.click(screen.getByRole('button', { name: 'Switch to the full version' }));
    expect(await screen.findByText(/Bazaar is still on/)).toBeInTheDocument();
    expect(await loadShopEdition(deps)).toBe('event');

    await endEvent(deps, (await listEvents(deps))[0]!.id);
    const ended = await snapshot();
    await user.click(screen.getByRole('button', { name: 'Switch to the full version' }));
    await user.click(await screen.findByRole('button', { name: 'Yes, switch' }));
    expect(await screen.findByText(/You are now using the full version/)).toBeInTheDocument();
    expect(await loadShopEdition(deps)).toBe('full');
    expect(await screen.findByRole('button', { name: 'Members' })).toBeInTheDocument();
    expect(await snapshot()).toBe(ended);
  });

  it('is followed by a back office opening the shop', async () => {
    const { userId, deps } = await bootOwner(server());
    await server().query(`update settings set edition = 'event'`);
    window.location.hash = '#/members';
    render(
      <BoDepsProvider deps={deps}>
        <App />
      </BoDepsProvider>,
    );
    expect(userId).toBeTruthy();
    expect(await screen.findByRole('heading', { name: 'Dashboard' })).toBeInTheDocument();
    expect(appMode().edition).toBe('event');
  });

  it('can be chosen at the first run on a server', async () => {
    db = server();
    const { userId } = await addFreshUser(db);
    const deps = testBoDeps(db, { userId });
    const user = userEvent.setup();
    let done = false;
    renderBo(<FirstRun onDone={() => (done = true)} onSignOut={() => {}} />, deps);
    await user.type(screen.getByLabelText('Your name'), 'Aina');
    await user.type(screen.getByLabelText('Owner PIN (6 digits)'), '482913');
    await user.type(screen.getByLabelText('Repeat the PIN'), '482913');
    await user.click(screen.getByRole('radio', { name: 'An event or market stall' }));
    await user.click(screen.getByRole('button', { name: 'Create owner' }));
    await waitFor(() => expect(done).toBe(true));
    expect(await loadShopEdition(deps)).toBe('event');
  });
});

describe('what Event would hide while it is still owed', () => {
  it('is said before switching, and Members stays reachable while store credit is owed', async () => {
    const db = server();
    const { owner } = await seedPushServer(db);
    await db.query(`insert into settings (id) values ('settings') on conflict do nothing`);
    await db.query(`insert into members (id, name, phone) values ('m1', 'Mei', '+60123456789')`);
    await push(db, owner, 'bo_member_credit', { member_id: 'm1', amount_sen: 1250, kind: 'topup', note: '', method: 'cash', request_id: crypto.randomUUID() });
    const deps = testBoDeps(db, { userId: owner });
    const before = await loadOwed(deps);
    expect(before).toMatchObject({ creditSen: 1250, customers: 1, deposits: 0, bills: 0 });
    setMode({ edition: 'event', run: 'server' });
    window.location.hash = '#/members';
    renderBo(<Shell onSignOut={() => undefined} />, deps);
    expect(await screen.findByRole('link', { name: 'Members' })).toBeInTheDocument();
  });
});
