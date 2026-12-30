import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Devices } from '../../../src/backoffice/ui/screens/Devices';
import { Kitchen } from '../../../src/backoffice/ui/screens/Kitchen';
import { NAV, ROUTES } from '../../../src/backoffice/ui/routes';
import type { BoDeps } from '../../../src/backoffice/deps';
import { markPaired } from '../../server/fixtures';
import { addAuthUser, sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

describe('the kitchen in the back office', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    await db.exec(`
      insert into categories (id, name) values ('c1', 'Food'), ('c2', 'Drinks');
      insert into items (id, name, category_id) values ('i1', 'Bread roll', 'c1');
    `);
  });
  const rows = async (sql: string) => (await db.query(sql)).rows;

  it('has a settings route and a menu entry', () => {
    expect(ROUTES.find((r) => r.path === '/settings/kitchen')).toMatchObject({ label: 'Kitchen', writes: true, permission: 'settings' });
    expect(JSON.stringify(NAV)).toContain('/settings/kitchen');
  });

  it('shows no routing until there is a station, then adds two, routes and overrides', async () => {
    const user = userEvent.setup();
    renderBo(<Kitchen />, deps);
    expect(await screen.findByText(/No stations yet/)).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Category routing' })).toBeNull();
    for (const name of ['Hot kitchen', 'Bar']) {
      await user.click(await screen.findByRole('button', { name: 'Add station' }));
      await user.type(screen.getByLabelText('Station name'), name);
      await user.click(screen.getByRole('button', { name: 'Save station' }));
      await screen.findByRole('button', { name: `Edit station ${name}` });
    }
    const route = await screen.findByLabelText('Station for category Food');
    await user.selectOptions(route, within(route).getByRole('option', { name: 'Hot kitchen' }));
    await waitFor(async () => expect(await rows(`select category_id from kitchen_category_routes`)).toEqual([{ category_id: 'c1' }]));

    await user.type(screen.getByLabelText('Find an item'), 'bread');
    const item = await screen.findByLabelText('Station for item Bread roll');
    await waitFor(() => expect(item).toBeEnabled());
    await user.selectOptions(item, 'none');
    await waitFor(async () => expect(await rows(`select item_id, station_id from kitchen_item_routes`)).toEqual([{ item_id: 'i1', station_id: null }]));
    await user.selectOptions(await screen.findByLabelText('Station for item Bread roll'), 'inherit');
    await waitFor(async () => expect(await rows(`select 1 from kitchen_item_routes`)).toEqual([]));

    await user.click(screen.getByRole('button', { name: 'Switch off station Bar' }));
    expect(await screen.findByText('Switched off')).toBeInTheDocument();
  });

  it('offers a kitchen display on Devices only once a station exists, and binds one', async () => {
    const user = userEvent.setup();
    renderBo(<Devices />, deps);
    await screen.findByRole('form', { name: 'Provision tablet' });
    expect(screen.queryByLabelText('Used as')).toBeNull();
    cleanup();

    await db.query(`insert into kitchen_stations (shop_id, id, outlet_id, name) select shop_id, 's1', id, 'Bar' from outlets where is_default`);
    await markPaired(db, await addAuthUser(db, 'screen@test.local'));
    renderBo(<Devices />, deps);
    await user.selectOptions(await screen.findByLabelText('Used as'), 'kitchen');
    await user.type(screen.getByLabelText('Tablet login email'), 'screen@test.local');
    await user.type(screen.getByLabelText('Device id'), 'k1');
    await user.click(screen.getByRole('button', { name: 'Provision tablet' }));
    const card = (await screen.findByRole('button', { name: 'Revoke K1' })).closest('li')!;
    expect(within(card).getByText('Kitchen display')).toBeInTheDocument();
    expect(await rows(`select role, device_id from app_users where device_id = 'K1'`)).toEqual([{ role: 'kitchen', device_id: 'K1' }]);
  });
});
