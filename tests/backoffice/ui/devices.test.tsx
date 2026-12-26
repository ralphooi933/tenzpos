import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
    await provisionDevice(deps, u.email, 'T1');
    await db.query(`insert into device_status values ('T1', '2026-11-25T01:30:00Z', 3, 1, null)`);
    renderBo(<Devices />, deps);
    const row = (await screen.findByText('T1')).closest('li')!;
    expect(within(row).getByText(u.email)).toBeInTheDocument();
    expect(within(row).getByText('Last synced 25/11/2026 09:30')).toBeInTheDocument();
    expect(within(row).getByText('3 waiting')).toBeInTheDocument();
    expect(within(row).getByText('1 problem')).toBeInTheDocument();
  });

  it('says never reported for a tablet that has not reported', async () => {
    const u = await addFreshUser(db, false);
    await provisionDevice(deps, u.email, 'T1');
    renderBo(<Devices />, deps);
    expect(await screen.findByText('Never reported')).toBeInTheDocument();
  });

  it('asks before revoking, and Cancel revokes nothing', async () => {
    const user = userEvent.setup();
    const u = await addFreshUser(db, false);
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
