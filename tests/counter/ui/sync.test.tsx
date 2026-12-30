import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SupabaseClient } from '@supabase/supabase-js';
import { seedDemo } from '../../../src/counter/db/seed';
import { ValidationError } from '../../../src/counter/services/errors';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { bindDevice } from '../../../src/counter/sync/pull';
import { App } from '../../../src/counter/ui/App';
import { syncBadgeText } from '../../../src/counter/ui/components/SyncBadge';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { NO_SYNC, SyncProvider, useSync, type SyncRuntime } from '../../../src/counter/ui/SyncContext';
import { SyncScheduler } from '../../../src/counter/sync/scheduler';
import { TransientSyncError, type SyncTransport } from '../../../src/counter/sync/transport';
import { addUser, sharedServer } from '../../server/harness';
import { testDeps } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from '../sync/pgliteTransport';

type T = ReturnType<typeof testDeps>;

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

function fakeClient() {
  const auth = {
    signInWithPassword: vi.fn(async () => ({ data: {}, error: null })),
    signOut: vi.fn(async () => ({ error: null })),
  };
  return { client: { auth } as unknown as SupabaseClient, auth };
}

const sell = (deps: T, staffId: string, requestId: string) =>
  completeSale(deps, {
    requestId,
    staffId,
    cart: {
      lines: [{ lineId: 'l1', variantId: 'muffin', qty: 1, manualDiscount: null }],
      cartManualDiscount: null,
      voucherCode: null,
      paymentMethod: 'card',
    },
    tenderedSen: null,
  });

/** Two sales queued; the shift's own outbox row is taken as already pushed. */
async function setup(runtime: SyncRuntime = NO_SYNC, makeClient: () => SupabaseClient = () => fakeClient().client) {
  const deps = testDeps();
  await seedDemo(deps);
  const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
  await openShift(deps, aina.id, 10000);
  await deps.db.outbox.clear();
  await sell(deps, aina.id, 'r1');
  await sell(deps, aina.id, 'r2');
  const user = userEvent.setup();
  render(
    <DepsProvider deps={deps}>
      <SyncProvider initial={runtime} makeClient={makeClient}>
        <App />
      </SyncProvider>
    </DepsProvider>,
  );
  for (const d of '222222') await user.click(screen.getByRole('button', { name: d }));
  await screen.findByRole('tab', { name: 'Settings' });
  return { deps, user };
}

async function openSync(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('tab', { name: 'Settings' }));
  await user.click(await screen.findByRole('button', { name: 'Owner settings' }));
  const dialog = await screen.findByRole('dialog', { name: 'Owner PIN for Sync' });
  for (const d of '111111') await user.click(within(dialog).getByRole('button', { name: d }));
  await screen.findByRole('heading', { name: 'Sync', level: 1 });
}

describe('sync status UI', () => {
  it('the badge shows "2 waiting" after two sales with no transport', async () => {
    const { user } = await setup();
    await user.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(await screen.findByRole('button', { name: 'Sync status' })).toHaveTextContent('2 waiting');
  });

  it('the Settings tab shows a warning dot while changes are waiting', async () => {
    await setup();
    expect(await screen.findByTestId('settings-warning-dot')).toBeInTheDocument();
  });

  it('badge text for each state', () => {
    expect(syncBadgeText(null, 0, 0)).toBe('Synced');
    expect(syncBadgeText('idle', 3, 0)).toBe('3 waiting');
    expect(syncBadgeText('offline', 3, 0)).toBe('Offline — 3 waiting');
    expect(syncBadgeText('signin', 3, 0)).toBe('Sign-in needed');
    expect(syncBadgeText('idle', 0, 2)).toBe('2 sync problems');
  });

  it('opening Owner settings asks for the owner PIN', async () => {
    const { user } = await setup();
    await user.click(screen.getByRole('tab', { name: 'Settings' }));
    await user.click(await screen.findByRole('button', { name: 'Owner settings' }));
    const dialog = await screen.findByRole('dialog', { name: 'Owner PIN for Sync' });
    expect(screen.queryByRole('heading', { name: 'Sync', level: 1 })).not.toBeInTheDocument();
    // A staff PIN does not open it.
    for (const d of '222222') await user.click(within(dialog).getByRole('button', { name: d }));
    expect(screen.queryByRole('heading', { name: 'Sync', level: 1 })).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await openSync(user);
    expect(screen.getByTestId('sync-device-id')).toHaveTextContent('T1');
  });

  it('"Sign out device" is disabled with the warning while the outbox is not empty', async () => {
    const { client } = fakeClient();
    const { deps, user } = await setup({ ...NO_SYNC, client, config: { url: 'https://x.supabase.co', anonKey: 'k' } });
    await deps.db.meta.put({ key: 'syncConfig', value: { url: 'https://x.supabase.co', anonKey: 'k' } });
    await openSync(user);
    expect(screen.getByRole('button', { name: 'Sign out device' })).toBeDisabled();
    expect(screen.getByText('2 records not synced — sync or export a backup first')).toBeInTheDocument();
    expect(screen.getByTestId('sync-server-url')).toHaveTextContent('https://x.supabase.co');

    await deps.db.outbox.clear();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign out device' })).toBeEnabled());
    expect(screen.queryByText(/records not synced/)).not.toBeInTheDocument();
  });
});

describe('backup buttons', () => {
  it('exports a backup while signed out, with a dated file name', async () => {
    const { user } = await setup();
    await openSync(user);
    let blob: Blob | undefined;
    let name = '';
    URL.createObjectURL = vi.fn((b: Blob) => ((blob = b), 'blob:x'));
    URL.revokeObjectURL = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      name = this.download;
    });
    try {
      await user.click(screen.getByRole('button', { name: 'Export backup' }));
      await waitFor(() => expect(click).toHaveBeenCalled());
    } finally {
      click.mockRestore();
    }
    expect(name).toMatch(/^tenzpos-backup-T1-\d{8}-\d{4}\.json$/);
    const file = JSON.parse(await blob!.text()) as { format: string; deviceId: string; outbox: unknown[] };
    expect(file).toMatchObject({ format: 'tenzpos-tablet-backup', deviceId: 'T1' });
    expect(file.outbox).toHaveLength(2);
  });

  it('imports a backup file and shows the counts, or the error', async () => {
    const { deps, user } = await setup();
    await openSync(user);
    const { exportBackup } = await import('../../../src/counter/sync/backup');
    const good = new File([JSON.stringify(await exportBackup(deps))], 'b.json', { type: 'application/json' });
    const input = screen.getByLabelText('Backup file') as HTMLInputElement;
    expect(input).toHaveAttribute('accept', 'application/json');
    await user.upload(input, good);
    expect(await screen.findByText('Imported 0, skipped 2')).toBeInTheDocument();

    await user.upload(input, new File(['{"hello":1}'], 'bad.json', { type: 'application/json' }));
    expect(await screen.findByText('Not a TenzPOS backup')).toBeInTheDocument();
    expect(await deps.db.outbox.count()).toBe(2);
  });

  it('a backup file over 20 MB is refused before it is read', async () => {
    const { deps, user } = await setup();
    await openSync(user);
    const big = new File(['{}'], 'big.json', { type: 'application/json' });
    Object.defineProperty(big, 'size', { value: 20 * 1024 * 1024 + 1 });
    const read = vi.spyOn(big, 'text');
    await user.upload(screen.getByLabelText('Backup file') as HTMLInputElement, big);
    expect(await screen.findByText('This file is too large to be a backup (over 20 MB)')).toBeInTheDocument();
    expect(read).not.toHaveBeenCalled();
    expect(await deps.db.outbox.count()).toBe(2);
  });
});

describe('bindDevice (PGlite)', () => {
  const pg = sharedServer();
  const creds = { url: 'https://x.supabase.co', anonKey: 'anon', email: 't1@bakery.test', password: 'secret-pw' };

  async function bootWith(serverSeq: number | null) {
    const deps = { ...testDeps(), newId: () => randomUUID() } as T;
    const aina = (await seedDemo(deps)).staffIds[0]!;
    const server = pg();
    const device = await addUser(server, 'device', 'T1');
    await seedServerFromDexie(server, deps.db);
    if (serverSeq !== null) await server.query(`insert into device_receipt_seq values ('T1', $1)`, [serverSeq]);
    return { deps, aina, transport: pgliteTransport(server, device) };
  }

  it('sets deviceId T1, receiptSeq to the server max when higher, stores the config only, and pulls', async () => {
    const { deps, transport } = await bootWith(12);
    await deps.db.settings.update('settings', { deviceId: 'T0' });
    await deps.db.meta.put({ key: 'receiptSeq', value: 3 });
    await deps.db.categories.clear();
    const { client, auth } = fakeClient();
    expect(await bindDevice(deps, client, creds, transport)).toMatchObject({ deviceId: 'T1', shopChanged: false });
    expect(auth.signInWithPassword).toHaveBeenCalledWith({ email: creds.email, password: creds.password });
    expect((await deps.db.settings.get('settings'))!.deviceId).toBe('T1');
    expect((await deps.db.meta.get('receiptSeq'))!.value).toBe(12);
    expect((await deps.db.meta.get('syncConfig'))!.value).toEqual({ url: creds.url, anonKey: creds.anonKey });
    expect(JSON.stringify(await deps.db.meta.toArray())).not.toContain(creds.password);
    expect(await deps.db.categories.get('pastry')).toMatchObject({ name: 'Pastry' });
  });

  it('keeps a higher local receiptSeq', async () => {
    const { deps, transport } = await bootWith(12);
    await deps.db.meta.put({ key: 'receiptSeq', value: 40 });
    await bindDevice(deps, fakeClient().client, creds, transport);
    expect((await deps.db.meta.get('receiptSeq'))!.value).toBe(40);
  });

  it('the next sale after binding never reuses a server receipt number', async () => {
    const { deps, aina, transport } = await bootWith(12);
    await bindDevice(deps, fakeClient().client, creds, transport);
    await openShift(deps, aina, 0);
    const { sale } = await sell(deps, aina, 'r1');
    expect(sale.receiptNo).toBe('T1-000013');
  });

  it('refuses a different device while old sales are unsynced', async () => {
    const { deps, aina, transport } = await bootWith(null);
    await deps.db.settings.update('settings', { deviceId: 'T0' });
    await openShift(deps, aina, 0);
    await sell(deps, aina, 'r1');
    const { client, auth } = fakeClient();
    const e = await bindDevice(deps, client, creds, transport).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ValidationError);
    expect((e as Error).message).toBe('Unsynced sales from device T0; export a backup first');
    expect(auth.signOut).toHaveBeenCalled();
    expect((await deps.db.settings.get('settings'))!.deviceId).toBe('T0');
    expect(await deps.db.meta.get('syncConfig')).toBeUndefined();
  });

  it('a failed sign-in stores nothing', async () => {
    const { deps, transport } = await bootWith(null);
    const { client, auth } = fakeClient();
    auth.signInWithPassword.mockResolvedValueOnce({ data: {}, error: { message: 'Invalid login credentials' } } as never);
    await expect(bindDevice(deps, client, creds, transport)).rejects.toThrow('Sign-in failed — check the email and password');
    expect(await deps.db.meta.get('syncConfig')).toBeUndefined();
  });

  it('rebinding to another server needs an empty outbox, checked before signing in', async () => {
    const { deps, aina, transport } = await bootWith(null);
    await deps.db.meta.put({ key: 'syncConfig', value: { url: 'https://old.supabase.co', anonKey: 'old' } });
    await openShift(deps, aina, 0);
    const { client, auth } = fakeClient();
    const e = await bindDevice(deps, client, creds, transport).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ValidationError);
    expect((e as Error).message).toBe('1 records not synced — sync or export a backup first');
    expect(auth.signInWithPassword).not.toHaveBeenCalled();
  });

  it('rebinding as another device needs an empty outbox even with no sales', async () => {
    const { deps, aina, transport } = await bootWith(null);
    await deps.db.settings.update('settings', { deviceId: 'T0' });
    await openShift(deps, aina, 0);
    const { client, auth } = fakeClient();
    const e = await bindDevice(deps, client, creds, transport).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ValidationError);
    expect((e as Error).message).toBe(
      'This tablet has 1 unsent records from device T0; the account is T1. Export a backup, then reset the tablet, or sign in as T0.',
    );
    expect(auth.signOut).toHaveBeenCalled();
    expect((await deps.db.settings.get('settings'))!.deviceId).toBe('T0');
  });

  it('rebinding to another server drops the old cursor and catalog', async () => {
    const { deps, transport } = await bootWith(null);
    await deps.db.meta.bulkPut([
      { key: 'syncConfig', value: { url: 'https://old.supabase.co', anonKey: 'old' } },
      { key: 'pullCursor', value: 999_999 },
    ]);
    await deps.db.categories.put({ id: 'old-only', name: 'Old', sortOrder: 0, active: true });
    await bindDevice(deps, fakeClient().client, creds, transport);
    expect(await deps.db.categories.get('old-only')).toBeUndefined();
    expect(await deps.db.categories.get('pastry')).toBeDefined();
    expect((await deps.db.meta.get('pullCursor'))!.value).toBeLessThan(999_999);
  });
});

describe('SyncProvider', () => {
  const pg = sharedServer();
  const pgOther = sharedServer();
  const creds = { url: 'https://x.supabase.co', anonKey: 'anon', email: 't1@bakery.test', password: 'pw' };
  // Timers that only fire when the test says so.
  let due: (() => void) | null = null;
  const fire = () => {
    const fn = due;
    due = null;
    fn?.();
  };
  const idleTimers = {
    setTimeout: (fn: () => void) => ((due = fn), 1),
    clearTimeout: () => void (due = null),
  };
  let holdPull = false;
  let releasePull: (() => void) | null = null;
  beforeEach(() => {
    due = null;
    holdPull = false;
    releasePull = null;
  });

  /** A supabase-like client whose rpc goes to a PGlite transport, for createSupabaseTransport. */
  function pgliteClient(t: SyncTransport): SupabaseClient {
    return {
      auth: {
        signInWithPassword: async () => ({ data: {}, error: null }),
        signOut: async () => ({ error: null }),
        getSession: async () => ({ data: { session: { access_token: 'x' } }, error: null }),
      },
      rpc: (name: string, args: Record<string, unknown>) => ({
        abortSignal: () =>
          t.rpc(name, args).then(
            (data) => ({ data, error: null, status: 200 }),
            (e: Error) => ({ data: null, error: { message: e.message }, status: 400 }),
          ),
      }),
    } as unknown as SupabaseClient;
  }

  async function mount() {
    const deps = { ...testDeps(), newId: () => randomUUID() } as T;
    await seedDemo(deps);
    const server = pg();
    const device = await addUser(server, 'device', 'T1');
    await seedServerFromDexie(server, deps.db);
    await deps.db.meta.put({ key: 'syncConfig', value: { url: creds.url, anonKey: creds.anonKey } });
    const inner = pgliteTransport(server, device);
    const transport: SyncTransport = {
      async rpc(name, args) {
        const r = await inner.rpc(name, args);
        if (name === 'sync_pull' && holdPull) {
          holdPull = false;
          await new Promise<void>((res) => (releasePull = res));
        }
        return r;
      },
    };
    const scheduler = new SyncScheduler(deps, transport, { timers: idleTimers });
    const fake = fakeClient();
    const makeClient = vi.fn(() => fakeClient().client);
    let ctx!: ReturnType<typeof useSync>;
    function Grab() {
      ctx = useSync();
      return null;
    }
    const view = render(
      <DepsProvider deps={deps}>
        <SyncProvider
          initial={{ config: { url: creds.url, anonKey: creds.anonKey }, client: fake.client, transport, scheduler }}
          makeClient={makeClient}
        >
          <Grab />
        </SyncProvider>
      </DepsProvider>,
    );
    return { deps, scheduler, fake, makeClient, view, ctx: () => ctx };
  }

  it('binds with the scheduler paused, so nothing is pushed under the new sign-in first', async () => {
    const { scheduler, fake, ctx } = await mount();
    const pausedAtSignIn: boolean[] = [];
    fake.auth.signInWithPassword.mockImplementation(async () => {
      pausedAtSignIn.push(scheduler.paused);
      return { data: {}, error: null };
    });
    await act(() => ctx().bind(creds));
    expect(pausedAtSignIn).toEqual([true]);
    expect(scheduler.paused).toBe(false);
  });

  it('after sign-out, binding to the same server reuses the auth client', async () => {
    const { makeClient, ctx } = await mount();
    await act(() => ctx().signOut());
    await act(() => ctx().bind(creds));
    expect(makeClient).not.toHaveBeenCalled();
  });

  it('stops its scheduler when unmounted', async () => {
    const { scheduler, view } = await mount();
    const stop = vi.spyOn(scheduler, 'stop');
    view.unmount();
    expect(stop).toHaveBeenCalled();
  });

  it('a failed bind to another server keeps the old settings, and the old scheduler still pushes', async () => {
    const { deps, scheduler, ctx, makeClient } = await mount();
    const other = pgOther();
    const otherDevice = await addUser(other, 'device', 'T9');
    await seedServerFromDexie(other, deps.db);
    await other.query(`insert into device_receipt_seq values ('T9', 50)`);
    const otherInner = pgliteTransport(other, otherDevice);
    makeClient.mockImplementation(() =>
      pgliteClient({
        rpc: async (name, args) => {
          if (name === 'sync_pull') throw new TransientSyncError('simulated: network down');
          return otherInner.rpc(name, args);
        },
      }),
    );
    let failure: unknown = null;
    await act(async () => {
      failure = await ctx().bind({ ...creds, url: 'https://other.supabase.co' }).catch((e: unknown) => e);
    });
    expect(failure).toBeInstanceOf(TransientSyncError);
    expect((await deps.db.settings.get('settings'))!.deviceId).toBe('T1');
    expect((await deps.db.meta.get('syncConfig'))!.value).toEqual({ url: creds.url, anonKey: creds.anonKey });
    expect(await deps.db.meta.get('receiptSeq')).toBeUndefined();

    const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
    await openShift(deps, aina.id, 0);
    const { sale } = await sell(deps, aina.id, 'after-failed-bind');
    expect(sale.receiptNo).toBe('T1-000001');
    await act(async () => {
      scheduler.syncNow();
      fire();
      await scheduler.settled();
    });
    expect(await deps.db.outbox.count()).toBe(0);
    const old = pg();
    expect((await old.query<{ id: string }>('select id from sales')).rows).toEqual([{ id: sale.id }]);
    expect((await other.query<{ n: number }>('select count(*)::int as n from sales')).rows[0]!.n).toBe(0);
  });

  it('binding another server waits out the old run, which applies nothing more from the old server', async () => {
    const { deps, scheduler, ctx, makeClient } = await mount();
    const oldServer = pg();
    await act(async () => {
      scheduler.syncNow();
      fire();
      await scheduler.settled();
    }); // the tablet is in step with the old server
    await oldServer.exec(`insert into categories (id, name) select 'old-' || g, 'Old' from generate_series(1, 50) g`);

    // The new server (another URL), reached through a client whose rpc goes to PGlite.
    const other = pgOther();
    const otherDevice = await addUser(other, 'device', 'T1');
    await seedServerFromDexie(other, deps.db);
    await other.query(`delete from categories where id like 'old-%'`);
    const otherInner = pgliteTransport(other, otherDevice);
    const otherTransport: SyncTransport = {
      async rpc(name, args) {
        const r = await otherInner.rpc(name, args);
        // If the bind got this far while the old run still holds its page, let the old run go on
        // now, in the middle of the new server's resync: the interleaving that mixes servers.
        if (name === 'sync_pull' && releasePull) {
          const go = releasePull;
          releasePull = null;
          go();
          await scheduler.settled();
        }
        return r;
      },
    };
    makeClient.mockImplementation(() => pgliteClient(otherTransport));

    // A run is in flight on the old server, its pull page held.
    holdPull = true;
    act(() => {
      scheduler.syncNow();
      fire();
    });
    await vi.waitFor(() => expect(releasePull).not.toBeNull());
    const bound = act(() => ctx().bind({ ...creds, url: 'https://other.supabase.co' }));
    // A correct bind waits for the old run, so release it from here after a while.
    await new Promise((r) => setTimeout(r, 300));
    releasePull?.();
    await bound;
    await scheduler.settled();
    expect((await deps.db.categories.toArray()).filter((c) => c.id.startsWith('old-'))).toEqual([]);
    expect(await deps.db.categories.get('pastry')).toBeDefined();
    expect((await deps.db.meta.get('syncConfig'))!.value).toMatchObject({ url: 'https://other.supabase.co' });
  });
});

describe('binding and resync (PGlite)', () => {
  const pg = sharedServer();
  const creds = { url: 'https://x.supabase.co', anonKey: 'anon', email: 't9@bakery.test', password: 'pw' };

  async function boot() {
    const deps = { ...testDeps(), newId: () => randomUUID() } as T;
    await seedDemo(deps);
    const server = pg();
    const device = await addUser(server, 'device', 'T9');
    await seedServerFromDexie(server, deps.db);
    await server.query(`insert into device_receipt_seq values ('T9', 50)`);
    return { deps, server, device };
  }

  const failingPull = (inner: SyncTransport): SyncTransport => ({
    rpc: async (name, args) => {
      if (name === 'sync_pull') throw new TransientSyncError('simulated: network down');
      return inner.rpc(name, args);
    },
  });

  it('a bind whose pull fails keeps the old device id, receipt sequence, config and cursor', async () => {
    const { deps, server, device } = await boot();
    const old = { url: 'https://old.supabase.co', anonKey: 'old' };
    await deps.db.meta.bulkPut([
      { key: 'syncConfig', value: old },
      { key: 'pullCursor', value: 7 },
      { key: 'receiptSeq', value: 3 },
    ]);
    const before = await deps.db.categories.toArray();
    const e = await bindDevice(deps, fakeClient().client, creds, failingPull(pgliteTransport(server, device))).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(TransientSyncError);
    expect((await deps.db.settings.get('settings'))!.deviceId).toBe('T1');
    expect((await deps.db.meta.get('receiptSeq'))!.value).toBe(3);
    expect((await deps.db.meta.get('syncConfig'))!.value).toEqual(old);
    expect((await deps.db.meta.get('pullCursor'))!.value).toBe(7);
    expect(await deps.db.categories.toArray()).toEqual(before);
  });

  it('binding to a server with no active owner is refused and stores nothing', async () => {
    const { deps, server, device } = await boot();
    // The server now refuses this state (last-owner guard); the tablet's own defence is still tested.
    await server.exec(`alter table staff disable trigger staff_keep_owner;
      update staff set active = false where role = 'owner';
      alter table staff enable trigger staff_keep_owner;`);
    await expect(bindDevice(deps, fakeClient().client, creds, pgliteTransport(server, device))).rejects.toThrow(
      'The server has no active owner',
    );
    expect(await deps.db.meta.get('syncConfig')).toBeUndefined();
    expect((await deps.db.settings.get('settings'))!.deviceId).toBe('T1');
  });

  it('seedDemo does not run after a bind, even with the catalog and staff gone', async () => {
    const { deps, server, device } = await boot();
    await bindDevice(deps, fakeClient().client, creds, pgliteTransport(server, device));
    await deps.db.transaction('rw', deps.db.staff, deps.db.categories, async () => {
      await deps.db.staff.clear();
      await deps.db.categories.clear();
    });
    await seedDemo(deps);
    expect(await deps.db.staff.count()).toBe(0);
    expect(await deps.db.categories.count()).toBe(0);
    expect((await deps.db.settings.get('settings'))!.deviceId).toBe('T9');
    // No settings row but a stored config: still not seeded.
    await deps.db.settings.clear();
    await seedDemo(deps);
    expect(await deps.db.staff.count()).toBe(0);
    expect(await deps.db.settings.count()).toBe(0);
  });
});

describe('SyncSettings', () => {
  it('"Full resync" is disabled once the device is signed out', async () => {
    const { client } = fakeClient();
    const transport: SyncTransport = { rpc: async () => ({ changes: [], cursor: 0, hasMore: false }) };
    const deps0 = testDeps();
    const scheduler = new SyncScheduler(deps0, transport, { timers: { setTimeout: () => 1, clearTimeout: () => undefined } });
    const config = { url: 'https://x.supabase.co', anonKey: 'k' };
    const { deps, user } = await setup({ config, client, transport, scheduler });
    await deps.db.meta.put({ key: 'syncConfig', value: config });
    await deps.db.outbox.clear();
    await openSync(user);
    expect(screen.getByRole('button', { name: 'Full resync' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Sign out device' }));
    await screen.findByText('Device signed out');
    expect(screen.getByRole('button', { name: 'Full resync' })).toBeDisabled();
  });

  it('the owner retries all problems or dismisses one', async () => {
    const { deps, user } = await setup();
    const rows = await deps.db.outbox.orderBy('seq').toArray();
    await deps.db.transaction('rw', deps.db.outbox, deps.db.syncProblems, async () => {
      for (const row of rows) await deps.db.syncProblems.add({ row, error: 'rejected: bad payload', at: deps.now().toISOString() });
      await deps.db.outbox.clear();
    });
    await openSync(user);
    const list = await screen.findByRole('list', { name: 'Sync problems' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);

    await user.click(within(list).getAllByRole('button', { name: /^Dismiss/ })[0]!);
    let dialog = await screen.findByRole('dialog', { name: 'Owner PIN to dismiss' });
    for (const d of '111111') await user.click(within(dialog).getByRole('button', { name: d }));
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(1));

    await user.click(screen.getByRole('button', { name: 'Retry problems' }));
    dialog = await screen.findByRole('dialog', { name: 'Owner PIN to retry' });
    for (const d of '111111') await user.click(within(dialog).getByRole('button', { name: d }));
    expect(await screen.findByText('1 re-queued')).toBeInTheDocument();
    expect(await deps.db.syncProblems.count()).toBe(0);
    expect((await deps.db.outbox.toArray()).map((r) => r.actionId)).toEqual([rows[1]!.actionId]);
  });

  it('a shift refused over a shared cash drawer names the other tablet and both ways out', async () => {
    const { deps, user } = await setup();
    const s = (await deps.db.settings.get('settings'))!;
    await deps.db.settings.put({ ...s, outlet: { id: 'o1', code: 'MAIN', name: 'Main', address: '', phone: '', assignmentId: 'a1', drawerSharedWith: ['T2'] } });
    const [row] = await deps.db.outbox.orderBy('seq').toArray();
    await deps.db.syncProblems.add({ row: { ...row!, kind: 'shift', recordId: 'sh9' }, error: 'rejected: shift already open', at: deps.now().toISOString() });
    await openSync(user);
    const list = await screen.findByRole('list', { name: 'Sync problems' });
    expect(list).toHaveTextContent('The shift was not accepted: this tablet shares its cash drawer with T2, whose shift was open.');
    expect(list).toHaveTextContent('Close the shift on T2 first, or give this tablet its own drawer in the back office under Devices. Then tap Retry problems.');
    expect(list).not.toHaveTextContent('rejected:');
  });

  it('a bind that cannot reach the server says so, without the raw error', async () => {
    // The client signs in, but the sync_bootstrap call finds no network (postgrest-js status 0).
    const offline = () =>
      ({
        auth: {
          signInWithPassword: async () => ({ data: {}, error: null }),
          signOut: async () => ({ error: null }),
          getSession: async () => ({ data: { session: { access_token: 'x' } }, error: null }),
        },
        rpc: () => ({
          abortSignal: async () => ({ data: null, error: { message: 'TypeError: Failed to fetch' }, status: 0 }),
        }),
      }) as unknown as SupabaseClient;
    const { user } = await setup(NO_SYNC, offline);
    await openSync(user);
    const form = screen.getByRole('form', { name: 'Bind device' });
    await user.type(within(form).getByLabelText('Server URL'), 'https://x.supabase.co');
    await user.type(within(form).getByLabelText('Anon key'), 'k');
    await user.type(within(form).getByLabelText('Device email'), 'a@b.test');
    await user.type(within(form).getByLabelText('Password'), 'pw');
    await user.click(within(form).getByRole('button', { name: 'Bind device' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('No connection — try again');
  });
});
