import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import type { SupabaseClient } from '@supabase/supabase-js';
import { seedDemo } from '../../../src/counter/db/seed';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { bindDevice, fullResync } from '../../../src/counter/sync/pull';
import { pushOutbox } from '../../../src/counter/sync/push';
import { RejectedSyncError, type SyncTransport } from '../../../src/counter/sync/transport';
import { addUser, sharedServer } from '../../server/harness';
import { cartOf, testDeps } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from '../sync/pgliteTransport';

/* Attack: the queue of unsent sales. */

const pg = sharedServer();
let deps: ReturnType<typeof testDeps>;
let server: PGlite;
let device: string;
let aina: string;

beforeEach(async () => {
  deps = { ...testDeps(), newId: () => randomUUID() } as ReturnType<typeof testDeps>;
  aina = (await seedDemo(deps)).staffIds[0]!;
  server = pg();
  device = await addUser(server, 'device', 'T1');
  await seedServerFromDexie(server, deps.db);
  await fullResync(deps, pgliteTransport(server, device));
  await openShift(deps, aina, 10_000);
});

const sell = () => completeSale(deps, { requestId: randomUUID(), staffId: aina, cart: cartOf([{ variantId: 'muffin', qty: 1 }], 'card'), tenderedSen: null });
const onServer = async () => (await server.query<{ n: number }>('select count(*)::int as n from sales')).rows[0]!.n;
const refuse: SyncTransport = { rpc: async () => { throw new RejectedSyncError('no permission (manual_discount)'); } };

describe('queue', () => {
  it('two tabs sending at once, with lost answers: every sale arrives once', async () => {
    for (let i = 0; i < 6; i++) await sell();
    const lossy = pgliteTransport(server, device, { mode: 'drop-after', failTimes: 3 });
    for (let i = 0; i < 6; i++) await Promise.all([pushOutbox(deps, lossy, 'T1'), pushOutbox(deps, lossy, 'T1')]);
    expect(await deps.db.outbox.count()).toBe(0);
    expect(await deps.db.syncProblems.count()).toBe(0);
    expect(await onServer()).toBe(6);
  });

  it('F: offline sales of someone who has since left the shop still reach the books', async () => {
    await sell();
    await server.query('update staff set active = false where id = $1', [aina]);
    await pushOutbox(deps, pgliteTransport(server, device), 'T1');
    expect((await deps.db.syncProblems.toArray()).map((p) => `${p.row.kind}: ${p.error}`)).toEqual([]);
    expect(await onServer()).toBe(1);
  });

  it('F: two tabs: a refused sale is listed once', async () => {
    await deps.db.outbox.clear();
    await sell();
    await Promise.all([pushOutbox(deps, refuse, 'T1'), pushOutbox(deps, refuse, 'T1')]);
    expect(await deps.db.syncProblems.count()).toBe(1);
  });

  it('F: moving the tablet to another shop does not silently throw away a sale the server refused', async () => {
    await deps.db.outbox.clear();
    await sell();
    await pushOutbox(deps, refuse, 'T1');
    expect(await deps.db.syncProblems.count()).toBe(1);
    await deps.db.meta.put({ key: 'shopId', value: randomUUID() }); // the tablet was another shop's until now
    const client = { auth: { signInWithPassword: vi.fn(async () => ({ data: {}, error: null })), signOut: vi.fn(async () => ({ error: null })) } } as unknown as SupabaseClient;
    const creds = { url: 'https://x.supabase.co', anonKey: 'anon', email: 't1@shop.test', password: 'pw' };
    const moved = await bindDevice(deps, client, creds, pgliteTransport(server, device)).then(() => true, () => false);
    const kept = (await deps.db.syncProblems.count()) === 1;
    expect({ moved, kept }).not.toEqual({ moved: true, kept: false });
  });
});
