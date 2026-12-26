import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Staff } from '../../../src/backoffice/ui/screens/Staff';
import { ROUTES } from '../../../src/backoffice/ui/routes';
import { addStaff, listStaff } from '../../../src/backoffice/services/staff';
import { verifyPin } from '../../../src/shared/pinHash';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

describe('Staff screen', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
  });

  it('is registered as a route', () => {
    expect(ROUTES.find((r) => r.path === '/staff')?.label).toBe('Staff');
  });

  it('adds a staff member, lists them, and shows no PIN anywhere', async () => {
    const user = userEvent.setup();
    renderBo(<Staff />, deps);
    await screen.findByRole('button', { name: 'Archive Owner' });
    await user.type(screen.getByLabelText('Name'), 'Aina');
    await user.type(screen.getByLabelText('PIN'), '246810');
    await user.click(screen.getByRole('button', { name: 'Add staff' }));
    expect(await screen.findByText('Aina')).toBeInTheDocument();
    const list = await listStaff(deps);
    expect(list.map((s) => s.name)).toEqual(['Aina', 'Owner']);
    const stored = (await db.query<{ pin: unknown }>(`select pin from staff where name = 'Aina'`)).rows[0]!.pin as never;
    expect(await verifyPin('246810', stored)).toBe(true);
    // The form clears, and neither the list nor any input holds the PIN or its hash.
    expect((screen.getByLabelText('PIN') as HTMLInputElement).value).toBe('');
    expect(document.body.textContent).not.toContain('246810');
    expect(document.body.innerHTML).not.toContain('246810');
    expect(document.body.innerHTML).not.toContain((stored as { hashB64: string }).hashB64);
    expect((screen.getByLabelText('PIN') as HTMLInputElement).type).toBe('password');
  });

  it('says a PIN is wrong length or already in use', async () => {
    const user = userEvent.setup();
    await addStaff(deps, { name: 'Ben', pin: '654321', role: 'staff' });
    renderBo(<Staff />, deps);
    await screen.findByText('Ben');
    await user.type(screen.getByLabelText('Name'), 'Cy');
    await user.type(screen.getByLabelText('PIN'), '12345');
    await user.click(screen.getByRole('button', { name: 'Add staff' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/six digits/);
    await user.clear(screen.getByLabelText('PIN'));
    await user.type(screen.getByLabelText('PIN'), '654321');
    await user.click(screen.getByRole('button', { name: 'Add staff' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('PIN already in use'));
    expect(await listStaff(deps)).toHaveLength(2);
  });

  it('changes a PIN and renames a member', async () => {
    const user = userEvent.setup();
    const ben = await addStaff(deps, { name: 'Ben', pin: '654321', role: 'staff' });
    renderBo(<Staff />, deps);
    await user.click(await screen.findByRole('button', { name: 'Set PIN for Ben' }));
    await user.type(screen.getByLabelText('New PIN'), '112233');
    await user.click(screen.getByRole('button', { name: 'Save PIN' }));
    await waitFor(async () =>
      expect(
        await verifyPin('112233', (await db.query<{ pin: never }>(`select pin from staff where id = $1`, [ben.id])).rows[0]!.pin),
      ).toBe(true),
    );
    await user.click(await screen.findByRole('button', { name: 'Rename Ben' }));
    const name = screen.getByLabelText('New name');
    await user.clear(name);
    await user.type(name, 'Benny');
    await user.click(screen.getByRole('button', { name: 'Save name' }));
    expect(await screen.findByText('Benny')).toBeInTheDocument();
  });

  it('archives and restores with a new PIN', async () => {
    const user = userEvent.setup();
    await addStaff(deps, { name: 'Ben', pin: '654321', role: 'staff' });
    renderBo(<Staff />, deps);
    await user.click(await screen.findByRole('button', { name: 'Archive Ben' }));
    const row = (await screen.findByText('Ben')).closest('li')!;
    await waitFor(() => expect(within(row).getByText('Archived')).toBeInTheDocument());
    await user.click(within(row).getByRole('button', { name: 'Restore Ben' }));
    await user.type(screen.getByLabelText('New PIN'), '778899');
    await user.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(async () => expect((await listStaff(deps)).find((s) => s.name === 'Ben')!.active).toBe(true));
  });

  it('explains why the last owner cannot be archived', async () => {
    const user = userEvent.setup();
    renderBo(<Staff />, deps);
    await user.click(await screen.findByRole('button', { name: 'Archive Owner' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/last owner/);
    expect((await listStaff(deps))[0]!.active).toBe(true);
  });
});
