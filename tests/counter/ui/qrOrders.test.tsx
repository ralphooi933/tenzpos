import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SupabaseClient } from '@supabase/supabase-js';
import { seedDemo } from '../../../src/counter/db/seed';
import { qrState, storeQrState } from '../../../src/counter/services/qrOrders';
import { openShift } from '../../../src/counter/services/shift';
import type { SyncTransport } from '../../../src/counter/sync/transport';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { NO_SYNC, SyncProvider } from '../../../src/counter/ui/SyncContext';
import { testDeps } from '../helpers';

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

const order = {
  id: 'o1', tableId: 't1', tableName: '5', customerName: 'Ben', totalSen: 1200, createdAt: '2026-11-20T01:00:00Z',
  lines: [{ itemName: 'Coffee', variantName: 'Cup', qty: 2, unitPriceSen: 600, note: 'Less sugar', addons: ['Milk'] }],
};

async function setup(opts: { autoAccept?: boolean; offline?: boolean } = {}) {
  const deps = testDeps();
  await seedDemo(deps);
  const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
  await openShift(deps, aina.id, 10000);
  let orders = [order];
  const decided: Array<Record<string, unknown>> = [];
  const transport = {
    rpc: async (fn: string, args: { p?: Record<string, unknown> }) => {
      if (opts.offline) throw new TypeError('offline');
      if (fn === 'sync_qr_orders') return { enabled: true, autoAccept: opts.autoAccept === true, orders };
      if (fn === 'qr_decide') {
        decided.push(args.p!);
        orders = [];
        return { status: args.p!.accept ? 'accepted' : 'rejected' };
      }
      return { areas: [], tables: [], orders: [], lines: [] };
    },
  } as unknown as SyncTransport;
  if (opts.offline) await storeQrState(deps, { enabled: true, autoAccept: false, orders });
  render(
    <DepsProvider deps={deps}>
      <SyncProvider initial={{ ...NO_SYNC, transport }} makeClient={() => ({}) as SupabaseClient}>
        <App />
      </SyncProvider>
    </DepsProvider>,
  );
  const user = userEvent.setup();
  const unlock = async () => {
    for (const d of '222222') await user.click(screen.getByRole('button', { name: d }));
  };
  return { deps, user, decided, aina, unlock };
}

describe('QR orders at the counter', () => {
  it('alerts on the PIN pad too, and accepts once someone has signed in', async () => {
    const { deps, user, decided, aina, unlock } = await setup();
    await user.click(await screen.findByRole('button', { name: '1 new QR order: table 5' }));
    const dialog = screen.getByRole('dialog', { name: 'QR orders' });
    expect(within(dialog).getByRole('button', { name: 'Accept' })).toBeDisabled();
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await unlock();
    await user.click(await screen.findByRole('button', { name: '1 new QR order: table 5' }));
    const card = screen.getByRole('listitem', { name: 'Order for table 5' });
    expect(card).toHaveTextContent('Note: Less sugar');
    await user.click(within(card).getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'QR orders' })).toBeNull());
    expect(decided).toEqual([{ id: 'o1', accept: true, staff_id: aina.id }]);
    expect((await qrState(deps)).orders).toEqual([]);
  });

  it('asks for a reason before rejecting', async () => {
    const { user, decided, unlock } = await setup();
    await unlock();
    await user.click(await screen.findByRole('button', { name: /new QR order/ }));
    await user.click(screen.getByRole('button', { name: 'Reject' }));
    expect(screen.getByRole('button', { name: 'Reject order' })).toBeDisabled();
    await user.type(screen.getByLabelText('Reason the customer will see'), 'Kitchen closed');
    await user.click(screen.getByRole('button', { name: 'Reject order' }));
    await waitFor(() => expect(decided).toHaveLength(1));
    expect(decided[0]).toMatchObject({ accept: false, reason: 'Kitchen closed' });
  });

  it('accepts by itself when the shop says so', async () => {
    const { decided } = await setup({ autoAccept: true });
    await waitFor(() => expect(decided).toEqual([{ id: 'o1', accept: true, staff_id: '' }]));
  });

  it('shows the order offline but does not let it be accepted', async () => {
    const { user, unlock } = await setup({ offline: true });
    await unlock();
    await user.click(await screen.findByRole('button', { name: /new QR order/ }));
    expect(await screen.findByText(/Connect to the internet to accept or reject/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Accept' })).toBeDisabled();
  });
});
