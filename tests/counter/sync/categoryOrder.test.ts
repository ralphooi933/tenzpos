import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { seedDemo } from '../../../src/counter/db/seed';
import { listSellable, searchSellable } from '../../../src/counter/services/catalog';
import { saveCategoryOrder } from '../../../src/counter/services/categoryOrder';
import { openShift } from '../../../src/counter/services/shift';
import { exportBackup, importBackup } from '../../../src/counter/sync/backup';
import { toServer } from '../../../src/counter/sync/mapping';
import { pullChanges } from '../../../src/counter/sync/pull';
import { pushOutbox } from '../../../src/counter/sync/push';
import { addUser, sharedServer } from '../../server/harness';
import { testDeps } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from './pgliteTransport';

type T = ReturnType<typeof testDeps>;

let deps: T;
let server: PGlite;
let device: string;
let ids: string[];

const transport = () => pgliteTransport(server, device);
const localOrder = async () => (await deps.db.categories.toArray()).sort((a, b) => a.sortOrder - b.sortOrder).map((c) => c.id);
const serverOrder = async () =>
  (await server.query<{ id: string }>(`select id from categories order by sort_order, id`)).rows.map((r) => r.id);

const sharedPg = sharedServer();
beforeEach(async () => {
  deps = { ...testDeps(), newId: () => randomUUID() } as T;
  const seeded = await seedDemo(deps);
  server = sharedPg();
  device = await addUser(server, 'device', 'T1');
  await seedServerFromDexie(server, deps.db);
  await openShift(deps, seeded.staffIds[0]!, 10000);
  await pushOutbox(deps, transport(), 'T1');
  await pullChanges(deps, transport());
  ids = await localOrder();
  expect(ids.length).toBeGreaterThan(2);
});

describe('saveCategoryOrder', () => {
  it('writes the new sortOrder and queues one category_order action with the ids in order', async () => {
    const next = [...ids.slice(1), ids[0]!];
    await saveCategoryOrder(deps, next);
    expect(await localOrder()).toEqual(next);
    const rows = await deps.db.outbox.where('kind').equals('category_order').toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toEqual({ kind: 'category_order', ids: next });
    expect(toServer(rows[0]!.payload, 'T1')).toEqual({
      rpc: 'sync_push_category_order',
      payload: { order: next.map((id) => ({ id, device_id: 'T1' })) },
    });
  });

  it('queues nothing when the order did not change', async () => {
    await saveCategoryOrder(deps, ids);
    await deps.db.outbox.where('kind').equals('category_order').delete();
    await saveCategoryOrder(deps, ids);
    expect(await deps.db.outbox.where('kind').equals('category_order').count()).toBe(0);
  });

  it('reaches the server on push', async () => {
    const next = [...ids].reverse();
    await saveCategoryOrder(deps, next);
    expect((await pushOutbox(deps, transport(), 'T1')).problems).toBe(0);
    expect(await serverOrder()).toEqual(next);
    expect(await deps.db.outbox.count()).toBe(0);
  });

  it('a pull before the push does not put the old order back', async () => {
    const next = [...ids].reverse();
    await saveCategoryOrder(deps, next);
    // The server rows change meanwhile (a back-office rename), so the pull carries every category.
    await server.query(`update categories set name = name || ' ', updated_at = now()`);
    await pullChanges(deps, transport());
    expect(await localOrder()).toEqual(next);
    // After the push, the order the server holds is the tablet's.
    await pushOutbox(deps, transport(), 'T1');
    await pullChanges(deps, transport());
    expect(await localOrder()).toEqual(next);
  });

  it('survives a backup export and import', async () => {
    const next = [...ids].reverse();
    await saveCategoryOrder(deps, next);
    const file = await exportBackup(deps);
    await deps.db.outbox.clear();
    await importBackup(deps, JSON.parse(JSON.stringify(file)));
    const rows = await deps.db.outbox.where('kind').equals('category_order').toArray();
    expect(rows.map((r) => r.payload)).toEqual([{ kind: 'category_order', ids: next }]);
  });
});

describe('searchSellable', () => {
  it('matches item name, variant name and SKU, case-insensitively, across categories', async () => {
    const groups = await listSellable(deps);
    const all = groups.flatMap((g) => g.items);
    const first = all[0]!;
    const byName = searchSellable(groups, first.item.name.toUpperCase());
    expect(byName.map((x) => x.item.id)).toContain(first.item.id);
    const sku = first.variants[0]!.sku;
    expect(searchSellable(groups, sku.toLowerCase()).map((x) => x.item.id)).toContain(first.item.id);
    expect(searchSellable(groups, first.variants[0]!.name.slice(0, 3).toLowerCase()).length).toBeGreaterThan(0);
    expect(searchSellable(groups, 'zzzz-no-such-thing')).toEqual([]);
    expect(searchSellable(groups, '   ')).toEqual([]);
  });

  it('treats Chinese as a plain substring', () => {
    const v = (name: string, sku: string) => ({ id: sku, sku, name } as never);
    const groups = [
      {
        category: { id: 'c', name: 'Bread', sortOrder: 0, active: true },
        items: [
          { item: { id: 'i1', name: '牛角包 Croissant' } as never, variants: [v('牛角包', 'CRS-1')], addons: [] },
          { item: { id: 'i2', name: 'Loaf' } as never, variants: [v('白面包', 'LOAF-1')], addons: [] },
        ],
      },
    ];
    expect(searchSellable(groups, '牛角').map((x) => x.item.id)).toEqual(['i1']);
    expect(searchSellable(groups, '面包').map((x) => x.item.id)).toEqual(['i2']);
    expect(searchSellable(groups, 'loaf-1').map((x) => x.item.id)).toEqual(['i2']);
  });

  it('a match on one variant keeps only that variant; an item-name match keeps all', () => {
    const v = (name: string, sku: string) => ({ id: sku, sku, name } as never);
    const groups = [
      {
        category: { id: 'c', name: 'Cakes', sortOrder: 0, active: true },
        items: [
          { item: { id: 'i1', name: 'Swiss Roll' } as never, variants: [v('Swiss Roll - Pandan', 'SR-P'), v('Swiss Roll - Oreo', 'SR-O')], addons: [] },
        ],
      },
    ];
    expect(searchSellable(groups, 'pandan')[0]!.variants.map((x) => x.name)).toEqual(['Swiss Roll - Pandan']);
    expect(searchSellable(groups, 'sr-o')[0]!.variants.map((x) => x.name)).toEqual(['Swiss Roll - Oreo']);
    expect(searchSellable(groups, 'swiss')[0]!.variants).toHaveLength(2);
  });
});
