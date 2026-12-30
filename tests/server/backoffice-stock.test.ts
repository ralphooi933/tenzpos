import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { as, sharedServer } from './harness';
import { count, movement, push, saleAction, seedPushServer, shift, shiftAction, stockAction, type Json } from './fixtures';

type Page = { changes: Array<{ seq: number; table: string; id: string; op: string; row: Json | null }>; cursor: number; hasMore: boolean };

describe('backoffice stock', () => {
  let db: PGlite;
  let owner: string;
  let t1: string;
  const server = sharedServer({ supabaseDefaults: true });
  beforeEach(async () => {
    db = server();
    ({ owner, t1 } = await seedPushServer(db));
  });

  const adjust = (user: string | null, over: Json = {}) =>
    as(db, user, async (tx) => {
      const p = { id: randomUUID(), request_id: randomUUID(), variant_id: 'v1', qty: 5, reason: 'Count', staff_id: 'own1', ...over };
      return (await tx.query<{ r: Json }>(`select bo_adjust_stock($1::jsonb) as r`, [JSON.stringify(p)])).rows[0]!.r;
    });
  const levels = async (id = 'v1') =>
    (await db.query<Json>(`select * from stock_levels where variant_id = $1`, [id])).rows[0]!;
  const logged = () => count(db, `select 1 from change_log where table_name = 'stock_movements'`);

  describe('stock_levels', () => {
    const m = (id: string, qty: number, type = 'supplier_in') =>
      db.query(
        `insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id)
         values ($1, 'T1', 'v1', $2, $3, now(), 'stf1')`,
        [id, type, qty],
      );
    const po = (id: string, status: string, qty: number) =>
      db.query(
        `insert into preorders (id, device_id, customer_name, phone, pickup_at, status, lines, sale_id, version, created_at, updated_at, staff_id)
         values ($1, 'T1', 'A', '0', now(), $2, $3::jsonb, $4, 1, now(), now(), 'stf1')`,
        [id, status, JSON.stringify([{ variant_id: 'v1', qty, item_name: 'Loaf', variant_name: 'Whole' }]), `s-${id}`],
      );

    it('gives zeros for a variant with no movements, with its name, sku and threshold', async () => {
      expect(await levels('v1c')).toMatchObject({
        variant_id: 'v1c', name: 'Whole (clearance)', sku: 'LOAF-1-C', active: true,
        on_hand: 0, reserved: 0, available: 0, low_stock_threshold: 0, low: true,
      });
    });

    it('returns the item name beside the variant name', async () => {
      expect(await levels('v1')).toMatchObject({ item_name: 'Loaf', name: 'Whole' });
    });

    it('sums movements and subtracts open pre-order lines', async () => {
      await m('a', 10);
      await m('b', -3, 'sale');
      await po('p1', 'open', 2);
      await po('p2', 'ready', 1);
      await db.query(`update variants set low_stock_threshold = 5 where id = 'v1'`);
      expect(await levels()).toMatchObject({ on_hand: 7, reserved: 3, available: 4, low: true });
    });

    it('is not low above the threshold, and low at it', async () => {
      await m('a', 10);
      await db.query(`update variants set low_stock_threshold = 3 where id = 'v1'`);
      expect(await levels()).toMatchObject({ available: 10, low: false });
      await m('b', -7, 'sale');
      expect(await levels()).toMatchObject({ available: 3, low: true });
    });

    it('does not reserve for collected or cancelled pre-orders', async () => {
      await m('a', 10);
      await po('p1', 'collected', 2);
      await po('p2', 'cancelled', 4);
      expect(await levels()).toMatchObject({ on_hand: 10, reserved: 0, available: 10 });
    });

    it('shows the owner the rows and a device none', async () => {
      await m('a', 10);
      expect((await as(db, owner, (tx) => tx.query(`select * from stock_levels`))).rows).toHaveLength(2);
      expect((await as(db, t1, (tx) => tx.query(`select * from stock_levels`))).rows).toHaveLength(0);
      await expect(as(db, null, (tx) => tx.query(`select * from stock_levels`))).rejects.toThrow(/permission denied/);
    });
  });

  describe('bo_adjust_stock', () => {
    it('writes one adjustment movement for BO and returns the new on-hand', async () => {
      const id = randomUUID();
      const r = await adjust(owner, { id, qty: 12 });
      expect(r).toEqual({ status: 'ok', onHand: 12 });
      const row = (await db.query<Json>(`select * from stock_movements where id = $1`, [id])).rows[0]!;
      expect(row).toMatchObject({
        device_id: 'BO', type: 'adjustment', qty: 12, unit_cost_sen: null, staff_id: 'own1', reason: 'Count', variant_id: 'v1',
      });
      expect(await adjust(owner, { qty: -5 })).toEqual({ status: 'ok', onHand: 7 });
      expect(await levels()).toMatchObject({ on_hand: 7 });
    });

    it('trims the reason', async () => {
      const id = randomUUID();
      await adjust(owner, { id, reason: '  Dropped  ' });
      expect((await db.query<Json>(`select reason from stock_movements where id = $1`, [id])).rows[0]).toEqual({ reason: 'Dropped' });
    });

    it('refuses a device', async () => {
      await expect(adjust(t1)).rejects.toThrow('rejected: not owner');
      expect(await count(db, 'select 1 from stock_movements')).toBe(0);
    });

    it('refuses anon', async () => {
      await expect(adjust(null)).rejects.toThrow(/permission denied/);
    });

    it('refuses a staff id that is not an active owner', async () => {
      await expect(adjust(owner, { staff_id: 'stf1' })).rejects.toThrow('rejected: approver not owner');
      await expect(adjust(owner, { staff_id: 'nobody' })).rejects.toThrow('rejected: approver not owner');
      await db.query(`insert into staff (id, name, role, pin) values ('own2', 'Second', 'owner', '{}')`);
      await db.query(`update staff set active = false where id = 'own1'`);
      await expect(adjust(owner)).rejects.toThrow('rejected: approver not owner');
    });

    it.each([[''], ['   '], [null], [5]])('refuses the reason %j', async (reason) => {
      await expect(adjust(owner, { reason })).rejects.toThrow('rejected: reason required');
    });

    it('refuses an unknown variant', async () => {
      await expect(adjust(owner, { variant_id: 'nope' })).rejects.toThrow('rejected: unknown variant');
    });

    it.each([[0], [1.5], ['5'], [null], [100001], [-100001], [1e9]])('refuses the quantity %j', async (qty) => {
      await expect(adjust(owner, { qty })).rejects.toThrow('rejected: bad quantity');
    });

    it('allows the limits and a negative result', async () => {
      await adjust(owner, { qty: 100000 });
      expect(await adjust(owner, { qty: -100000 })).toMatchObject({ onHand: 0 });
      expect(await adjust(owner, { qty: -3 })).toMatchObject({ onHand: -3 });
      expect(await levels()).toMatchObject({ on_hand: -3 });
    });

    it('is idempotent by request_id', async () => {
      const request_id = randomUUID();
      expect(await adjust(owner, { request_id, qty: 4 })).toMatchObject({ status: 'ok' });
      expect(await adjust(owner, { request_id, qty: 4 })).toEqual({ status: 'duplicate', qty: 4, at: expect.any(String) });
      expect(await levels()).toMatchObject({ on_hand: 4 });
      expect(await count(db, `select 1 from stock_movements where type = 'adjustment'`)).toBe(1);
      expect(await logged()).toBe(1);
    });

    it('refuses a reused id under a new request_id', async () => {
      const id = randomUUID();
      await adjust(owner, { id });
      await expect(adjust(owner, { id })).rejects.toThrow('rejected: id reused');
    });

    it('refuses when expected_on_hand no longer matches, and accepts when it does', async () => {
      await adjust(owner, { qty: 15 });
      await expect(adjust(owner, { qty: -3, expected_on_hand: 14 })).rejects.toThrow('rejected: stock changed');
      expect(await levels()).toMatchObject({ on_hand: 15 });
      expect(await adjust(owner, { qty: -3, expected_on_hand: 15 })).toMatchObject({ onHand: 12 });
    });

    it('pins search_path', async () => {
      const r = await db.query<{ cfg: string[] }>(`select proconfig as cfg from pg_proc where proname = 'bo_adjust_stock'`);
      expect(r.rows[0]!.cfg).toContain('search_path=pg_catalog, public, pg_temp');
    });
  });

  describe('devices and adjustments', () => {
    it('a device cannot push an adjustment', async () => {
      await push(db, t1, 'sync_push_shift', shiftAction(shift('sh1')));
      await expect(
        push(db, t1, 'sync_push_stock', stockAction([movement('m1', { type: 'adjustment', qty: 5 })])),
      ).rejects.toThrow(/rejected/);
      expect(await count(db, `select 1 from stock_movements`)).toBe(0);
    });

    it('a device cannot insert into stock_movements directly', async () => {
      await expect(
        as(db, t1, (tx) =>
          tx.query(
            `insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id)
             values ('x', 'T1', 'v1', 'adjustment', 5, now(), 'own1')`,
          ),
        ),
      ).rejects.toThrow();
    });
  });

  describe('change_log and sync_pull', () => {
    const pull = (after = 0) =>
      as(db, t1, async (tx) => (await tx.query<{ r: Page }>(`select sync_pull($1::bigint) as r`, [after])).rows[0]!.r);

    it('logs an adjustment once as an upsert', async () => {
      const id = randomUUID();
      await adjust(owner, { id });
      const r = await db.query(`select row_id, op from change_log where table_name = 'stock_movements'`);
      expect(r.rows).toEqual([{ row_id: id, op: 'upsert' }]);
    });

    it('logs no sale movement', async () => {
      await push(db, t1, 'sync_push_shift', shiftAction(shift('sh1')));
      await push(db, t1, 'sync_push_sale', saleAction('s1'));
      expect(await count(db, `select 1 from stock_movements where type = 'sale'`)).toBeGreaterThan(0);
      expect(await logged()).toBe(0);
    });

    it('returns the adjustment to a device as an upsert row of type adjustment', async () => {
      const id = randomUUID();
      await adjust(owner, { id, qty: 7, reason: 'Recount' });
      const r = await pull();
      const c = r.changes.find((x) => x.table === 'stock_movements')!;
      expect(c).toMatchObject({ id, op: 'upsert' });
      expect(c.row).toMatchObject({ id, type: 'adjustment', qty: 7, variant_id: 'v1', device_id: 'BO', reason: 'Recount', staff_id: 'own1' });
    });

    it('returns a delete once the adjustment row is gone', async () => {
      const id = randomUUID();
      await adjust(owner, { id });
      await db.query(`delete from stock_movements where id = $1`, [id]);
      const c = (await pull()).changes.find((x) => x.table === 'stock_movements')!;
      expect(c).toMatchObject({ id, op: 'delete', row: null });
    });

    it('does not log deleting a non-adjustment movement', async () => {
      await db.query(
        `insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id)
         values ('a', 'T1', 'v1', 'supplier_in', 5, now(), 'stf1')`,
      );
      await db.query(`delete from stock_movements where id = 'a'`);
      expect(await logged()).toBe(0);
    });
  });
});
