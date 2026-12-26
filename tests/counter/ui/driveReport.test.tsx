import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SupabaseClient } from '@supabase/supabase-js';
import { seedDemo } from '../../../src/counter/db/seed';
import { openShift } from '../../../src/counter/services/shift';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { SyncProvider, NO_SYNC } from '../../../src/counter/ui/SyncContext';
import { testDeps, grantManager } from '../helpers';

afterEach(() => cleanup());

type Reply = { data: unknown; error: unknown };

async function setup(reply: Reply | null) {
  const deps = testDeps();
  await seedDemo(deps);
  const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
  await grantManager(deps, aina.id);
  await openShift(deps, aina.id, 10000);
  const user = userEvent.setup();
  const invoke = vi.fn(async () => reply ?? { data: null, error: null });
  const client = { functions: { invoke } } as unknown as SupabaseClient;
  const scheduler = { kick: vi.fn(), status: null, subscribe: () => () => {}, start() {}, stop() {}, resume() {} };
  render(
    <DepsProvider deps={deps}>
      <SyncProvider
        initial={reply === null ? NO_SYNC : { ...NO_SYNC, client, scheduler: scheduler as never }}
        makeClient={() => client}
      >
        <App />
      </SyncProvider>
    </DepsProvider>,
  );
  for (const d of '222222') await user.click(screen.getByRole('button', { name: d }));
  await user.click(await screen.findByRole('tab', { name: 'Settings' }));
  return { user, invoke };
}

const press = async (user: ReturnType<typeof userEvent.setup>) =>
  user.click(await screen.findByRole('button', { name: "Save today's report to Drive" }));

describe('Save today\'s report to Drive', () => {
  it('is hidden on an unbound device', async () => {
    await setup(null);
    await screen.findByRole('heading', { name: 'Settings' });
    expect(screen.queryByRole('button', { name: "Save today's report to Drive" })).not.toBeInTheDocument();
  });

  it('calls the function with mode today and says it saved', async () => {
    const { user, invoke } = await setup({ data: { outcome: 'saved', fileName: 'x.xlsx' }, error: null });
    await press(user);
    expect(await screen.findByText('Saved to Google Drive')).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith('daily-report', { body: { mode: 'today' } });
  });

  it('says when Drive is not set up, or the limit is reached', async () => {
    const a = await setup({ data: { outcome: 'not_configured' }, error: null });
    await press(a.user);
    expect(await screen.findByText('Drive report is not set up yet')).toBeInTheDocument();
    cleanup();
    const b = await setup({ data: { outcome: 'limit_reached' }, error: null });
    await press(b.user);
    expect(await screen.findByText('Limit reached for today')).toBeInTheDocument();
  });

  it('says there is no connection offline, and a generic failure otherwise', async () => {
    const a = await setup({ data: null, error: { name: 'FunctionsFetchError' } });
    await press(a.user);
    expect(await screen.findByText('No connection. Try again when online')).toBeInTheDocument();
    cleanup();
    const b = await setup({ data: null, error: { name: 'FunctionsHttpError' } });
    await press(b.user);
    expect(await screen.findByText("Couldn't save the report. Try again later")).toBeInTheDocument();
  });
});
