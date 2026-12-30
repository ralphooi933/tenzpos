import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { seedDemo } from '../../../src/counter/db/seed';
import { ValidationError } from '../../../src/counter/services/errors';
import { openShift } from '../../../src/counter/services/shift';
import { bindDevice } from '../../../src/counter/sync/pull';
import { addUser, DEFAULT_SHOP, sharedServer } from '../../server/harness';
import { testDeps } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from './pgliteTransport';

const creds = { url: 'https://x.supabase.co', anonKey: 'anon', email: 't1@shop.test', password: 'pw' };
const client = () =>
  ({ auth: { signInWithPassword: vi.fn(async () => ({ data: {}, error: null })), signOut: vi.fn(async () => ({ error: null })) } }) as unknown as SupabaseClient;

describe('device binding follows the device login shop', () => {
  const pg = sharedServer();
  let deps: ReturnType<typeof testDeps>;
  let aina: string;
  let transport: ReturnType<typeof pgliteTransport>;

  beforeEach(async () => {
    deps = { ...testDeps(), newId: () => randomUUID() } as ReturnType<typeof testDeps>;
    aina = (await seedDemo(deps)).staffIds[0]!;
    const server = pg();
    const device = await addUser(server, 'device', 'T1');
    await seedServerFromDexie(server, deps.db);
    transport = pgliteTransport(server, device);
  });

  it('remembers the shop the tablet was bound to', async () => {
    await bindDevice(deps, client(), creds, transport);
    expect((await deps.db.meta.get('shopId'))!.value).toBe(DEFAULT_SHOP);
  });

  it('a login of another shop starts clean: old catalog gone, new shop remembered', async () => {
    await deps.db.meta.put({ key: 'shopId', value: randomUUID() });
    await deps.db.categories.put({ id: 'other-shop-only', name: 'Old', sortOrder: 0, active: true });
    await bindDevice(deps, client(), creds, transport);
    expect(await deps.db.categories.get('other-shop-only')).toBeUndefined();
    expect((await deps.db.meta.get('shopId'))!.value).toBe(DEFAULT_SHOP);
  });

  it('refuses a login of another shop while actions of the old shop are queued', async () => {
    await bindDevice(deps, client(), creds, transport);
    await deps.db.meta.put({ key: 'shopId', value: randomUUID() });
    await openShift(deps, aina, 0);
    const e = await bindDevice(deps, client(), creds, transport).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ValidationError);
    expect((e as Error).message).toMatch(/unsent records from another shop. Sync first/);
    expect((e as Error).message).toMatch(/ask the owner/);
    expect(await deps.db.outbox.count()).toBe(1);
  });

  it('refuses to bind when the server names no shop, and changes nothing', async () => {
    const noShop = {
      rpc: async (name: string, args: Record<string, unknown>) => {
        const r = await transport.rpc(name, args);
        return name === 'sync_bootstrap' ? { ...(r as object), shopId: null } : r;
      },
    };
    const before = await deps.db.categories.count();
    const e = await bindDevice(deps, client(), creds, noShop).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ValidationError);
    expect((e as Error).message).toMatch(/did not say which shop/);
    expect(await deps.db.meta.get('shopId')).toBeUndefined();
    expect(await deps.db.categories.count()).toBe(before);
  });

  it('refuses a login of another shop while Sync problems is not empty', async () => {
    await bindDevice(deps, client(), creds, transport);
    await deps.db.meta.put({ key: 'shopId', value: randomUUID() });
    await deps.db.syncProblems.add({ row: { actionId: 'x', kind: 'sale', recordId: 'r', payload: {} as never, createdAt: 'now' }, error: 'e', at: 'now' });
    const e = await bindDevice(deps, client(), creds, transport).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ValidationError);
    expect((e as Error).message).toMatch(/under Sync problems/);
    expect(await deps.db.syncProblems.count()).toBe(1);
  });

  it('a change of shop wipes every shop-scoped store, outbox history included, and says so', async () => {
    await bindDevice(deps, client(), creds, transport);
    const shift = await openShift(deps, aina, 0);
    // The shift is sent, so the outbox is empty; local sales data of the old shop is still on the tablet.
    await deps.db.outbox.clear();
    await deps.db.meta.put({ key: 'shopId', value: randomUUID() });
    await deps.db.meta.put({ key: 'pinFails', value: 3 });
    await deps.db.syncConflicts.add({ kind: 'voucher', recordId: 'v', local: {}, server: {}, at: 'now' });
    await deps.db.settings.put({ ...(await deps.db.settings.get('settings'))!, businessName: 'Old Shop Sdn Bhd', holidays: ['2026-01-01'] });
    const r = await bindDevice(deps, client(), creds, transport);
    expect(r).toMatchObject({ shopId: DEFAULT_SHOP, shopChanged: true });
    expect(await deps.db.shifts.get(shift.id)).toBeUndefined();
    expect(await deps.db.syncConflicts.count()).toBe(0);
    expect(await deps.db.meta.get('pinFails')).toBeUndefined();
    const s = (await deps.db.settings.get('settings'))!;
    expect(s.businessName).not.toBe('Old Shop Sdn Bhd');
    expect(s.holidays).toEqual([]);
    expect((await deps.db.meta.get('shopId'))!.value).toBe(DEFAULT_SHOP);
    expect(await deps.db.staff.count()).toBeGreaterThan(0);
  });

  it('wipes nothing when the same shop binds again', async () => {
    await bindDevice(deps, client(), creds, transport);
    const shift = await openShift(deps, aina, 0);
    await deps.db.outbox.clear();
    const r = await bindDevice(deps, client(), creds, transport);
    expect(r.shopChanged).toBe(false);
    expect(await deps.db.shifts.get(shift.id)).toBeDefined();
  });
});
