import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Capacitor } from '@capacitor/core';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { resetExportSession } from '../../../src/backoffice/services/exportData';
import { History } from '../../../src/backoffice/ui/screens/History';
import { ROUTES } from '../../../src/backoffice/ui/routes';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner, OWNER_PIN, renderBo } from '../helpers';
import { resetFixtureSeq, seedSale } from '../reportFixtures';

afterEach(cleanup);

const CONFIRM = 'DELETE HISTORY BEFORE 2026-11-20';

describe('Delete history screen', () => {
  let db: PGlite;
  let deps: BoDeps;
  let downloads: string[];
  const server = sharedServer();

  beforeEach(async () => {
    db = server();
    resetFixtureSeq();
    resetExportSession();
    downloads = [];
    deps = (await bootOwner(db)).deps;
    await seedSale(db, { id: 's1', at: '2026-11-09T17:00:00Z' }); // 10 Nov MYT
    await seedSale(db, { id: 's2', at: '2026-11-15T03:00:00Z' });
    await seedSale(db, { id: 's3', at: '2026-11-21T03:00:00Z' });
  });

  const addDevice = async (id: string, report: 'fresh' | 'never' | 'pending') => {
    await db.query(`insert into auth.users (id, email) values (gen_random_uuid(), $1)`, [`${id}@t.local`]);
    await db.query(`insert into app_users (user_id, role, device_id) select id, 'device', $1 from auth.users where email = $2`, [id, `${id}@t.local`]);
    if (report !== 'never') {
      await db.query(`insert into device_status (device_id, reported_at, pending_actions, problems) values ($1, now(), $2, 0)`, [
        id, report === 'pending' ? 2 : 0,
      ]);
    }
  };
  const sales = async () => (await db.query<{ id: string }>(`select id from sales order by id`)).rows.map((r) => r.id);

  const open = async () => {
    const user = userEvent.setup();
    renderBo(<History download={(name) => downloads.push(name)} />, deps);
    await screen.findByRole('heading', { name: 'Delete history' });
    return user;
  };
  const deleteButton = () => screen.getByRole('button', { name: 'Delete history' });
  const pickDate = async (user: ReturnType<typeof userEvent.setup>, date = '2026-11-20') => {
    await user.type(screen.getByLabelText('Delete everything before'), date);
    await screen.findByText(/2 sales will be deleted/);
  };
  const fill = async (user: ReturnType<typeof userEvent.setup>, pin = OWNER_PIN, text = CONFIRM) => {
    await user.type(screen.getByLabelText('Owner PIN'), pin);
    await user.type(screen.getByLabelText(/Type to confirm/), text);
  };

  it('is registered as a route called Delete history', () => {
    expect(ROUTES.find((r) => r.path === '/history')).toMatchObject({ label: 'Delete history' });
  });

  it('shows what would go, with the date range that must be exported', async () => {
    const user = await open();
    await pickDate(user);
    expect(screen.getAllByText(/10\/11\/2026/).length).toBeGreaterThan(0);
    expect(screen.getByText(/stock on hand does not change/i)).toBeInTheDocument();
  });

  it('keeps the button disabled until the export is done, the text matches and the PIN is entered', async () => {
    const user = await open();
    expect(deleteButton()).toBeDisabled();
    await pickDate(user);
    expect(deleteButton()).toBeDisabled();
    await user.type(screen.getByLabelText('Owner PIN'), OWNER_PIN);
    expect(deleteButton()).toBeDisabled();
    await user.type(screen.getByLabelText(/Type to confirm/), CONFIRM);
    // Everything but the export.
    expect(deleteButton()).toBeDisabled();
    expect(screen.getByText('Export that range to Excel first')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Export to Excel' }));
    await waitFor(() => expect(deleteButton()).toBeEnabled());
    expect(downloads).toEqual(['tenzpos-sales_2026-11-10_to_2026-11-19.xlsx']);
    expect(screen.queryByText('Export that range to Excel first')).toBeNull();

    // Changing the text again disables it.
    await user.type(screen.getByLabelText(/Type to confirm/), 'x');
    expect(deleteButton()).toBeDisabled();
  });

  it('deletes after all three gates and reports what went', async () => {
    const user = await open();
    await pickDate(user);
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Export to Excel' }));
    await waitFor(() => expect(deleteButton()).toBeEnabled());
    await user.click(deleteButton());
    expect(await screen.findByText(/Deleted 2 sales/)).toBeInTheDocument();
    expect(await sales()).toEqual(['s3']);
  });

  it('a share that was cancelled is not an export, so nothing can be deleted', async () => {
    const user = userEvent.setup();
    renderBo(<History download={async () => false} />, deps);
    await screen.findByRole('heading', { name: 'Delete history' });
    await pickDate(user);
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Export to Excel' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('not saved or shared');
    expect(deleteButton()).toBeDisabled();
    expect(screen.getByText('Export that range to Excel first')).toBeInTheDocument();
  });

  it('in the Android app also asks that the saved file is really there', async () => {
    const native = vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    try {
      const user = await open();
      await pickDate(user);
      await fill(user);
      await user.click(screen.getByRole('button', { name: 'Export to Excel' }));
      const there = await screen.findByRole('checkbox', { name: /really there/ });
      expect(deleteButton()).toBeDisabled();
      await user.click(there);
      expect(deleteButton()).toBeEnabled();
    } finally {
      native.mockRestore();
    }
  });

  it('a wrong PIN is refused with a message and deletes nothing', async () => {
    const user = await open();
    await pickDate(user);
    await fill(user, '000000');
    await user.click(screen.getByRole('button', { name: 'Export to Excel' }));
    await waitFor(() => expect(deleteButton()).toBeEnabled());
    await user.click(deleteButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('Wrong owner PIN');
    expect(await sales()).toHaveLength(3);
  });

  it('shows a tablet that has not reported as text and keeps the button disabled', async () => {
    await addDevice('T1', 'never');
    const user = await open();
    await pickDate(user);
    expect(await screen.findByText(/Tablet T1 has never reported/)).toBeInTheDocument();
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Export to Excel' }));
    await waitFor(() => expect(screen.queryByText('Export that range to Excel first')).toBeNull());
    expect(deleteButton()).toBeDisabled();
  });

  it('tells the owner to sync the tablet first and shows each last report time', async () => {
    await addDevice('T1', 'fresh');
    await addDevice('T2', 'never');
    await db.exec(`update device_status set reported_at = '2026-11-25T01:55:00Z' where device_id = 'T1'`);
    const user = await open();
    await pickDate(user);
    expect(await screen.findByText(/Open the tablet and tap Sync now first/)).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'Tablets' });
    expect(within(list).getByText(/T1/)).toHaveTextContent('25/11/2026 09:55');
    expect(within(list).getByText(/T2/)).toHaveTextContent(/never reported/i);
  });

  it('shows the server refusal when a tablet stopped being synced after the page loaded', async () => {
    await addDevice('T1', 'fresh');
    const user = await open();
    await pickDate(user);
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Export to Excel' }));
    await waitFor(() => expect(deleteButton()).toBeEnabled());
    await db.exec(`update device_status set pending_actions = 2`);
    await user.click(deleteButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('The tablet has unsynced data');
    expect(await sales()).toHaveLength(3);
  });

  it('refuses a date that is today or not a date', async () => {
    const user = await open();
    await user.type(screen.getByLabelText('Delete everything before'), '2026-11-25');
    expect(await screen.findByText('Choose a date before today')).toBeInTheDocument();
    expect(deleteButton()).toBeDisabled();
  });
});
