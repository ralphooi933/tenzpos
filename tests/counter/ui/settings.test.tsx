import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { seedDemo } from '../../../src/counter/db/seed';
import { openShift } from '../../../src/counter/services/shift';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { SyncProvider, NO_SYNC } from '../../../src/counter/ui/SyncContext';
import type { SupabaseClient } from '@supabase/supabase-js';
import { testDeps } from '../helpers';

afterEach(() => cleanup());

async function setup(transport: { rpc(name: string): Promise<unknown> } | null = null) {
  const deps = testDeps();
  await seedDemo(deps);
  const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
  await openShift(deps, aina.id, 10000);
  const user = userEvent.setup();
  const kick = vi.fn();
  const scheduler = { kick, status: null, subscribe: () => () => {}, start() {}, stop() {}, resume() {} };
  render(
    <DepsProvider deps={deps}>
      <SyncProvider initial={{ ...NO_SYNC, transport: transport as never, scheduler: scheduler as never }} makeClient={() => ({}) as SupabaseClient}>
        <App />
      </SyncProvider>
    </DepsProvider>,
  );
  for (const d of '222222') await user.click(screen.getByRole('button', { name: d }));
  await screen.findByRole('tab', { name: 'Settings' });
  return { user, kick };
}

describe('counter shell', () => {
  it('rail shows Sell, Transaction, Stock, Pickups, Settings only, and no shop-name header', async () => {
    await setup();
    const tabs = screen.getAllByRole('tab').map((t) => t.textContent);
    expect(tabs).toEqual(['Sell', 'Transaction', 'Stock', 'Pickups', 'Settings']);
    expect(screen.queryByRole('button', { name: 'Lock' })).not.toBeInTheDocument();
  });

  it('Settings has Lock, Sync now, Close shift and printer settings without a PIN', async () => {
    const { user, kick } = await setup();
    await user.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(await screen.findByRole('button', { name: /Lock/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close shift' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cash in / out' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /printer/i })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sync now' }));
    expect(kick).toHaveBeenCalledTimes(1);
  });

  it('offers no bill to photograph on a plan without bookkeeping', async () => {
    const { user } = await setup({ rpc: async (name) => (name === 'bill_counter_info' ? { available: false, used: 0, limit: 0 } : {}) });
    await user.click(screen.getByRole('tab', { name: 'Settings' }));
    await screen.findByRole('button', { name: 'Close shift' });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Photograph a bill' })).not.toBeInTheDocument());
  });

  it('Owner settings need the owner PIN', async () => {
    const { user } = await setup();
    await user.click(screen.getByRole('tab', { name: 'Settings' }));
    await user.click(await screen.findByRole('button', { name: 'Owner settings' }));
    const dialog = await screen.findByRole('dialog', { name: 'Owner PIN for Sync' });
    expect(screen.queryByRole('heading', { name: 'Sync', level: 1 })).not.toBeInTheDocument();
    for (const d of '111111') await user.click(within(dialog).getByRole('button', { name: d }));
    expect(await screen.findByRole('heading', { name: 'Sync', level: 1 })).toBeInTheDocument();
  });
});
