import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { markPaired } from '../../server/fixtures';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Devices } from '../../../src/backoffice/ui/screens/Devices';
import { ROUTES } from '../../../src/backoffice/ui/routes';
import { listDevices, provisionDevice } from '../../../src/backoffice/services/devices';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { addFreshUser, bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

describe('Devices screen', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
  });

  it('is registered as a route', () => {
    expect(ROUTES.find((r) => r.path === '/devices')?.label).toBe('Devices');
  });

  it('lists a reported device with its last synced time (Malaysia time) and pending count', async () => {
    const u = await addFreshUser(db, false);
    await markPaired(db, u.userId);
    await provisionDevice(deps, u.email, 'T1');
    await db.query(`insert into device_status values ('T1', '2026-11-25T01:30:00Z', 3, 1, null)`);
    renderBo(<Devices />, deps);
    const row = (await screen.findByText('T1')).closest('li')!;
    expect(within(row).getByText(u.email)).toBeInTheDocument();
    expect(within(row).getByText('Last synced 25/11/2026 09:30')).toBeInTheDocument();
    expect(within(row).getByText('3 waiting')).toBeInTheDocument();
    expect(within(row).getByText('1 problem')).toBeInTheDocument();
  });

  const tablet = async (id: string) => {
    const u = await addFreshUser(db, false);
    await markPaired(db, u.userId);
    await provisionDevice(deps, u.email, id);
  };

  it('offers no cash drawer choice while the outlet has one tablet', async () => {
    await tablet('T1');
    renderBo(<Devices />, deps);
    await screen.findByText('T1');
    expect(screen.queryByLabelText('Cash drawer for T1')).not.toBeInTheDocument();
  });

  it('sets a tablet to share another\'s cash drawer, and back to its own', async () => {
    const user = userEvent.setup();
    await tablet('T1');
    await tablet('T2');
    renderBo(<Devices />, deps);
    const select = await screen.findByLabelText('Cash drawer for T2');
    expect(select).toHaveDisplayValue('Its own');
    const save = screen.getByRole('button', { name: 'Save drawer for T2' });
    expect(save).toBeDisabled();
    await user.selectOptions(select, 'Shares with T1');
    await user.click(save);
    await waitFor(() => expect(screen.getByLabelText('Cash drawer for T1')).toHaveDisplayValue('Shares with T2'));
    expect(screen.getByLabelText('Cash drawer for T2')).toHaveDisplayValue('Shares with T1');
    await user.selectOptions(screen.getByLabelText('Cash drawer for T2'), 'Its own');
    await user.click(screen.getByRole('button', { name: 'Save drawer for T2' }));
    await waitFor(() => expect(screen.getByLabelText('Cash drawer for T1')).toHaveDisplayValue('Its own'));
    expect((await listDevices(deps)).map((d) => d.sharesDrawerWith)).toEqual([undefined, undefined]);
  });

  it('does not let the drawer be changed while that tablet has a shift open', async () => {
    await tablet('T1');
    await tablet('T2');
    await db.query(`insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen) values ('s1', 'T1', now(), 'staff-owner', 0)`);
    renderBo(<Devices />, deps);
    expect(await screen.findByLabelText('Cash drawer for T1')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save drawer for T1' })).toBeDisabled();
    expect(screen.getByText('A shift is open on this tablet: close it before changing its cash drawer.')).toBeInTheDocument();
    expect(screen.getByLabelText('Cash drawer for T2')).toBeEnabled();
  });

  it('says never reported for a tablet that has not reported', async () => {
    const u = await addFreshUser(db, false);
    await markPaired(db, u.userId);
    await provisionDevice(deps, u.email, 'T1');
    renderBo(<Devices />, deps);
    expect(await screen.findByText('Never reported')).toBeInTheDocument();
  });

  it('asks before revoking, and Cancel revokes nothing', async () => {
    const user = userEvent.setup();
    const u = await addFreshUser(db, false);
    await markPaired(db, u.userId);
    await provisionDevice(deps, u.email, 'T1');
    renderBo(<Devices />, deps);
    await user.click(await screen.findByRole('button', { name: 'Revoke T1' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect((await listDevices(deps))[0]!.revokedAt).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Revoke T1' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Confirm' }));
    await waitFor(async () => expect((await listDevices(deps))[0]!.revokedAt).not.toBeNull());
    expect(await screen.findByText('Revoked')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Revoke T1' })).not.toBeInTheDocument();
  });

  it('provisions a tablet by its login email', async () => {
    const user = userEvent.setup();
    const u = await addFreshUser(db, false);
    await markPaired(db, u.userId);
    renderBo(<Devices />, deps);
    await screen.findByText('No tablets yet.');
    await user.type(screen.getByLabelText('Tablet login email'), u.email);
    await user.type(screen.getByLabelText('Device id'), 't2');
    await user.click(screen.getByRole('button', { name: 'Provision tablet' }));
    expect(await screen.findByText('T2')).toBeInTheDocument();
    expect((await listDevices(deps))[0]).toMatchObject({ deviceId: 'T2', email: u.email });
  });

  it('shows the reason when the login is unknown or the id reserved', async () => {
    const user = userEvent.setup();
    renderBo(<Devices />, deps);
    await screen.findByText('No tablets yet.');
    await user.type(screen.getByLabelText('Tablet login email'), 'ghost@bakery.local');
    await user.type(screen.getByLabelText('Device id'), 'T2');
    await user.click(screen.getByRole('button', { name: 'Provision tablet' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/No login with that email/);
    await user.clear(screen.getByLabelText('Device id'));
    await user.type(screen.getByLabelText('Device id'), 'BO');
    await user.click(screen.getByRole('button', { name: 'Provision tablet' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/reserved/));
    expect(await listDevices(deps)).toEqual([]);
  });
});
