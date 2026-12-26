import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Reservations } from '../../../src/backoffice/ui/screens/Reservations';
import { NAV, ROUTES } from '../../../src/backoffice/ui/routes';
import { saveBoReservation } from '../../../src/backoffice/services/reservations';
import { loadReport, REPORTS } from '../../../src/backoffice/services/reportLibrary';
import { describeFlag } from '../../../src/backoffice/services/dashboard';
import type { BoDeps } from '../../../src/backoffice/deps';
import { toMyt } from '../../../src/domain';
import { Shell } from '../../../src/backoffice/ui/Shell';
import { ShopProvider, type ShopValue } from '../../../src/backoffice/ui/ShopContext';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

describe('reservations in the back office', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
  });
  const rows = async <X,>(sql: string) => (await db.query<X>(sql)).rows;

  it('has a route that needs the reservations permission, a menu entry and a report', () => {
    expect(ROUTES.find((r) => r.path === '/reservations')).toMatchObject({ writes: true, permission: 'reservations' });
    expect(JSON.stringify(NAV)).toContain('/reservations');
    expect(REPORTS.find((r) => r.id === 'deposits')).toMatchObject({ group: 'Money' });
  });

  it('a lapsed shop sees its bookings with every change switched off', async () => {
    await db.query(`insert into reservations (shop_id, id, outlet_id, name, party_size, at, device_id, created_at, created_by)
      select shop_id, 'r1', id, 'Mei', 2, now(), 'BO', now(), 'BO' from outlets where is_default`);
    window.location.hash = '#/reservations';
    const shop: ShopValue = {
      shopId: null, shopName: 'S', whoami: null, billingOn: false, readOnly: true, role: 'owner',
      refresh: async () => undefined, switchShop: async () => undefined,
    };
    renderBo(<ShopProvider value={shop}><Shell onSignOut={() => {}} /></ShopProvider>, deps);
    await screen.findByRole('cell', { name: 'Mei' });
    for (const name of ['New reservation', 'Edit', 'Seat', 'No-show', 'Cancel booking', 'Save settings']) {
      expect(screen.getByRole('button', { name })).toBeDisabled();
    }
  });

  it('books, warns about a double-booked table, cancels and saves the settings', async () => {
    const user = userEvent.setup();
    await db.query(`insert into floor_areas (shop_id, id, outlet_id, name) select shop_id, 'a', id, 'Inside' from outlets where is_default`);
    await db.query(`insert into dining_tables (shop_id, id, outlet_id, area_id, name) select shop_id, 't1', id, 'a', '7' from outlets where is_default`);
    renderBo(<Reservations />, deps);
    const today = toMyt(new Date()).dateISO;
    const fill = async (name: string, time: string) => {
      await user.click(screen.getByRole('button', { name: 'New reservation' }));
      const form = screen.getByRole('form', { name: 'Reservation form' });
      await user.type(within(form).getByLabelText('Name'), name);
      await user.type(within(form).getByLabelText('Phone'), '012-345 6789');
      await user.clear(within(form).getByLabelText('Time'));
      await user.type(within(form).getByLabelText('Time'), time);
      await user.selectOptions(await within(form).findByLabelText('Table'), 't1');
      return form;
    };
    await screen.findByText('No reservations.');
    let form = await fill('Mei', '19:00');
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('cell', { name: 'Mei' })).toBeInTheDocument();
    // The back office sees the whole number.
    expect(screen.getByRole('cell', { name: /012-345\s?6789/ })).toBeInTheDocument();
    form = await fill('Raj', '19:30');
    expect(within(form).getByRole('status').textContent).toContain('Mei at 19:00');
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    await screen.findByRole('cell', { name: 'Raj' });
    expect(await rows(`select 1 from reservations`)).toHaveLength(2);

    await user.click(screen.getAllByRole('button', { name: 'Cancel booking' })[0]!);
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('Cancelled', { selector: 'span' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Week' }));
    expect((await screen.findByRole('button', { name: /19:30 Raj/ })).textContent).toContain('Raj');

    const settings = screen.getByRole('form', { name: 'Reservation settings form' });
    await user.type(within(settings).getByLabelText(/Ask for a deposit/), '6');
    await user.click(within(settings).getByRole('button', { name: 'Save settings' }));
    await waitFor(async () => expect(await rows(`select deposit_party_size from reservation_settings`)).toEqual([{ deposit_party_size: 6 }]));

    const report = await loadReport(deps, REPORTS.find((r) => r.id === 'deposits')!, { from: today, to: today });
    expect(report.rows).toEqual([]);
  });
});

describe('a booking phone', () => {
  const server = sharedServer();
  it('is removed when the staff member clears it', async () => {
    const db = server();
    const { deps } = await bootOwner(db);
    const outletId = (await db.query<{ id: string }>(`select id from outlets where is_default`)).rows[0]!.id;
    const form = { outletId, tableId: null, name: 'Mei', partySize: 2, at: new Date().toISOString(), note: '' };
    await saveBoReservation(deps, { ...form, phone: '012-345 6789' });
    const id = (await db.query<{ id: string }>(`select id from reservations`)).rows[0]!.id;
    await saveBoReservation(deps, { ...form, id, phone: '' });
    expect((await db.query(`select phone, phone_mask from reservations`)).rows).toEqual([{ phone: null, phone_mask: null }]);
  });
});

describe('reservation flags on the dashboard', () => {
  it('say what happened in words', () => {
    const flag = (kind: string, detail: Record<string, unknown>) => ({ id: 1, kind, deviceId: 'T1', recordId: 'r1', detail, createdAt: '' });
    expect(describeFlag(flag('deposit_conflict', { sen: 2000 }))).toContain('RM 20.00 was used or given back twice');
    expect(describeFlag(flag('reservation_conflict', { status: 'no_show' }))).toContain('now no-show');
    expect(describeFlag(flag('reservation_conflict', { action: 'take', status: 'seated' }))).toContain('one deposit too many');
    expect(describeFlag(flag('deposit_conflict', { action: 'taken', sen: 7000 }))).toContain('sent again with different details');
  });
});
