import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { seedDemo } from '../../../src/counter/db/seed';
import { addItem } from '../../../src/counter/services/catalogItem';
import { listSellable } from '../../../src/counter/services/catalog';
import { ValidationError } from '../../../src/counter/services/errors';
import { openShift } from '../../../src/counter/services/shift';
import { currentStock } from '../../../src/counter/services/stock';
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
let aina: string;
let ownerId: string;
let categoryId: string;

const transport = () => pgliteTransport(server, device);
const args = (over: Partial<Parameters<typeof addItem>[1]> = {}) => ({
  itemId: randomUUID(),
  variantId: randomUUID(),
  requestId: randomUUID(),
  staffId: aina,
  approvedBy: ownerId,
  name: 'Cheese Tart',
  categoryId,
  priceSen: 650,
  ...over,
});

const sharedPg = sharedServer();
beforeEach(async () => {
  deps = { ...testDeps(), newId: () => randomUUID() } as T;
  const seeded = await seedDemo(deps);
  aina = seeded.staffIds[0]!;
  ownerId = seeded.ownerId;
  categoryId = (await deps.db.categories.toArray())[0]!.id;
  server = sharedPg();
  device = await addUser(server, 'device', 'T1');
  await seedServerFromDexie(server, deps.db);
  await openShift(deps, aina, 10000);
  await pushOutbox(deps, transport(), 'T1'); // the shift
  await pullChanges(deps, transport());
});

describe('addItem service', () => {
  it('writes the item, one default variant, an opening stock-in and two outbox actions in order', async () => {
    const a = args({ openingStock: 12 });
    const { item, variant } = await addItem(deps, a);
    expect(item).toMatchObject({ id: a.itemId, name: 'Cheese Tart', categoryId, photoUrl: null, active: true });
    expect(variant).toMatchObject({
      id: a.variantId, itemId: a.itemId, categoryId, name: 'Cheese Tart', priceSen: 650, costSen: 0,
      lowStockThreshold: 0, isClearance: false, clearanceOfVariantId: null, active: true, sku: 'CHEESE-TART',
    });
    expect((await currentStock(deps))[variant.id]!.onHand).toBe(12);
    const m = (await deps.db.stockMovements.where('variantId').equals(variant.id).toArray())[0]!;
    expect(m).toMatchObject({ type: 'baked_in', qty: 12, reason: 'Opening stock', requestId: a.requestId });
    const rows = await deps.db.outbox.orderBy('seq').toArray();
    expect(rows.map((r) => r.kind)).toEqual(['catalog_item', 'stock']);
    const groups = await listSellable(deps);
    expect(groups.flatMap((g) => g.items).some((x) => x.item.id === a.itemId)).toBe(true);
  });

  it('writes no stock action without an opening stock', async () => {
    await addItem(deps, args());
    expect((await deps.db.outbox.toArray()).map((r) => r.kind)).toEqual(['catalog_item']);
    expect(await deps.db.stockMovements.count()).toBe(0);
  });

  it('is idempotent on the item id', async () => {
    const a = args({ openingStock: 3 });
    await addItem(deps, a);
    await addItem(deps, a);
    expect(await deps.db.items.where('id').equals(a.itemId).count()).toBe(1);
    expect(await deps.db.outbox.count()).toBe(2);
  });

  it('suggests a SKU that is not taken', async () => {
    await addItem(deps, args());
    const second = await addItem(deps, args());
    expect(second.variant.sku).toBe('CHEESE-TART-2');
  });

  it('rejects bad input and writes nothing', async () => {
    const bad = [
      args({ name: '  ' }),
      args({ name: 'x'.repeat(61) }),
      args({ categoryId: 'nope' }),
      args({ priceSen: 0 }),
      args({ openingStock: -1 }),
      args({ openingStock: 1.5 }),
    ];
    for (const a of bad) await expect(addItem(deps, a)).rejects.toThrow(ValidationError);
    expect(await deps.db.outbox.count()).toBe(0);
  });

  it('rolls everything back when the opening stock cannot be written (no shift)', async () => {
    await deps.db.shifts.clear();
    const a = args({ openingStock: 2 });
    await expect(addItem(deps, a)).rejects.toThrow();
    expect(await deps.db.items.get(a.itemId)).toBeUndefined();
    expect(await deps.db.outbox.count()).toBe(0);
  });
});

describe('catalog_item push', () => {
  it('maps to sync_push_catalog_item with device-stamped snake_case records', async () => {
    const { item, variant } = await addItem(deps, args());
    const call = toServer({ kind: 'catalog_item', item, variant, approvedBy: ownerId }, 'T1');
    expect(call.rpc).toBe('sync_push_catalog_item');
    expect(call.payload.item).toMatchObject({ id: item.id, device_id: 'T1', category_id: categoryId, sort_order: item.sortOrder });
    expect(call.payload.variant).toMatchObject({ id: variant.id, device_id: 'T1', item_id: item.id, price_sen: 650, sku: 'CHEESE-TART' });
    expect(call.payload.approved_by).toBe(ownerId);
  });

  it('stores the approving owner on the outbox payload', async () => {
    await addItem(deps, args());
    const row = (await deps.db.outbox.orderBy('seq').first())!;
    expect(row.payload).toMatchObject({ kind: 'catalog_item', approvedBy: ownerId });
  });

  it('a row approved by a staff member (not an owner) moves to sync problems', async () => {
    // Aina is a cashier on the server (no catalog permission).
    await server.exec(`update staff set role_id = (select id from shop_roles where preset = 'cashier') where id = '${aina}'`);
    await addItem(deps, args({ approvedBy: aina }));
    const r = await pushOutbox(deps, transport(), 'T1');
    expect(r.problems).toBe(1);
    expect((await deps.db.syncProblems.toArray())[0]!.error).toContain('owner approval needed');
  });

  it('a row for a category that is inactive on the server moves to sync problems', async () => {
    await addItem(deps, args());
    await server.query(`update categories set active = false where id = $1`, [categoryId]);
    const r = await pushOutbox(deps, transport(), 'T1');
    expect(r.problems).toBe(1);
    expect((await deps.db.syncProblems.toArray())[0]!.error).toContain('inactive category');
  });

  it('creates the rows on the server, then the stock, and a later pull neither duplicates nor changes them', async () => {
    const a = args({ openingStock: 5 });
    const { item, variant } = await addItem(deps, a);
    expect(await pushOutbox(deps, transport(), 'T1')).toEqual({ pushed: 2, problems: 0, stoppedBy: 'done' });
    expect((await server.query(`select name from items where id = $1`, [item.id])).rows).toEqual([{ name: 'Cheese Tart' }]);
    expect((await server.query(`select coalesce(sum(qty),0)::int as n from stock_movements where variant_id = $1`, [variant.id])).rows[0]).toEqual({ n: 5 });

    const before = { items: await deps.db.items.count(), variants: await deps.db.variants.count() };
    await pullChanges(deps, transport());
    expect({ items: await deps.db.items.count(), variants: await deps.db.variants.count() }).toEqual(before);
    expect(await deps.db.items.get(item.id)).toMatchObject(item);
    expect(await deps.db.variants.get(variant.id)).toMatchObject(variant);
    expect(await deps.db.stockMovements.where('variantId').equals(variant.id).count()).toBe(1);
  });

  it('replaying the same outbox row is answered duplicate and applies', async () => {
    await addItem(deps, args());
    const row = (await deps.db.outbox.orderBy('seq').first())!;
    const call = toServer(row.payload, 'T1');
    await transport().rpc(call.rpc, { p: { action_id: row.actionId, ...call.payload } });
    expect(await pushOutbox(deps, transport(), 'T1')).toEqual({ pushed: 1, problems: 0, stoppedBy: 'done' });
    expect((await server.query(`select count(*)::int as n from items where name = 'Cheese Tart'`)).rows[0]).toEqual({ n: 1 });
  });

  it('a row the server rejects (a category only this tablet has) moves to sync problems', async () => {
    await deps.db.categories.add({ id: 'local-only', name: 'Local', sortOrder: 99, active: true });
    await addItem(deps, args({ categoryId: 'local-only' }));
    const r = await pushOutbox(deps, transport(), 'T1');
    expect(r.problems).toBe(1);
    expect((await deps.db.syncProblems.toArray())[0]!.error).toContain('unknown category');
  });
});

describe('catalog_item backup', () => {
  it('exports a queued item and restores it insert-only on a fresh tablet', async () => {
    const { item, variant } = await addItem(deps, args());
    const file = await exportBackup(deps);
    const other = { ...testDeps(), newId: () => randomUUID() } as T;
    await seedDemo(other);
    const text = JSON.stringify(file);
    const result = await importBackup(other, JSON.parse(text));
    expect(result.imported).toBeGreaterThan(0);
    expect(await other.db.items.get(item.id)).toEqual(item);
    expect(await other.db.variants.get(variant.id)).toEqual(variant);
    expect((await other.db.outbox.toArray()).map((r) => r.kind)).toContain('catalog_item');
  });
});
