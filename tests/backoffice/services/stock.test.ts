import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { adjustStock, loadMovements, loadStock, setThreshold } from '../../../src/backoffice/services/stock';
import { ValidationError } from '../../../src/counter/services/errors';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner } from '../helpers';

describe('stock service', () => {
  let db: PGlite;
  let deps: BoDeps;
  let staffId: string;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    ({ deps, staffId } = await bootOwner(db));
    await db.exec(`
      insert into categories (id, name) values ('c1', 'Bread');
      insert into items (id, name, category_id) values ('i1', 'Loaf', 'c1');
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold)
        values ('va', 'A-1', 'i1', 'c1', 'Apple', 450, 200, 2),
               ('vb', 'B-1', 'i1', 'c1', 'Banana', 450, 200, 2),
               ('vc', 'C-1', 'i1', 'c1', 'Cherry', 450, 200, 2),
               ('vd', 'D-1', 'i1', 'c1', 'Date', 450, 200, 2);
    `);
  });

  const move = (id: string, variantId: string, qty: number, createdAt = '2026-11-25T01:00:00Z') =>
    db.query(
      `insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id)
       values ($1, 'T1', $2, 'supplier_in', $3, $4, 'x')`,
      [id, variantId, qty, createdAt],
    );
  const onHand = async (id: string) =>
    (await db.query<{ n: number }>(`select on_hand as n from stock_levels where variant_id = $1`, [id])).rows[0]!.n;

  describe('loadStock', () => {
    it('maps the view into rows', async () => {
      await move('m1', 'va', 10);
      await db.query(
        `insert into preorders (id, device_id, customer_name, phone, pickup_at, status, lines, sale_id, version, created_at, updated_at, staff_id)
         values ('p1', 'T1', 'A', '0', now(), 'open', '[{"variant_id":"va","qty":3,"item_name":"L","variant_name":"A"}]', 's1', 1, now(), now(), 'x')`,
      );
      const rows = await loadStock(deps);
      expect(rows.find((r) => r.variantId === 'va')).toEqual({
        variantId: 'va', itemName: 'Loaf', name: 'Apple', sku: 'A-1', active: true, onHand: 10, reserved: 3, available: 7,
        threshold: 2, low: false, negative: false,
      });
    });

    it('puts negative stock first (flagged), then low, then the rest by name', async () => {
      await move('m1', 'va', 10); // fine
      await move('m2', 'vb', 1); // low (available 1 <= 2)
      await move('m3', 'vc', -4); // negative
      // vd: nothing, 0 <= 2 so low
      const rows = await loadStock(deps);
      expect(rows.map((r) => r.variantId)).toEqual(['vc', 'vb', 'vd', 'va']);
      expect(rows[0]).toMatchObject({ negative: true, low: true, onHand: -4 });
      expect(rows[3]).toMatchObject({ negative: false, low: false });
    });
  });

  describe('item names', () => {
    it('carries the item name and sorts by item, then variant, within a rank', async () => {
      await db.exec(`
        insert into items (id, name, category_id) values ('i2', 'Bagel', 'c1');
        insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold)
          values ('ve', 'E-1', 'i2', 'c1', 'Zesty', 450, 200, 2);
      `);
      for (const [i, v] of ['va', 'vb', 'vc', 'vd', 've'].entries()) await move(`mm${i}`, v, 10);
      const rows = await loadStock(deps);
      expect(rows.map((r) => `${r.itemName}/${r.name}`)).toEqual(['Bagel/Zesty', 'Loaf/Apple', 'Loaf/Banana', 'Loaf/Cherry', 'Loaf/Date']);
    });
  });

  describe('adjustStock', () => {
    it('posts an adjustment as BO under the owner staff and returns the new on-hand', async () => {
      await move('m1', 'va', 10);
      const r = await adjustStock(deps, { variantId: 'va', deltaQty: -3, reason: '  Dropped tray ', staffId });
      expect(r).toEqual({ onHand: 7 });
      const row = (await db.query(`select * from stock_movements where type = 'adjustment'`)).rows[0]!;
      expect(row).toMatchObject({
        id: 'id-1', request_id: 'id-2', device_id: 'BO', qty: -3, reason: 'Dropped tray', staff_id: staffId, variant_id: 'va',
      });
      expect(await onHand('va')).toBe(7);
    });

    it('refuses a stale expected on-hand and changes nothing', async () => {
      await move('m1', 'va', 15);
      const e = await adjustStock(deps, { variantId: 'va', deltaQty: -3, reason: 'Count', staffId, expectedOnHand: 14 }).catch(
        (x: unknown) => x,
      );
      expect(e).toBeInstanceOf(ValidationError);
      expect((e as Error).message).toBe('Stock changed since you counted; reload');
      expect(await onHand('va')).toBe(15);
      expect(
        await adjustStock(deps, { variantId: 'va', deltaQty: -3, reason: 'Count', staffId, expectedOnHand: 15 }),
      ).toEqual({ onHand: 12 });
    });

    it.each([[0], [1.5], [Number.NaN], [100001]])('refuses the quantity %j before any call', async (q) => {
      await expect(adjustStock(deps, { variantId: 'va', deltaQty: q, reason: 'x', staffId })).rejects.toBeInstanceOf(ValidationError);
      expect((await db.query(`select 1 from stock_movements`)).rows).toHaveLength(0);
    });

    it('refuses an empty reason', async () => {
      await expect(adjustStock(deps, { variantId: 'va', deltaQty: 1, reason: '   ', staffId })).rejects.toThrow('Enter a reason');
    });

    it('says what the server refused in words', async () => {
      await expect(adjustStock(deps, { variantId: 'nope', deltaQty: 1, reason: 'x', staffId })).rejects.toThrow('Unknown variant');
      await expect(adjustStock(deps, { variantId: 'va', deltaQty: 1, reason: 'x', staffId: 'ghost' })).rejects.toThrow(
        'That staff member is not an active owner',
      );
    });
  });

  describe('setThreshold', () => {
    it('updates the variant threshold and logs it for the tablet', async () => {
      const before = (await db.query<{ n: number }>(`select count(*)::int as n from change_log`)).rows[0]!.n;
      await setThreshold(deps, 'va', 9);
      expect((await db.query(`select low_stock_threshold from variants where id = 'va'`)).rows).toEqual([{ low_stock_threshold: 9 }]);
      expect((await db.query<{ n: number }>(`select count(*)::int as n from change_log`)).rows[0]!.n).toBeGreaterThan(before);
      await setThreshold(deps, 'va', 0);
      expect((await loadStock(deps)).find((r) => r.variantId === 'va')!.threshold).toBe(0);
    });

    it.each([[-1], [1.5], [Number.NaN], [Infinity]])('rejects %j', async (t) => {
      await expect(setThreshold(deps, 'va', t)).rejects.toBeInstanceOf(ValidationError);
      expect((await db.query(`select low_stock_threshold from variants where id = 'va'`)).rows).toEqual([{ low_stock_threshold: 2 }]);
    });

    it('rejects an unknown variant', async () => {
      await expect(setThreshold(deps, 'nope', 1)).rejects.toThrow('Unknown variant');
    });
  });

  describe('loadMovements', () => {
    it('lists the newest first, for one variant, up to the limit', async () => {
      await move('m1', 'va', 1, '2026-11-25T01:00:00Z');
      await move('m2', 'va', 2, '2026-11-25T03:00:00Z');
      await move('m3', 'va', 3, '2026-11-25T02:00:00Z');
      await move('m4', 'vb', 4, '2026-11-25T04:00:00Z');
      const rows = await loadMovements(deps, 'va');
      expect(rows.map((r) => r.id)).toEqual(['m2', 'm3', 'm1']);
      expect(rows[0]).toMatchObject({ type: 'supplier_in', qty: 2, deviceId: 'T1', reason: null });
      expect((await loadMovements(deps, 'va', 2)).map((r) => r.id)).toEqual(['m2', 'm3']);
    });

    it('defaults to the latest 50', async () => {
      await db.query(
        `insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id)
         select 'g' || g, 'T1', 'va', 'supplier_in', 1, '2026-11-25T00:00:00Z'::timestamptz + g * interval '1 minute', 'x'
         from generate_series(1, 60) g`,
      );
      const rows = await loadMovements(deps, 'va');
      expect(rows).toHaveLength(50);
      expect(rows[0]!.id).toBe('g60');
    });
  });
});
