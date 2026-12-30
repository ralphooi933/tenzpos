import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Tables } from '../../../src/backoffice/ui/screens/Tables';
import { NAV, ROUTES } from '../../../src/backoffice/ui/routes';
import type { BoDeps } from '../../../src/backoffice/deps';
import { GatewayError } from '../../../src/backoffice/data/gateway';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

/** The first save reaches the server, but its answer is lost. */
const loseFirst = (d: BoDeps, name: string): BoDeps => {
  let lost = false;
  const rpc = d.gw.rpc.bind(d.gw);
  return { ...d, gw: { ...d.gw, rpc: (async (n: string, a?: Record<string, unknown>) => {
    const r = await rpc(n, a);
    if (n === name && !lost) { lost = true; throw new GatewayError('network', 'Failed to fetch'); }
    return r;
  }) as typeof d.gw.rpc } };
};

afterEach(cleanup);

describe('areas and tables in the back office', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
  });

  it('has a settings route and a menu entry', () => {
    expect(ROUTES.find((r) => r.path === '/settings/tables')).toMatchObject({ label: 'Tables', writes: true, permission: 'settings' });
    expect(JSON.stringify(NAV)).toContain('/settings/tables');
  });

  it('adds an area and a table, edits its place and switches it off', async () => {
    const user = userEvent.setup();
    renderBo(<Tables />, deps);
    await user.type(await screen.findByLabelText('New area'), 'Patio');
    await user.click(screen.getByRole('button', { name: 'Add area' }));
    await user.click(await screen.findByRole('button', { name: 'Add table to Patio' }));
    await user.type(screen.getByLabelText('Table name'), 'P1');
    await user.click(screen.getByRole('button', { name: 'Save table' }));
    const area = await screen.findByRole('region', { name: 'Area Patio' });
    expect(await within(area).findByText(/2 seats, column 0, row 0/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Edit table P1' }));
    await user.clear(screen.getByLabelText('Column'));
    await user.type(screen.getByLabelText('Column'), '3');
    await user.click(screen.getByRole('button', { name: 'Save table' }));
    expect(await within(area).findByText(/column 3/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Switch off table P1' }));
    expect(await within(area).findByText('Switched off')).toBeInTheDocument();
    const row = (await db.query<{ pos_x: number; active: boolean }>('select pos_x, active from dining_tables')).rows[0];
    expect(row).toEqual({ pos_x: 3, active: false });
  });

  it('an area saved again after a lost answer is there once, and is shown at once', async () => {
    const user = userEvent.setup();
    renderBo(<Tables />, loseFirst(deps, 'bo_save_floor_area'));
    await user.type(await screen.findByLabelText('New area'), 'Patio');
    await user.click(screen.getByRole('button', { name: 'Add area' }));
    expect(await screen.findByRole('region', { name: 'Area Patio' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add area' }));
    expect(await screen.findByText('Another area at this outlet already has that name')).toBeInTheDocument();
    expect((await db.query('select id from floor_areas')).rows).toHaveLength(1);
  });

  it('says why a name cannot be used twice', async () => {
    const user = userEvent.setup();
    renderBo(<Tables />, deps);
    await user.type(await screen.findByLabelText('New area'), 'Inside');
    await user.click(screen.getByRole('button', { name: 'Add area' }));
    for (let i = 0; i < 2; i++) {
      await user.click(await screen.findByRole('button', { name: 'Add table to Inside' }));
      await user.clear(screen.getByLabelText('Table name'));
      await user.type(screen.getByLabelText('Table name'), '1');
      await user.click(screen.getByRole('button', { name: 'Save table' }));
      if (i === 0) await screen.findByRole('button', { name: 'Edit table 1' });
    }
    expect(await screen.findByRole('alert')).toHaveTextContent('already has that name');
  });
});
