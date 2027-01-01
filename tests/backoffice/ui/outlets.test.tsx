import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { markPaired } from '../../server/fixtures';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Dashboard } from '../../../src/backoffice/ui/screens/Dashboard';
import { Devices } from '../../../src/backoffice/ui/screens/Devices';
import { Export } from '../../../src/backoffice/ui/screens/Export';
import { Outlets } from '../../../src/backoffice/ui/screens/Outlets';
import { Preorders } from '../../../src/backoffice/ui/screens/Preorders';
import { Sales } from '../../../src/backoffice/ui/screens/Sales';
import { Shifts } from '../../../src/backoffice/ui/screens/Shifts';
import { Stock } from '../../../src/backoffice/ui/screens/Stock';
import { NAV, ROUTES } from '../../../src/backoffice/ui/routes';
import { loadOutlets, saveOutlet } from '../../../src/backoffice/services/outlets';
import { provisionDevice } from '../../../src/backoffice/services/devices';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { addFreshUser, bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

describe('outlets in the back office', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    await db.exec(`
      insert into categories (id, name) values ('c1', 'Bread');
      insert into items (id, name, category_id) values ('i1', 'Loaf', 'c1');
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold)
        values ('va', 'A-1', 'i1', 'c1', 'Apple', 450, 200, 2);`);
  });

  const addMall = () => saveOutlet(deps, { name: 'Mall', code: 'MALL', address: '', phone: '' });
  const stockAt = async (outlet: string, qty: number) =>
    db.query(
      `insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id, outlet_id)
       values ($1, 'BO', 'va', 'supplier_in', $2, now(), 'staff-owner', $3)`,
      [`m-${outlet}-${qty}`, qty, outlet],
    );
  const defaultId = async () => (await loadOutlets(deps)).all.find((o) => o.isDefault)!.id;

  it('has a settings route, flagged as writing, and a menu entry', () => {
    expect(ROUTES.find((r) => r.path === '/settings/outlets')).toMatchObject({ label: 'Outlets', writes: true, permission: 'settings' });
    expect(JSON.stringify(NAV)).toContain('/settings/outlets');
  });

  describe('a single-outlet shop', () => {
    it('shows no outlet picker, breakdown or extra column on any screen', async () => {
      await stockAt(await defaultId(), 5);
      const screens = [Stock, Dashboard, Sales, Shifts, Preorders, Export, Devices];
      for (const Screen of screens) {
        const { unmount } = renderBo(<Screen />, deps);
        await screen.findByRole('heading', { level: 1 });
        // let the outlet list load: a one-outlet shop still draws nothing
        await new Promise((r) => setTimeout(r, 150));
        expect(screen.queryByRole('combobox', { name: 'Outlet' }), Screen.name).toBeNull();
        expect(screen.queryByText(/by outlet|All outlets/i), Screen.name).toBeNull();
        unmount();
      }
    });

    it('lists the default outlet on the Outlets screen, which cannot be switched off', async () => {
      renderBo(<Outlets />, deps);
      const list = await screen.findByRole('list', { name: 'Outlets' });
      expect(within(list).getAllByRole('listitem')).toHaveLength(1);
      expect(within(list).getByText('Default')).toBeInTheDocument();
      expect(within(list).queryByRole('button', { name: /Switch off/ })).toBeNull();
    });
  });

  describe('the Outlets screen', () => {
    it('adds, edits, makes default and switches off an outlet, with plain messages for refusals', async () => {
      const user = userEvent.setup();
      renderBo(<Outlets />, deps);
      await screen.findByRole('list', { name: 'Outlets' });
      await user.click(screen.getByRole('button', { name: 'Add outlet' }));
      const form = screen.getByRole('form', { name: 'Outlet form' });
      await user.type(within(form).getByLabelText('Name'), 'Mall kiosk');
      await user.type(within(form).getByLabelText('Short code'), 'mk');
      await user.type(within(form).getByLabelText(/Address/), '1 Mall Rd');
      await user.click(within(form).getByRole('button', { name: 'Save outlet' }));
      await screen.findByText('Mall kiosk');
      expect((await loadOutlets(deps)).all.map((o) => [o.name, o.code, o.address])).toEqual([
        ['Test shop', 'MAIN', ''],
        ['Mall kiosk', 'MK', '1 Mall Rd'],
      ]);

      // a duplicate name is refused in words
      await user.click(screen.getByRole('button', { name: 'Add outlet' }));
      const again = screen.getByRole('form', { name: 'Outlet form' });
      await user.type(within(again).getByLabelText('Name'), 'mall kiosk');
      await user.type(within(again).getByLabelText('Short code'), 'Z');
      await user.click(within(again).getByRole('button', { name: 'Save outlet' }));
      expect(await screen.findByText('Another outlet already has that name')).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Cancel' }));

      await user.click(screen.getByRole('button', { name: 'Make Mall kiosk the default' }));
      await waitFor(async () => expect((await loadOutlets(deps)).all[0]!.name).toBe('Mall kiosk'));
      await user.click(await screen.findByRole('button', { name: 'Switch off Test shop' }));
      await waitFor(async () => expect((await loadOutlets(deps)).active.map((o) => o.name)).toEqual(['Mall kiosk']));
      expect(await screen.findByText('Switched off')).toBeInTheDocument();
    });
  });

  describe('a shop with two outlets', () => {
    let a: string;
    let b: string;
    beforeEach(async () => {
      a = await defaultId();
      b = (await addMall()).id;
      await stockAt(a, 5);
      await stockAt(b, 7);
    });

    it('Stock: All outlets shows the total with each outlet\'s share; one outlet shows its own stock', async () => {
      const user = userEvent.setup();
      renderBo(<Stock />, deps);
      const row = await screen.findByRole('row', { name: /Apple/ });
      expect(within(row).getAllByRole('cell')[1]!.textContent).toBe('12');
      // The outlets' shares arrive after the total.
      await waitFor(() => expect(screen.getByLabelText('Loaf — Apple by outlet')).toHaveTextContent('Test shop: 5 · Mall: 7'));
      await user.selectOptions(screen.getByRole('combobox', { name: 'Outlet' }), 'Mall');
      await waitFor(() => expect(within(screen.getByRole('row', { name: /Apple/ })).getAllByRole('cell')[1]!.textContent).toBe('7'));
      expect(screen.queryByLabelText('Loaf — Apple by outlet')).toBeNull();
    });

    it('Stock: an adjustment is written at the outlet chosen in the form, and a count is checked against that outlet', async () => {
      const user = userEvent.setup();
      renderBo(<Stock />, deps);
      await screen.findByRole('row', { name: /Apple/ });
      await user.click(screen.getByRole('button', { name: 'Adjust Loaf — Apple' }));
      const form = await screen.findByRole('form', { name: 'Adjust stock form' });
      await user.selectOptions(within(form).getByRole('combobox', { name: 'Adjust stock at' }), 'Mall');
      await user.click(within(form).getByLabelText('Count to'));
      await user.type(within(form).getByLabelText('Counted quantity'), '10');
      await user.type(within(form).getByLabelText('Reason'), 'Recount');
      await user.click(within(form).getByRole('button', { name: 'Save adjustment' }));
      await waitFor(async () =>
        expect((await db.query(`select outlet_id, qty from stock_movements where type = 'adjustment'`)).rows).toEqual([{ outlet_id: b, qty: 3 }]),
      );
    });

    it('Devices: shows each tablet\'s outlet and moves it', async () => {
      const user = userEvent.setup();
      const u = await addFreshUser(db, false);
      await markPaired(db, u.userId);
      await provisionDevice(deps, u.email, 'T1');
      renderBo(<Devices />, deps);
      const li = (await screen.findByText('T1')).closest('li')!;
      expect(await within(li).findByText('Outlet: Test shop')).toBeInTheDocument();
      await user.selectOptions(within(li).getByRole('combobox', { name: 'Outlet for T1' }), 'Mall');
      await user.click(within(li).getByRole('button', { name: 'Move T1' }));
      await within(li).findByText('Outlet: Mall');
      expect((await db.query(`select outlet_id from device_outlet_assignments where device_id = 'T1' order by from_at desc limit 1`)).rows).toEqual([{ outlet_id: b }]);
    });

    it('Sales, Shifts, Pre-orders, Dashboard and Export each get an "All outlets" picker', async () => {
      for (const Screen of [Sales, Shifts, Preorders, Dashboard, Export]) {
        const { unmount } = renderBo(<Screen />, deps);
        const picker = await screen.findByRole('combobox', { name: 'Outlet' });
        expect(within(picker).getByRole('option', { name: 'All outlets' })).toBeInTheDocument();
        expect(within(picker).getByRole('option', { name: 'Mall' })).toBeInTheDocument();
        unmount();
      }
    });
  });
});
