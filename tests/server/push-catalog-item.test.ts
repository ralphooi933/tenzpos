import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { as, sharedServer } from './harness';
import * as fx from './fixtures';
import type { Json } from './fixtures';

let db: PGlite;
let owner: string;
let t1: string;

const push = (user: string, p: Json) => fx.push(db, user, 'sync_push_catalog_item', p);
const count = (sql: string, params: unknown[] = []) => fx.count(db, sql, params);
const one = <T>(sql: string, params: unknown[] = []) => fx.one<T>(db, sql, params);

function action(over: { item?: Json; variant?: Json; device?: string; approved_by?: string | null } = {}): Json {
  const a = actionBody(over);
  return typeof a.approved_by === 'string' ? fx.approve(a, 'catalog_item', a.approved_by) : a;
}

function actionBody(over: { item?: Json; variant?: Json; device?: string; approved_by?: string | null } = {}): Json {
  const device = over.device ?? 'T1';
  return {
    action_id: randomUUID(),
    approved_by: 'own1',
    item: { id: 'ni1', device_id: device, name: 'Cheese Tart', category_id: 'c1', photo_url: null, sort_order: 1, active: true, ...over.item },
    variant: {
      id: 'nv1', device_id: device, sku: 'CHEESE-TART', item_id: 'ni1', category_id: 'c1', name: 'Cheese Tart',
      price_sen: 650, cost_sen: 0, low_stock_threshold: 0, is_clearance: false, clearance_of_variant_id: null, active: true,
      ...over.variant,
    },
    ...('approved_by' in over ? { approved_by: over.approved_by } : {}),
  };
}

const server1 = sharedServer();
beforeEach(async () => {
  db = server1();
  ({ owner, t1 } = await fx.seedPushServer(db));
});

describe('sync_push_catalog_item', () => {
  it('lets a device create an item and its variant, and logs both for pull', async () => {
    const r = await push(t1, action());
    expect(r).toEqual({ status: 'ok' });
    const v = await one<{ sku: string; price_sen: number; cost_sen: number; active: boolean; category_id: string }>(
      `select sku, price_sen, cost_sen, active, category_id from variants where id = 'nv1'`,
    );
    expect(v).toEqual({ sku: 'CHEESE-TART', price_sen: 650, cost_sen: 0, active: true, category_id: 'c1' });
    expect(await one<{ name: string }>(`select name from items where id = 'ni1'`)).toEqual({ name: 'Cheese Tart' });
    expect(await count(`select * from change_log where (table_name = 'items' and row_id = 'ni1') or (table_name = 'variants' and row_id = 'nv1')`)).toBe(2);
  });

  it('is idempotent on a repeat of the action', async () => {
    const a = action();
    await push(t1, a);
    expect((await push(t1, a)).status).toBe('duplicate');
    expect(await count(`select * from items where id = 'ni1'`)).toBe(1);
    expect(await count(`select * from variants where id = 'nv1'`)).toBe(1);
  });

  it('never overwrites an existing item id', async () => {
    const r = await push(t1, action({ item: { id: 'i1', name: 'Hijack' }, variant: { id: 'nv2', item_id: 'i1', price_sen: 1 } }));
    expect(r).toEqual({ status: 'exists' });
    expect(await one<{ name: string }>(`select name from items where id = 'i1'`)).toEqual({ name: 'Loaf' });
    expect(await count(`select * from variants where id = 'nv2'`)).toBe(0);
  });

  it('never overwrites an existing variant id', async () => {
    const r = await push(t1, action({ variant: { id: 'v1' } }));
    expect(r).toEqual({ status: 'exists' });
    expect(await count(`select * from items where id = 'ni1'`)).toBe(0);
    expect((await one<{ price_sen: number }>(`select price_sen from variants where id = 'v1'`)).price_sen).toBe(450);
  });

  it('keeps the item when the SKU is already used, with a suffixed SKU', async () => {
    await push(t1, action({ variant: { sku: 'loaf-1' } }));
    const v = await one<{ sku: string }>(`select sku from variants where id = 'nv1'`);
    expect(v.sku).toBe('loaf-1-nv1');
  });

  it('handles two SKU collisions in a row', async () => {
    await push(t1, action({ variant: { sku: 'loaf-1' } }));
    await db.query(`insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen) values ('x1', 'loaf-1-nv2', 'i1', 'c1', 'x', 100, 0)`);
    await push(t1, action({ item: { id: 'ni2' }, variant: { id: 'nv2', item_id: 'ni2', sku: 'loaf-1' } }));
    expect((await one<{ sku: string }>(`select sku from variants where id = 'nv2'`)).sku).toBe('loaf-1-nv2-2');
  });

  it('rejects after 20 SKU collisions', async () => {
    await db.query(`insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen) values ('b0', 'bun', 'i1', 'c1', 'x', 100, 0), ('b1', 'bun-nv1', 'i1', 'c1', 'x', 100, 0)`);
    for (let n = 2; n <= 19; n++) {
      await db.query(`insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen) values ($1, $2, 'i1', 'c1', 'x', 100, 0)`, [`b${n}`, `bun-nv1-${n}`]);
    }
    await expect(push(t1, action({ variant: { sku: 'bun' } }))).rejects.toThrow('rejected: no free sku');
    expect(await count(`select * from items where id = 'ni1'`)).toBe(0);
  });

  it('rejects an approver without the catalog permission (a cashier), an unknown one and a missing one', async () => {
    await db.exec(`insert into staff (id, name, role, pin) values ('csh1', 'Cashier', 'staff', '{}')`);
    await expect(push(t1, action({ approved_by: 'csh1' }))).rejects.toThrow('rejected: owner approval needed');
    await expect(push(t1, action({ approved_by: 'nobody' }))).rejects.toThrow('rejected: owner approval needed');
    await expect(push(t1, action({ approved_by: null }))).rejects.toThrow('rejected: owner approval needed');
    await db.query(`insert into staff (id, name, role, pin) values ('own2', 'Second owner', 'owner', '{}')`);
    await db.query(`update staff set active = false where id = 'own1'`);
    await expect(push(t1, action())).rejects.toThrow('rejected: owner approval needed');
    expect(await count(`select * from items where id = 'ni1'`)).toBe(0);
  });

  it('rejects an inactive category', async () => {
    await db.query(`update categories set active = false where id = 'c1'`);
    await expect(push(t1, action())).rejects.toThrow('rejected: inactive category');
    expect(await count(`select * from items where id = 'ni1'`)).toBe(0);
  });

  it('rejects an unknown category', async () => {
    await expect(push(t1, action({ item: { category_id: 'nope' }, variant: { category_id: 'nope' } }))).rejects.toThrow('rejected: unknown category');
    expect(await count(`select * from items where id = 'ni1'`)).toBe(0);
  });

  it('rejects a bad name and a bad price', async () => {
    await expect(push(t1, action({ item: { name: '   ' } }))).rejects.toThrow('rejected: bad name');
    await expect(push(t1, action({ item: { name: 'x'.repeat(61) } }))).rejects.toThrow('rejected: bad name');
    await expect(push(t1, action({ variant: { price_sen: 0 } }))).rejects.toThrow('rejected: bad price');
    await expect(push(t1, action({ variant: { price_sen: 4.5 } }))).rejects.toThrow('rejected: bad price');
    await expect(push(t1, action({ variant: { item_id: 'other' } }))).rejects.toThrow('rejected: bad payload');
  });

  it("rejects a payload whose device_id is not the caller's", async () => {
    await expect(push(t1, action({ device: 'T2' }))).rejects.toThrow('rejected: wrong device');
  });

  it('ignores the client for cost, clearance, active and photo', async () => {
    await push(t1, action({
      item: { photo_url: 'http://x/y.png', active: false },
      variant: { cost_sen: 999, low_stock_threshold: 5, active: false },
    }));
    expect(await one(`select cost_sen, low_stock_threshold, active, is_clearance from variants where id = 'nv1'`)).toEqual({
      cost_sen: 0, low_stock_threshold: 0, active: true, is_clearance: false,
    });
    expect(await one(`select photo_url, active from items where id = 'ni1'`)).toEqual({ photo_url: null, active: true });
  });

  it('refuses the owner and anon', async () => {
    await expect(push(owner, action())).rejects.toThrow('rejected: not a device');
    await expect(
      as(db, null, (tx) => tx.query(`select sync_push_catalog_item($1::jsonb)`, [JSON.stringify(action())])),
    ).rejects.toThrow(/permission denied/);
  });
});
