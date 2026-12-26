import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ensureBlankSettings } from '../../../src/counter/db/seed';
import { hashPin } from '../../../src/counter/services/pin';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { NO_SYNC, SyncProvider } from '../../../src/counter/ui/SyncContext';
import { testDeps } from '../helpers';

afterEach(cleanup);

const client = () => ({ auth: { signInWithPassword: vi.fn(), signOut: vi.fn() } }) as unknown as SupabaseClient;

async function mount() {
  const deps = testDeps();
  await ensureBlankSettings(deps);
  render(
    <DepsProvider deps={deps}>
      <SyncProvider initial={NO_SYNC} makeClient={client}>
        <App />
      </SyncProvider>
    </DepsProvider>,
  );
  return deps;
}

describe('first bind on a blank tablet', () => {
  it('shows the bind form, not the PIN pad, while there is no staff', async () => {
    await mount();
    expect(await screen.findByRole('form', { name: 'Bind device' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Set up this tablet' })).toBeInTheDocument();
    expect(screen.getByLabelText('Server URL')).toBeInTheDocument();
    expect(screen.getByLabelText('Device email')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '1' })).not.toBeInTheDocument();
    // Nothing else of the counter is reachable.
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
  });

  it('shows the PIN pad as soon as staff exist, with no reload', async () => {
    const deps = await mount();
    await screen.findByRole('form', { name: 'Bind device' });
    await act(async () => {
      await deps.db.staff.put({
        id: 's1',
        name: 'Owner',
        role: 'owner',
        pin: await hashPin('111111', 1000),
        active: true,
      });
    });
    expect(await screen.findByRole('button', { name: '1' })).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Bind device' })).not.toBeInTheDocument();
  });

  it('shows the PIN pad at once for a tablet that already has staff', async () => {
    const deps = testDeps();
    await ensureBlankSettings(deps);
    await deps.db.staff.put({ id: 's1', name: 'Owner', role: 'owner', pin: await hashPin('111111', 1000), active: true });
    render(
      <DepsProvider deps={deps}>
        <App />
      </DepsProvider>,
    );
    expect(await screen.findByRole('button', { name: '1' })).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Bind device' })).not.toBeInTheDocument();
  });

  it('an archived-only staff table still counts as set up (the PIN pad, never the open bind form)', async () => {
    const deps = testDeps();
    await ensureBlankSettings(deps);
    await deps.db.staff.put({ id: 's1', name: 'Gone', role: 'staff', pin: await hashPin('111111', 1000), active: false });
    render(
      <DepsProvider deps={deps}>
        <App />
      </DepsProvider>,
    );
    expect(await screen.findByRole('button', { name: '1' })).toBeInTheDocument();
  });

  it('submits the form through the bind of the sync context', async () => {
    const deps = testDeps();
    await ensureBlankSettings(deps);
    const user = userEvent.setup();
    render(
      <DepsProvider deps={deps}>
        <SyncProvider initial={NO_SYNC} makeClient={client}>
          <App />
        </SyncProvider>
      </DepsProvider>,
    );
    await user.type(await screen.findByLabelText('Server URL'), 'http://127.0.0.1:54321');
    await user.type(screen.getByLabelText('Anon key'), 'anon');
    await user.type(screen.getByLabelText('Device email'), 't1@bakery.local');
    await user.type(screen.getByLabelText('Password'), 'pw');
    await user.click(screen.getByRole('button', { name: 'Bind device' }));
    // The fake client signs in, but the bootstrap call has no server: an error shows, nothing breaks.
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('form', { name: 'Bind device' })).toBeInTheDocument();
  });
});
