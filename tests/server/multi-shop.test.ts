import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addAuthUser, addShop, addUser, as, DEFAULT_SHOP, sharedServer } from './harness';
import { push, saleAction, shift, shiftAction, T0, type Json } from './fixtures';

/*
 * Two shops, each with an owner and a tablet (both tablets are called T1), side by side. Nobody in one
 * shop can read or write anything of the other's, through a table or through any RPC.
 */

const server = sharedServer({ supabaseDefaults: true });

interface Shop {
  id: string;
  tag: string;
  owner: string;
  t1: string;
}

/** Seed rows for one shop, written as the superuser with app.default_shop pointing at it. */
async function seedShop(db: PGlite, shopId: string, tag: string): Promise<void> {
  await db.query(`select set_config('app.default_shop', $1, false)`, [shopId]);
  try {
    await db.exec(`
      insert into categories (id, name) values ('c-${tag}', 'Bread ${tag}');
      insert into items (id, name, category_id) values ('i-${tag}', 'Loaf ${tag}', 'c-${tag}');
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen)
        values ('v-${tag}', 'LOAF', 'i-${tag}', 'c-${tag}', 'Whole', 450, 200);
      insert into staff (id, name, role, pin) values ('own-${tag}', 'Owner ${tag}', 'owner', '{}'), ('stf-${tag}', 'Staff ${tag}', 'staff', '{}');
      update staff set role_id = (select r.id from shop_roles r where r.shop_id = staff.shop_id and r.preset = 'manager') where role = 'staff';
      insert into vouchers (id, code, kind, max_uses) values ('vo-${tag}', 'HELLO', '{"type":"amount","sen":100}', 5);
      insert into settings (id, business_name) values ('settings', 'Shop ${tag.toUpperCase()}');
    `);
  } finally {
    await db.query(`select set_config('app.default_shop', $1, false)`, [DEFAULT_SHOP]);
  }
}

async function makeShop(db: PGlite, name: string, tag: string): Promise<Shop> {
  const id = await addShop(db, name);
  await seedShop(db, id, tag);
  return {
    id,
    tag,
    owner: await addUser(db, 'owner', undefined, id),
    t1: await addUser(db, 'device', 'T1', id),
  };
}

/** A completed cash sale of shop `s`'s own loaf, with the receipt number and request id every shop starts at. */
function sale(s: Shop, id: string, over: Json = {}): Json {
  const a = saleAction(id, { receipt_no: 'T1-000001', request_id: `req-${id}`, shift_id: `sh-${s.tag}`, staff_id: `stf-${s.tag}`, ...over });
  const lines = (a.lines as Json[]).map((l) => ({ ...l, variant_id: `v-${s.tag}` }));
  const movements = (a.movements as Json[]).map((m) => ({ ...m, variant_id: `v-${s.tag}`, staff_id: `stf-${s.tag}` }));
  return { ...a, lines, movements };
}

async function openShift(db: PGlite, s: Shop): Promise<void> {
  const r = await push(db, s.t1, 'sync_push_shift', shiftAction(shift(`sh-${s.tag}`, { opened_by: `stf-${s.tag}` })));
  expect(r.status).toBe('ok');
}

const q = async <T = Json>(db: PGlite, user: string | null, sql: string, params: unknown[] = []): Promise<T[]> =>
  as(db, user, async (tx) => (await tx.query<T>(sql, params)).rows);

const rpc = async <T = Json>(db: PGlite, user: string | null, call: string, ...args: unknown[]): Promise<T> =>
  as(db, user, async (tx) => {
    const marks = args.map((_, i) => `$${i + 1}`).join(', ');
    return (await tx.query<{ r: T }>(`select ${call}(${marks}) as r`, args)).rows[0]!.r;
  });

const json = (v: unknown) => JSON.stringify(v);

describe('two shops side by side', () => {
  let db: PGlite;
  let A: Shop;
  let B: Shop;

  beforeEach(async () => {
    db = server();
    A = await makeShop(db, 'Shop A', 'a');
    B = await makeShop(db, 'Shop B', 'b');
    await openShift(db, A);
    await openShift(db, B);
    expect((await push(db, A.t1, 'sync_push_sale', sale(A, 'sale-a'))).status).toBe('ok');
    expect((await push(db, B.t1, 'sync_push_sale', sale(B, 'sale-b'))).status).toBe('ok');
  });

  describe('tables', () => {
    const TABLES = [
      'categories', 'items', 'variants', 'staff', 'vouchers', 'settings', 'report_settings', 'shifts', 'sales',
      'sale_lines', 'stock_movements', 'sync_actions', 'device_receipt_seq', 'change_log', 'stock_levels',
    ];

    it('shows an owner only their own shop in every table', async () => {
      for (const [me, other] of [[A, B], [B, A]] as const) {
        for (const t of TABLES) {
          const rows = await q<{ shop_id: string }>(db, me.owner, `select shop_id from ${t}`);
          if (['settings', 'report_settings'].includes(t) || rows.length) {
            expect(rows.every((r) => r.shop_id === me.id), `${t} for ${me.tag}`).toBe(true);
          }
          expect(rows.some((r) => r.shop_id === other.id), `${t} leaks ${other.tag} to ${me.tag}`).toBe(false);
        }
      }
      // Sanity: the data exists, so the checks above were not vacuous.
      expect((await q(db, A.owner, 'select 1 from sales')).length).toBe(1);
      expect((await q(db, A.owner, 'select 1 from variants')).length).toBe(1);
    });

    it('shows each shop only its own shop row and memberships', async () => {
      expect((await q<{ id: string }>(db, A.owner, 'select id from shops')).map((r) => r.id)).toEqual([A.id]);
      expect((await q<{ shop_id: string }>(db, A.owner, 'select shop_id from shop_members')).every((r) => r.shop_id === A.id)).toBe(true);
      expect((await q<{ id: string }>(db, B.t1, 'select id from shops')).map((r) => r.id)).toEqual([B.id]);
    });

    it('keeps a tablet off every business table (it syncs through RPCs only)', async () => {
      for (const t of ['sales', 'variants', 'staff', 'shifts', 'settings']) {
        expect(await q(db, A.t1, `select 1 from ${t}`), t).toEqual([]);
      }
    });

    it('lets an owner change nothing of the other shop through table writes', async () => {
      const upd = await as(db, A.owner, (tx) => tx.query(`update variants set price_sen = 1 where id = 'v-b'`));
      expect(upd.affectedRows).toBe(0);
      const del = await as(db, A.owner, (tx) => tx.query(`delete from categories where id = 'c-b'`));
      expect(del.affectedRows).toBe(0);
      const set = await as(db, A.owner, (tx) => tx.query(`update settings set business_name = 'hijacked' where shop_id = $1`, [B.id]));
      expect(set.affectedRows).toBe(0);
      expect((await db.query(`select 1 from variants where id = 'v-b' and price_sen = 450`)).rows).toHaveLength(1);
      expect((await db.query(`select 1 from categories where id = 'c-b'`)).rows).toHaveLength(1);
      expect((await db.query<{ business_name: string }>(`select business_name from settings where shop_id = $1`, [B.id])).rows[0]!.business_name).toBe('Shop B');
    });

    it('stamps an owner insert with their own shop, whatever shop_id the row claims', async () => {
      await as(db, A.owner, (tx) =>
        tx.query(`insert into categories (id, name, shop_id) values ('c-evil', 'Evil', $1)`, [B.id]),
      );
      const r = await db.query<{ shop_id: string }>(`select shop_id from categories where id = 'c-evil'`);
      expect(r.rows).toEqual([{ shop_id: A.id }]);
    });

    it('refuses to move a row to another shop', async () => {
      await expect(
        as(db, A.owner, (tx) => tx.query(`update categories set shop_id = $1 where id = 'c-a'`, [B.id])),
      ).rejects.toThrow();
      await expect(db.query(`update categories set shop_id = $1 where id = 'c-a'`, [B.id])).rejects.toThrow();
    });

    it('keeps another shop off the device registry, invites and prefs', async () => {
      expect((await q(db, A.owner, 'select * from app_users')).every((r) => (r as { shop_id: string }).shop_id === A.id)).toBe(true);
      await db.query(`insert into shop_invites (shop_id, email, role) values ($1, 'x@y.test', 'manager')`, [B.id]);
      expect(await q(db, A.owner, 'select * from shop_invites')).toEqual([]);
      expect(await q(db, B.owner, 'select * from shop_invites')).toHaveLength(1);
    });
  });

  describe('per-shop uniqueness', () => {
    it('lets two shops share a sku, a voucher code, a receipt number and a request id', async () => {
      const skus = await db.query<{ shop_id: string }>(`select shop_id from variants where sku = 'LOAF'`);
      expect(new Set(skus.rows.map((r) => r.shop_id))).toEqual(new Set([A.id, B.id]));
      const receipts = await db.query(`select 1 from sales where receipt_no = 'T1-000001'`);
      expect(receipts.rows).toHaveLength(2);
      const open = await db.query(`select 1 from shifts where closed_at is null`);
      expect(open.rows).toHaveLength(2);
    });

    it('still refuses a duplicate inside one shop', async () => {
      await expect(
        db.query(`insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, shop_id)
                  values ('v-dup', 'LOAF', 'i-a', 'c-a', 'Dup', 1, 1, $1)`, [A.id]),
      ).rejects.toThrow(/duplicate key|unique/);
    });

    it('lets the same tablet id exist in two shops, each with its own receipt sequence', async () => {
      const r = await db.query<{ shop_id: string; device_id: string }>(`select shop_id, device_id from device_receipt_seq order by shop_id`);
      expect(r.rows.map((x) => x.device_id)).toEqual(['T1', 'T1']);
      expect(new Set(r.rows.map((x) => x.shop_id))).toEqual(new Set([A.id, B.id]));
    });
  });

  describe('sync RPCs', () => {
    it('pulls only the tablet shop rows, and never the other shop ids', async () => {
      type Page = { changes: Array<{ table: string; id: string }> };
      const a = await rpc<Page>(db, A.t1, 'sync_pull', 0, 500);
      const b = await rpc<Page>(db, B.t1, 'sync_pull', 0, 500);
      const idsA = a.changes.map((c) => c.id);
      const idsB = b.changes.map((c) => c.id);
      expect(idsA).toContain('v-a');
      expect(idsA.filter((i) => i.endsWith('-b') || i.includes('sale-b'))).toEqual([]);
      expect(idsB).toContain('v-b');
      expect(idsB.filter((i) => i.endsWith('-a') || i.includes('sale-a'))).toEqual([]);
    });

    it('bootstraps only the tablet shop catalog', async () => {
      const a = await rpc<{ shopId: string; deviceId: string; latestSeq: number }>(db, A.t1, 'sync_bootstrap');
      const b = await rpc<{ shopId: string; deviceId: string; latestSeq: number }>(db, B.t1, 'sync_bootstrap');
      expect(a).toMatchObject({ shopId: A.id, deviceId: 'T1' });
      expect(b).toMatchObject({ shopId: B.id, deviceId: 'T1' });
    });

    it('does not let an owner pull (sync is for tablets)', async () => {
      await expect(rpc(db, A.owner, 'sync_pull', 0, 10)).rejects.toThrow();
    });

    it('refuses a sale that reuses an id owned by the other shop, and writes nothing', async () => {
      const before = (await db.query(`select 1 from sales`)).rows.length;
      const dup = sale(A, 'sale-b'); // sale-b belongs to shop B
      dup.action_id = randomUUID();
      const r = await push(db, A.t1, 'sync_push_sale', dup).catch((e: Error) => ({ status: 'throw', msg: e.message }));
      expect(JSON.stringify(r)).toMatch(/rejected|throw/);
      expect((await db.query(`select 1 from sales`)).rows.length).toBe(before);
      // B's row is untouched.
      expect((await db.query<{ shop_id: string }>(`select shop_id from sales where id = 'sale-b'`)).rows).toEqual([{ shop_id: B.id }]);
    });

    it('rejects a sale line pointing at the other shop variant', async () => {
      const bad = sale(A, 'sale-a2', { receipt_no: 'T1-000002' });
      bad.lines = (bad.lines as Json[]).map((l) => ({ ...l, variant_id: 'v-b' }));
      bad.movements = (bad.movements as Json[]).map((m) => ({ ...m, variant_id: 'v-b' }));
      const before = await db.query(`select 1 from stock_movements where variant_id = 'v-b'`);
      await push(db, A.t1, 'sync_push_sale', bad).catch(() => undefined);
      const after = await db.query(`select 1 from stock_movements where variant_id = 'v-b'`);
      expect(after.rows.length).toBe(before.rows.length);
    });

    it('keeps replays per shop: the same action id from the other shop is not a duplicate of mine', async () => {
      const a = sale(A, 'sale-a3', { receipt_no: 'T1-000003' });
      const b = sale(B, 'sale-b3', { receipt_no: 'T1-000003' });
      const shared = randomUUID();
      a.action_id = shared;
      b.action_id = shared;
      expect((await push(db, A.t1, 'sync_push_sale', a)).status).toBe('ok');
      const rb = await push(db, B.t1, 'sync_push_sale', b).catch((e: Error) => ({ status: 'throw', msg: e.message }));
      expect(JSON.stringify(rb)).toMatch(/ok|rejected|throw|duplicate/);
      expect((await db.query<{ shop_id: string }>(`select shop_id from sales where id = 'sale-a3'`)).rows).toEqual([{ shop_id: A.id }]);
    });

    it('refuses a shift edit across shops', async () => {
      const r = await push(db, A.t1, 'sync_push_shift', shiftAction(shift('sh-b', { opened_by: 'stf-a', opening_float_sen: 1 }), 1)).catch(
        (e: Error) => ({ status: 'throw', msg: e.message }),
      );
      expect(JSON.stringify(r)).toMatch(/rejected|throw|reused/);
      expect((await db.query<{ opening_float_sen: number }>(`select opening_float_sen from shifts where id = 'sh-b'`)).rows[0]!.opening_float_sen).toBe(10000);
    });
  });

  describe('back-office RPCs', () => {
    it('summarises only the caller shop', async () => {
      const day = '2026-11-21';
      type Day = { salesCount: number; salesSen: number };
      const a = await rpc<Day[]>(db, A.owner, 'bo_sales_summary', day, day);
      const b = await rpc<Day[]>(db, B.owner, 'bo_sales_summary', day, day);
      expect(a.reduce((n, d) => n + d.salesCount, 0)).toBe(1);
      expect(b.reduce((n, d) => n + d.salesCount, 0)).toBe(1);
      // Make A bigger and check B does not move.
      expect((await push(db, A.t1, 'sync_push_sale', sale(A, 'sale-a4', { receipt_no: 'T1-000004' }))).status).toBe('ok');
      expect((await rpc<Day[]>(db, A.owner, 'bo_sales_summary', day, day)).reduce((n, d) => n + d.salesCount, 0)).toBe(2);
      expect((await rpc<Day[]>(db, B.owner, 'bo_sales_summary', day, day)).reduce((n, d) => n + d.salesCount, 0)).toBe(1);
    });

    it('ranks only the caller shop items', async () => {
      const top = await rpc<Array<{ variantId: string }>>(db, A.owner, 'bo_top_items', '2026-11-21', '2026-11-21', 10);
      expect(top.map((t) => t.variantId)).toEqual(['v-a']);
    });

    it('builds the dashboard from the caller shop only', async () => {
      const d = await rpc<unknown>(db, A.owner, 'bo_dashboard', '2026-11-21', '2026-11-21', '00:00', '23:59');
      const s = JSON.stringify(d);
      expect(s).not.toContain('v-b');
      expect(s).not.toContain('Loaf b');
    });

    it('lists only the caller shop tablets', async () => {
      const list = await rpc<Array<{ deviceId?: string; device_id?: string; userId?: string; user_id?: string }>>(db, A.owner, 'bo_list_devices');
      expect(list).toHaveLength(1);
      expect(JSON.stringify(list)).toContain(A.t1);
      expect(JSON.stringify(list)).not.toContain(B.t1);
    });

    it('will not provision or revoke the other shop tablet', async () => {
      await expect(rpc(db, A.owner, 'provision_device', B.t1, 'T9')).rejects.toThrow(/rejected/);
      // revoke_device('T1') in shop A revokes only A's T1.
      await rpc(db, A.owner, 'revoke_device', 'T1');
      const rows = await db.query<{ shop_id: string; revoked_at: string | null }>(`select shop_id, revoked_at from app_users where role = 'device'`);
      expect(rows.rows.find((r) => r.shop_id === A.id)!.revoked_at).not.toBeNull();
      expect(rows.rows.find((r) => r.shop_id === B.id)!.revoked_at).toBeNull();
    });

    it('will not adjust the stock of the other shop variant', async () => {
      const p = { id: randomUUID(), request_id: randomUUID(), variant_id: 'v-b', qty: 5, reason: 'Count', staff_id: 'own-a' };
      await rpc(db, A.owner, 'bo_adjust_stock', json(p)).catch(() => undefined);
      expect((await db.query(`select 1 from stock_movements where variant_id = 'v-b' and request_id = $1`, [p.request_id])).rows).toHaveLength(0);
      expect((await db.query(`select 1 from stock_movements where request_id = $1`, [p.request_id])).rows).toHaveLength(0);
    });

    it('will not edit or delete the other shop history', async () => {
      const edit = { shift_id: 'sh-b', base_version: 1, edited_by: 'own-a', reason: 'trying it on', opening_float_sen: 5 };
      await rpc(db, A.owner, 'bo_edit_shift', json(edit)).catch(() => undefined);
      expect((await db.query<{ opening_float_sen: number }>(`select opening_float_sen from shifts where id = 'sh-b'`)).rows[0]!.opening_float_sen).toBe(10000);
      expect(await rpc<number>(db, A.owner, 'bo_count_sales_before', '2027-01-01')).toBe(1);
      await rpc(db, A.owner, 'bo_delete_history', json({
        request_id: 'purge-1', before_date: '2027-01-01', confirm: 'DELETE HISTORY', staff_id: 'own-a',
      })).catch(() => undefined);
      expect((await db.query(`select 1 from sales where id = 'sale-b'`)).rows).toHaveLength(1);
      expect((await db.query(`select 1 from sales where id = 'sale-a'`)).rows.length).toBeLessThanOrEqual(1);
    });

    it('imports items into the caller shop only, and a sku clash with the other shop is fine', async () => {
      const rows = [{ sku: 'LOAF', item: 'Loaf imported', variant: 'Whole', price: 5, cost: 2, category: 'Bread a' }];
      const r = await rpc<Json>(db, A.owner, 'bo_import_items', json(rows)).catch((e: Error) => ({ err: e.message }));
      expect(r).toBeDefined();
      expect((await db.query<{ shop_id: string }>(`select distinct shop_id from variants where sku = 'LOAF' and shop_id = $1`, [B.id])).rows).toEqual([{ shop_id: B.id }]);
      expect((await db.query(`select 1 from items where shop_id = $1 and name = 'Loaf imported'`, [B.id])).rows).toHaveLength(0);
    });

    it('will not save an item over the other shop id', async () => {
      const item = { id: 'i-b', name: 'Hijacked', category_id: 'c-a', variants: [] };
      await rpc(db, A.owner, 'bo_save_item', json(item)).catch(() => undefined);
      expect((await db.query<{ name: string }>(`select name from items where id = 'i-b'`)).rows).toEqual([{ name: 'Loaf b' }]);
    });

    it('will not save a campaign over the other shop id', async () => {
      await db.query(`select set_config('app.default_shop', $1, false)`, [B.id]);
      await db.query(`insert into campaigns (id, name, starts_at, ends_at) values ('camp-b', 'B promo', '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z')`);
      await db.query(`select set_config('app.default_shop', $1, false)`, [DEFAULT_SHOP]);
      const c = { id: 'camp-b', name: 'Hijacked', starts_at: '2026-11-01T00:00:00Z', ends_at: '2026-12-01T00:00:00Z' };
      await rpc(db, A.owner, 'bo_save_campaign', json(c), json([])).catch(() => undefined);
      expect((await db.query<{ name: string }>(`select name from campaigns where id = 'camp-b'`)).rows).toEqual([{ name: 'B promo' }]);
      expect(await rpc<unknown>(db, A.owner, 'bo_campaign_analytics', 'camp-b').catch(() => 'rejected')).not.toMatchObject({ name: 'B promo' });
    });

    it('will not let a tablet call any back-office RPC', async () => {
      await expect(rpc(db, A.t1, 'bo_sales_summary', '2026-11-21', '2026-11-21')).rejects.toThrow(/not owner/);
      await expect(rpc(db, A.t1, 'bo_list_devices')).rejects.toThrow(/not owner/);
    });

    it('sync_report writes the caller shop status row only', async () => {
      await rpc(db, A.t1, 'sync_report', json({ pending: 3, failed: 0, app_version: '1.0.0' })).catch(() => undefined);
      const rows = await db.query<{ shop_id: string }>(`select shop_id from device_status`);
      expect(rows.rows.every((r) => r.shop_id === A.id)).toBe(true);
    });
  });

  describe('report functions', () => {
    it('summarise and snapshot only the shop they are given', async () => {
      const a = await db.query<{ r: Json[] }>(`select sales_summary_core($1::uuid, '2026-11-21', '2026-11-21') as r`, [A.id]);
      const b = await db.query<{ r: Json[] }>(`select sales_summary_core($1::uuid, '2026-11-21', '2026-11-21') as r`, [B.id]);
      expect(JSON.stringify(a.rows[0]!.r)).toContain('"salesCount":1');
      expect(JSON.stringify(b.rows[0]!.r)).toContain('"salesCount":1');
      const top = await db.query<{ r: Array<{ variantId: string }> }>(`select top_items_core($1::uuid, '2026-11-21', '2026-11-21', 5) as r`, [A.id]);
      expect(top.rows[0]!.r.map((t) => t.variantId)).toEqual(['v-a']);
      const snap = await db.query<{ r: unknown }>(`select report_snapshot($1::uuid, '2026-11-21') as r`, [A.id]);
      expect(JSON.stringify(snap.rows[0]!.r)).not.toContain('v-b');
    });

    it('claim and finish a run per shop, independently', async () => {
      const c = (shop: string) => db.query<{ r: unknown }>(`select report_claim($1::uuid, '2026-11-21', null, 'cron', now()) as r`, [shop]).catch((e: Error) => ({ rows: [{ r: e.message }] }));
      const ra = await c(A.id);
      const rb = await c(B.id);
      expect(JSON.stringify(ra.rows[0]!.r)).toBeDefined();
      expect(JSON.stringify(rb.rows[0]!.r)).toBeDefined();
      const runs = await db.query<{ shop_id: string }>(`select shop_id from report_runs where business_date = '2026-11-21'`);
      const ids = runs.rows.map((r) => r.shop_id);
      expect(new Set(ids).size).toBe(ids.length);
    });

    it('are closed to signed-in users', async () => {
      await expect(rpc(db, A.owner, 'report_snapshot', B.id, '2026-11-21')).rejects.toThrow(/permission denied/);
      await expect(rpc(db, A.t1, 'sales_summary_core', B.id, '2026-11-21', '2026-11-21')).rejects.toThrow(/permission denied/);
    });
  });

  describe('active shop', () => {
    it('keeps a user who owns two shops in one at a time, switchable on demand', async () => {
      const dual = await addAuthUser(db);
      await db.query(`insert into shop_members (shop_id, user_id, role) values ($1, $2, 'owner'), ($3, $2, 'manager')`, [A.id, dual, B.id]);
      const who = (u: string) => rpc<{ shopId: string; shops: unknown[] }>(db, u, 'bo_whoami');
      expect((await who(dual)).shops).toHaveLength(2);
      const first = (await who(dual)).shopId;
      expect([A.id, B.id]).toContain(first);
      await rpc(db, dual, 'set_active_shop', B.id);
      expect((await who(dual)).shopId).toBe(B.id);
      expect((await q<{ id: string }>(db, dual, 'select id from variants')).map((r) => r.id)).toEqual(['v-b']);
      await rpc(db, dual, 'set_active_shop', A.id);
      expect((await q<{ id: string }>(db, dual, 'select id from variants')).map((r) => r.id)).toEqual(['v-a']);
    });

    it('refuses to switch to a shop the user does not belong to', async () => {
      await expect(rpc(db, A.owner, 'set_active_shop', B.id)).rejects.toThrow(/rejected/);
      expect((await rpc<{ shopId: string }>(db, A.owner, 'bo_whoami')).shopId).toBe(A.id);
    });
  });
});

describe('create_shop', () => {
  let db: PGlite;
  beforeEach(() => {
    db = server();
  });

  it('needs a signed-in user', async () => {
    await expect(rpc(db, null, 'create_shop', 'Nope')).rejects.toThrow(/permission denied/);
  });

  it('makes the caller owner of a new shop on a 14-day trial, with settings seeded', async () => {
    const u = await addAuthUser(db);
    const id = await rpc<string>(db, u, 'create_shop', '  Kedai Roti  ');
    const s = (await db.query<{ name: string; plan: string; plan_status: string; days: number }>(
      `select name, plan, plan_status, round(extract(epoch from (trial_ends_at - now())) / 86400)::int as days from shops where id = $1`, [id],
    )).rows[0]!;
    expect(s).toEqual({ name: 'Kedai Roti', plan: 'trial', plan_status: 'trialing', days: 14 });
    expect((await db.query(`select 1 from shop_members where shop_id = $1 and user_id = $2 and role = 'owner'`, [id, u])).rows).toHaveLength(1);
    expect((await db.query(`select business_name from settings where shop_id = $1`, [id])).rows).toEqual([{ business_name: 'Kedai Roti' }]);
    expect((await db.query(`select 1 from report_settings where shop_id = $1`, [id])).rows).toHaveLength(1);
    const who = await rpc<{ shopId: string; role: string; plan: string; canSync: boolean }>(db, u, 'bo_whoami');
    expect(who).toMatchObject({ shopId: id, role: 'owner', plan: 'trial', canSync: true });
  });

  it('gives each shop its own isolated data from the first minute', async () => {
    const u1 = await addAuthUser(db);
    const u2 = await addAuthUser(db);
    const s1 = await rpc<string>(db, u1, 'create_shop', 'One');
    const s2 = await rpc<string>(db, u2, 'create_shop', 'Two');
    expect(s1).not.toBe(s2);
    await as(db, u1, (tx) => tx.query(`insert into categories (id, name) values ('mine', 'Mine')`));
    expect(await q(db, u2, 'select * from categories')).toEqual([]);
    expect(await q(db, u1, 'select * from categories')).toHaveLength(1);
    expect((await q<{ id: string }>(db, u2, 'select id from shops')).map((r) => r.id)).toEqual([s2]);
  });

  it('create_shop_accepting stores the terms version, time and user on the shop', async () => {
    const u = await addAuthUser(db);
    const id = await rpc<string>(db, u, 'create_shop_accepting', 'Kedai Kopi', '2026-12-26');
    const s = (await db.query<{ v: string; by: string; recent: boolean }>(
      `select terms_version as v, terms_accepted_by as by, terms_accepted_at > now() - interval '1 minute' as recent from shops where id = $1`, [id],
    )).rows[0]!;
    expect(s).toEqual({ v: '2026-12-26', by: u, recent: true });
    await expect(as(db, u, (tx) => tx.query(`update shops set terms_accepted_at = null where id = $1`, [id]))).rejects.toThrow(/permission denied/);
  });

  it('create_shop_accepting refuses a missing or malformed version, makes no shop, and needs a signed-in user', async () => {
    const u = await addAuthUser(db);
    for (const v of [null, '', 'yes']) await expect(rpc(db, u, 'create_shop_accepting', 'No', v)).rejects.toThrow(/terms not accepted/);
    expect((await db.query('select 1 from shop_members where user_id = $1', [u])).rows).toEqual([]);
    await expect(rpc(db, null, 'create_shop_accepting', 'No', '2026-12-26')).rejects.toThrow(/permission denied/);
  });

  it('refuses a blank name, a tablet login, and an eleventh shop', async () => {
    const u = await addAuthUser(db);
    await expect(rpc(db, u, 'create_shop', '   ')).rejects.toThrow(/bad shop name/);
    const t = await addUser(db, 'device', 'T1');
    await expect(rpc(db, t, 'create_shop', 'Tablet shop')).rejects.toThrow(/tablet/);
    for (let i = 0; i < 10; i++) await rpc(db, u, 'create_shop', `Shop ${i}`);
    await expect(rpc(db, u, 'create_shop', 'One too many')).rejects.toThrow(/too many shops/);
  });

  it('makes a selfhost shop that never lapses when the deployment is self-hosted', async () => {
    await db.query(`update app.deployment_config set billing_mode = 'selfhost'`);
    try {
      const u = await addAuthUser(db);
      const id = await rpc<string>(db, u, 'create_shop', 'Home');
      expect((await db.query(`select plan, plan_status, trial_ends_at from shops where id = $1`, [id])).rows).toEqual([
        { plan: 'selfhost', plan_status: 'active', trial_ends_at: null },
      ]);
      expect((await db.query<{ ok: boolean }>(`select app.shop_can_sync($1) as ok`, [id])).rows[0]!.ok).toBe(true);
    } finally {
      await db.query(`update app.deployment_config set billing_mode = 'hosted'`);
    }
  });
});

describe('invites', () => {
  let db: PGlite;
  beforeEach(() => {
    db = server();
  });

  const setup = async () => {
    const owner = await addAuthUser(db);
    const shop = await rpc<string>(db, owner, 'create_shop', 'Invite shop');
    return { owner, shop };
  };

  it('turns an invite into a membership when the invited person asks, whatever the email case', async () => {
    const { owner, shop } = await setup();
    await rpc(db, owner, 'invite_member', shop, '  New.Hire@Example.com ', 'staff');
    expect((await db.query(`select 1 from shop_invites where shop_id = $1`, [shop])).rows).toHaveLength(1);
    const hire = await addAuthUser(db, 'new.hire@example.com');
    expect(await q(db, hire, 'select * from shop_members')).toEqual([]);
    await rpc(db, hire, 'accept_invite', shop);
    expect((await q<{ shop_id: string; role: string }>(db, hire, 'select shop_id, role from shop_members'))).toEqual([{ shop_id: shop, role: 'staff' }]);
    expect((await db.query(`select 1 from shop_invites where shop_id = $1`, [shop])).rows).toHaveLength(0);
    // A second yes changes nothing.
    await expect(rpc(db, hire, 'accept_invite', shop)).rejects.toThrow('no invitation');
    expect(await q(db, hire, 'select * from shop_members')).toHaveLength(1);
  });

  it('gives a stranger nothing', async () => {
    const { owner, shop } = await setup();
    await rpc(db, owner, 'invite_member', shop, 'someone@example.com', 'manager');
    const stranger = await addAuthUser(db, 'stranger@example.com');
    expect(await rpc(db, stranger, 'my_invites')).toEqual([]);
    await expect(rpc(db, stranger, 'accept_invite', shop)).rejects.toThrow('no invitation');
    expect(await q(db, stranger, 'select * from shop_members')).toEqual([]);
    expect(await q(db, stranger, 'select id from shops')).toEqual([]);
  });

  it('lets only an owner or manager of that shop invite, and only an owner invite an owner', async () => {
    const { owner, shop } = await setup();
    const other = await addAuthUser(db);
    await rpc(db, other, 'create_shop', 'Other shop');
    await expect(rpc(db, other, 'invite_member', shop, 'x@example.com', 'staff')).rejects.toThrow(/rejected/);
    const mgr = await addUser(db, 'manager', undefined, shop);
    await expect(rpc(db, mgr, 'invite_member', shop, 'x@example.com', 'owner')).rejects.toThrow(/rejected/);
    await rpc(db, mgr, 'invite_member', shop, 'y@example.com', 'staff');
    const staff = await addUser(db, 'staff', undefined, shop);
    await expect(rpc(db, staff, 'invite_member', shop, 'x@example.com', 'staff')).rejects.toThrow(/rejected/);
  });

  it('keeps invites private to the shop that made them', async () => {
    const { owner, shop } = await setup();
    await rpc(db, owner, 'invite_member', shop, 'x@example.com', 'staff');
    const other = await addAuthUser(db);
    await rpc(db, other, 'create_shop', 'Other shop');
    expect(await q(db, other, 'select * from shop_invites')).toEqual([]);
    expect(await q(db, owner, 'select * from shop_invites')).toHaveLength(1);
  });
});

describe('subscription state (app.shop_can_sync)', () => {
  let db: PGlite;
  beforeEach(() => {
    db = server();
  });

  const can = async (id: string) => (await db.query<{ ok: boolean }>(`select app.shop_can_sync($1) as ok`, [id])).rows[0]!.ok;
  const mk = async (plan: string, status: string, trialDays: number | null, periodDays: number | null) => {
    const id = randomUUID();
    await db.query(
      `insert into shops (id, name, slug, plan, plan_status, trial_ends_at, current_period_end)
       values ($1, 'S', $2, $3, $4, now() + ($5::int * interval '1 day'), now() + ($6::int * interval '1 day'))`,
      [id, `s-${id}`, plan, status, trialDays, periodDays],
    );
    return id;
  };

  it('lets a trial sync until seven days after it ends', async () => {
    expect(await can(await mk('trial', 'trialing', 5, null))).toBe(true);
    expect(await can(await mk('trial', 'trialing', -6, null))).toBe(true);
    expect(await can(await mk('trial', 'trialing', -8, null))).toBe(false);
  });

  it('lets an active paid shop sync, and a lapsed one for a seven-day grace', async () => {
    expect(await can(await mk('starter', 'active', null, 20))).toBe(true);
    for (const status of ['past_due', 'canceled']) {
      expect(await can(await mk('starter', status, null, 3)), `${status} still in period`).toBe(true);
      expect(await can(await mk('starter', status, null, -6)), `${status} 6 days late`).toBe(true);
      expect(await can(await mk('starter', status, null, -8)), `${status} 8 days late`).toBe(false);
    }
  });

  it('never stops a self-hosted shop, nor any shop when the deployment is self-hosted', async () => {
    expect(await can(await mk('selfhost', 'canceled', -400, -400))).toBe(true);
    const lapsed = await mk('starter', 'canceled', null, -400);
    expect(await can(lapsed)).toBe(false);
    await db.query(`update app.deployment_config set billing_mode = 'selfhost'`);
    try {
      expect(await can(lapsed)).toBe(true);
    } finally {
      await db.query(`update app.deployment_config set billing_mode = 'hosted'`);
    }
  });

  it('lists for the scheduled report only the shops that can still sync, to the service role only', async () => {
    const ok = await mk('starter', 'active', null, 20);
    const lapsed = await mk('starter', 'canceled', null, -30);
    const ids = (await db.query<{ id: string }>(`select list_active_shops() as id`)).rows.map((r) => r.id);
    expect(ids).toContain(ok);
    expect(ids).not.toContain(lapsed);
    const u = await addAuthUser(db);
    await expect(rpc(db, u, 'list_active_shops')).rejects.toThrow(/permission denied/);
  });

  it('is false for a shop that does not exist', async () => {
    expect(await can(randomUUID())).toBe(false);
  });

  describe('sync push', () => {
    let s: Shop;
    beforeEach(async () => {
      s = await makeShop(db, 'Lapsing', 'l');
      await openShift(db, s);
    });

    const lapse = (days: number) =>
      db.query(`update shops set plan = 'starter', plan_status = 'canceled', trial_ends_at = null, current_period_end = now() - ($2::int * interval '1 day') where id = $1`, [s.id, days]);

    it('keeps accepting pushes inside the grace period', async () => {
      await lapse(6);
      expect((await push(db, s.t1, 'sync_push_sale', sale(s, 'sale-l1'))).status).toBe('ok');
    });

    it('refuses pushes with sync_suspended (HTTP 402) after it, and writes nothing', async () => {
      await lapse(8);
      const err = await push(db, s.t1, 'sync_push_sale', sale(s, 'sale-l2')).then(
        () => null,
        (e: Error & { code?: string }) => e,
      );
      expect(err?.message).toMatch(/sync_suspended/);
      expect(err?.code).toBe('PT402');
      expect((await db.query(`select 1 from sales where id = 'sale-l2'`)).rows).toHaveLength(0);
      for (const fn of ['sync_push_refund', 'sync_push_stock', 'sync_push_shift', 'sync_push_cash', 'sync_push_preorder']) {
        await expect(push(db, s.t1, fn, { action_id: randomUUID() }), fn).rejects.toThrow(/sync_suspended/);
      }
    });

    it('still lets the tablet pull and the owner read while suspended, and resumes on payment', async () => {
      await lapse(8);
      expect((await rpc<{ changes: unknown[] }>(db, s.t1, 'sync_pull', 0, 10)).changes.length).toBeGreaterThan(0);
      expect((await q(db, s.owner, 'select * from variants')).length).toBe(1);
      expect((await rpc<{ canSync: boolean }>(db, s.owner, 'bo_whoami')).canSync).toBe(false);
      await db.query(`update shops set plan_status = 'active', current_period_end = now() + interval '30 days' where id = $1`, [s.id]);
      expect((await push(db, s.t1, 'sync_push_sale', sale(s, 'sale-l3'))).status).toBe('ok');
    });

    it('does not suspend another shop', async () => {
      await lapse(8);
      const other = await makeShop(db, 'Healthy', 'h');
      await openShift(db, other);
      expect((await push(db, other.t1, 'sync_push_sale', sale(other, 'sale-h1'))).status).toBe('ok');
    });
  });
});

describe('legacy data', () => {
  it('has no rows without a shop in any business table', async () => {
    const db = server();
    const tables = (await db.query<{ table_name: string }>(
      `select table_name from information_schema.columns where table_schema = 'public' and column_name = 'shop_id'
         and table_name in (select tablename from pg_tables where schemaname = 'public')`,
    )).rows.map((r) => r.table_name);
    expect(tables.length).toBeGreaterThan(25);
    for (const t of tables) {
      const nullable = (await db.query<{ is_nullable: string }>(
        `select is_nullable from information_schema.columns where table_schema = 'public' and table_name = $1 and column_name = 'shop_id'`, [t],
      )).rows[0]!.is_nullable;
      expect(nullable, `${t}.shop_id`).toBe('NO');
    }
  });

  it('has row level security on every table with a shop_id', async () => {
    const db = server();
    const r = await db.query<{ relname: string }>(
      `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
        join information_schema.columns k on k.table_name = c.relname and k.table_schema = 'public' and k.column_name = 'shop_id'
        where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity`,
    );
    expect(r.rows.map((x) => x.relname)).toEqual([]);
  });
});

describe('more two-shop cases', () => {
  let db: PGlite;
  let A: Shop;
  let B: Shop;
  beforeEach(async () => {
    db = server();
    A = await makeShop(db, 'Shop A', 'a');
    B = await makeShop(db, 'Shop B', 'b');
    await openShift(db, A);
    await openShift(db, B);
    expect((await push(db, A.t1, 'sync_push_sale', sale(A, 'sale-a'))).status).toBe('ok');
    expect((await push(db, B.t1, 'sync_push_sale', sale(B, 'sale-b'))).status).toBe('ok');
  });

  describe('invites need a confirmed email', () => {
    it('gives an unconfirmed sign-up nothing, then the invite once the email is confirmed', async () => {
      const owner = await addAuthUser(db);
      const shop = await rpc<string>(db, owner, 'create_shop', 'Invite shop');
      await rpc(db, owner, 'invite_member', shop, 'victim@example.com', 'manager');
      const squatter = await addAuthUser(db, 'victim@example.com');
      await db.query('update auth.users set email_confirmed_at = null where id = $1', [squatter]);
      expect(await rpc(db, squatter, 'my_invites')).toEqual([]);
      await expect(rpc(db, squatter, 'accept_invite', shop)).rejects.toThrow('no invitation');
      expect(await q(db, squatter, 'select * from shop_members')).toEqual([]);
      expect((await db.query(`select 1 from shop_invites where shop_id = $1`, [shop])).rows).toHaveLength(1);
      await db.query('update auth.users set email_confirmed_at = now() where id = $1', [squatter]);
      expect(await rpc(db, squatter, 'my_invites')).toMatchObject([{ shopId: shop, role: 'manager', shopName: 'Invite shop' }]);
      await rpc(db, squatter, 'accept_invite', shop);
      expect(await q(db, squatter, 'select role from shop_members where user_id = auth.uid()')).toEqual([{ role: 'manager' }]);
    });

    it('matches the stored address, not an email claim in the token', async () => {
      const owner = await addAuthUser(db);
      const shop = await rpc<string>(db, owner, 'create_shop', 'Invite shop');
      await rpc(db, owner, 'invite_member', shop, 'victim@example.com', 'staff');
      const other = await addAuthUser(db, 'other@example.com');
      const out = await as(db, other, async (tx) => {
        await tx.query(`select set_config('request.jwt.claim.email', 'victim@example.com', true)`);
        return (await tx.query<{ r: unknown }>('select my_invites() as r')).rows[0]!.r;
      });
      expect(out).toEqual([]);
    });
  });

  describe('tenant-safe foreign keys', () => {
    it('makes every relationship between business tables a (shop_id, id) pair', async () => {
      const r = await db.query<{ t: string; name: string; cols: number; ref: string }>(
        `select conrelid::regclass::text as t, conname as name, cardinality(conkey) as cols, confrelid::regclass::text as ref
           from pg_constraint
          where contype = 'f' and connamespace = 'public'::regnamespace
            and confrelid::regclass::text not in ('shops', 'auth.users')
            and conrelid::regclass::text not in ('billing_checkout_ops')`,
      );
      expect(r.rows.length).toBeGreaterThanOrEqual(15);
      expect(r.rows.filter((x) => x.cols !== 2).map((x) => x.name)).toEqual([]);
    });

    it('refuses a row that points at a parent of another shop', async () => {
      const bad = (sql: string) => expect(db.query(sql), sql).rejects.toThrow(/foreign key|violates|rejected/);
      await bad(`update sales set shift_id = 'sh-b' where id = 'sale-a'`);
      await bad(`update sale_lines set sale_id = 'sale-b' where id = 'sale-a-l0'`);
      await bad(`update stock_movements set variant_id = 'v-b' where id = 'sale-a-m0'`);
      await bad(`update variants set item_id = 'i-b' where id = 'v-a'`);
      await bad(`update items set category_id = 'c-b' where id = 'i-a'`);
      await bad(`insert into cash_movements (id, request_id, shift_id, shop_id, device_id, kind, sen, reason, created_at, staff_id)
                 values ('cm1', 'r1', 'sh-b', '${A.id}', 'T1', 'cash_in', 100, 'x', now(), 'stf-a')`);
      await bad(`insert into item_addons (id, item_id, name, price_sen, shop_id) values ('ad1', 'i-b', 'x', 1, '${A.id}')`);
    });

    it('still accepts a reference inside one shop', async () => {
      await db.query(`update variants set category_id = 'c-a' where id = 'v-a'`);
      await db.query(`insert into item_addons (id, item_id, name, price_sen, shop_id) values ('ad2', 'i-a', 'x', 1, '${A.id}')`);
    });
  });

  describe('billing fails closed', () => {
    const state = async (plan: string, status: string, trial: string | null, period: string | null) => {
      const id = randomUUID();
      await db.query(
        `insert into shops (id, name, slug, plan, plan_status, trial_ends_at, current_period_end)
         values ($1, 'S', $2, $3, $4, $5::timestamptz, $6::timestamptz)`,
        [id, `x-${id}`, plan, status, trial, period],
      );
      return (await db.query<{ ok: boolean }>(`select app.shop_can_sync($1) as ok`, [id])).rows[0]!.ok;
    };
    const future = new Date(Date.now() + 5 * 864e5).toISOString();
    const stale = new Date(Date.now() - 9 * 864e5).toISOString();

    it('blocks a hosted shop whose dates are missing or expired, in every state', async () => {
      expect(await state('trial', 'trialing', null, null)).toBe(false);
      expect(await state('trial', 'trialing', stale, null)).toBe(false);
      expect(await state('starter', 'active', null, null)).toBe(false);
      expect(await state('starter', 'active', null, stale)).toBe(false);
      expect(await state('starter', 'past_due', null, null)).toBe(false);
      expect(await state('starter', 'canceled', null, null)).toBe(false);
    });

    it('allows a hosted shop with a current date, and self-host with none', async () => {
      expect(await state('trial', 'trialing', future, null)).toBe(true);
      expect(await state('pro', 'active', null, future)).toBe(true);
      expect(await state('selfhost', 'active', null, null)).toBe(true);
    });
  });

  describe('deployment configuration', () => {
    it('is a table no API role can read or change', async () => {
      for (const role of ['anon', 'authenticated', 'service_role']) {
        for (const priv of ['select', 'insert', 'update', 'delete']) {
          const r = await db.query<{ ok: boolean }>(`select has_table_privilege($1, 'app.deployment_config', $2) as ok`, [role, priv]);
          expect(r.rows[0]!.ok, `${role} ${priv}`).toBe(false);
        }
      }
      await expect(as(db, A.owner, (tx) => tx.query(`update app.deployment_config set billing_mode = 'selfhost'`))).rejects.toThrow(/permission denied/);
    });

    it('is not overridden by a session or database setting', async () => {
      const lapsed = randomUUID();
      await db.query(`insert into shops (id, name, slug, plan, plan_status, current_period_end) values ($1, 'L', $2, 'starter', 'canceled', now() - interval '60 days')`, [lapsed, `l-${lapsed}`]);
      await db.query(`select set_config('app.billing_mode', 'selfhost', false)`);
      try {
        expect((await db.query<{ ok: boolean }>(`select app.shop_can_sync($1) as ok`, [lapsed])).rows[0]!.ok).toBe(false);
        const u = await addAuthUser(db);
        const id = await rpc<string>(db, u, 'create_shop', 'Hosted');
        expect((await db.query(`select plan from shops where id = $1`, [id])).rows).toEqual([{ plan: 'trial' }]);
      } finally {
        await db.query(`select set_config('app.billing_mode', '', false)`);
      }
    });
  });

  describe('default shop', () => {
    const dflt = async (role: string | null, flag: 'on' | 'off') => {
      await db.query(`select set_config('app.allow_default_shop', $1, false)`, [flag]);
      try {
        return await db.transaction(async (tx) => {
          if (role) await tx.exec(`set local role ${role}`);
          return (await tx.query<{ d: string | null }>('select app.default_shop() as d')).rows[0]!.d;
        });
      } finally {
        await db.query(`select set_config('app.allow_default_shop', 'on', false)`);
      }
    };

    it('is honoured only for the superuser login with the harness flag, never for an API role', async () => {
      const u = await addAuthUser(db);
      expect(await rpc<string | null>(db, u, 'bo_whoami').then((w) => (w as unknown as { shopId: string | null }).shopId)).toBeNull();
      expect(await dflt(null, 'on')).toBe(DEFAULT_SHOP);
      expect(await dflt(null, 'off')).toBeNull();
      // The API roles cannot even call it (no schema usage or no execute), flag or not.
      for (const role of ['anon', 'authenticated', 'service_role']) await expect(dflt(role, 'on'), role).rejects.toThrow(/permission denied/);
    });

    it('no production function reads it: only the stamp trigger does', async () => {
      const r = await db.query<{ proname: string }>(
        `select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname in ('public', 'app') and p.prosrc like '%default_shop%' order by 1`,
      );
      expect(r.rows.map((x) => x.proname)).toEqual(['default_shop', 'stamp_shop']);
    });

    it('a no-JWT insert with no shop and no harness flag fails instead of landing anywhere', async () => {
      await db.query(`select set_config('app.allow_default_shop', 'off', false)`);
      try {
        await expect(db.query(`insert into categories (id, name) values ('c-noflag', 'X')`)).rejects.toThrow(/shop_id/);
      } finally {
        await db.query(`select set_config('app.allow_default_shop', 'on', false)`);
      }
    });

    it('is not what the report functions use: they need an explicit shop', async () => {
      await expect(db.query(`select report_snapshot('2026-11-21')`)).rejects.toThrow();
      const r = await db.query<{ n: number }>(`select count(*)::int as n from pg_proc where proname in ('report_claim','report_finish','report_snapshot','report_device_claim','report_device_release','sales_summary_core','top_items_core') and pronargs > 0 and proargtypes[0] <> 'uuid'::regtype`);
      expect(r.rows[0]!.n).toBe(0);
    });
  });

  it('keeps the clearance trigger inside one shop', async () => {
    const r = await db.query<{ src: string }>(`select pg_get_functiondef('variants_check_clearance'::regproc) as src`);
    expect(r.rows[0]!.src.match(/shop_id = new\.shop_id/g)!.length).toBeGreaterThanOrEqual(3);
  });

  it('serialises create_shop per user (the limit holds under a lock)', async () => {
    const r = await db.query<{ src: string }>(`select pg_get_functiondef('create_shop'::regproc) as src`);
    expect(r.rows[0]!.src).toMatch(/pg_advisory_xact_lock\(hashtext\('create_shop:'/);
  });

  describe('report cores through the owner RPC path', () => {
    it('answers the owner through bo_sales_summary and bo_top_items though the cores are private', async () => {
      const day = '2026-11-21';
      const s = await rpc<Array<{ salesCount: number }>>(db, A.owner, 'bo_sales_summary', day, day);
      expect(s.reduce((n, d) => n + d.salesCount, 0)).toBe(1);
      const t = await rpc<Array<{ variantId: string }>>(db, A.owner, 'bo_top_items', day, day, 5);
      expect(t.map((x) => x.variantId)).toEqual(['v-a']);
      for (const role of ['anon', 'authenticated']) {
        for (const sig of ['sales_summary_core(uuid, date, date)', 'top_items_core(uuid, date, date, integer)']) {
          const r = await db.query<{ ok: boolean }>(`select has_function_privilege($1, $2, 'execute') as ok`, [role, sig]);
          expect(r.rows[0]!.ok, `${role} ${sig}`).toBe(false);
        }
      }
    });
  });

  describe('function privileges', () => {
    const SERVICE_ONLY = [
      'report_claim', 'report_finish', 'report_snapshot', 'report_device_claim', 'report_device_release',
      'report_alert_claim', 'report_alert_release', 'list_active_shops', 'schedule_daily_report',
      'sales_summary_core', 'top_items_core',
    ];

    it('lets neither anon nor authenticated run any service-only function, and lets service_role run them', async () => {
      const rows = await db.query<{ proname: string; role: string; ok: boolean }>(
        `select p.proname, r.role, has_function_privilege(r.role, p.oid, 'execute') as ok
           from pg_proc p cross join (values ('anon'), ('authenticated'), ('service_role')) r(role)
          where p.pronamespace = 'public'::regnamespace and p.proname = any ($1)`,
        [SERVICE_ONLY],
      );
      expect(new Set(rows.rows.map((x) => x.proname))).toEqual(new Set(SERVICE_ONLY));
      for (const x of rows.rows) {
        const cores = ['sales_summary_core', 'top_items_core'].includes(x.proname);
        const want = x.role === 'service_role' && !cores;
        expect(x.ok, `${x.role} ${x.proname}`).toBe(want);
      }
    });

    it('lists every security definer function a signed-in or anonymous caller can run, and none is a service function', async () => {
      const rows = await db.query<{ proname: string; role: string }>(
        `select distinct p.proname, r.role
           from pg_proc p cross join (values ('anon'), ('authenticated')) r(role)
          where p.pronamespace in ('public'::regnamespace, 'app'::regnamespace) and p.prosecdef
            and has_function_privilege(r.role, p.oid, 'execute')`,
      );
      const serviceOnly = new Set(SERVICE_ONLY);
      expect(rows.rows.filter((x) => serviceOnly.has(x.proname))).toEqual([]);
      // The only three the public may run (QR table ordering, stage 5d).
      expect(rows.rows.filter((x) => x.role === 'anon').map((x) => x.proname).sort()).toEqual(['qr_menu', 'qr_order_status', 'qr_place_order']);
      const triggers = await db.query<{ proname: string }>(
        `select p.proname from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prorettype = 'pg_catalog.trigger'::regtype
            and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))`,
      );
      expect(triggers.rows).toEqual([]);
    });

    it('stops API roles creating objects in the public schema', async () => {
      for (const role of ['public', 'anon', 'authenticated']) {
        const r = await db.query<{ ok: boolean }>(
          role === 'public'
            ? `select exists (select 1 from pg_namespace n, aclexplode(n.nspacl) a where n.nspname = 'public' and a.grantee = 0 and a.privilege_type = 'CREATE') as ok`
            : `select has_schema_privilege($1, 'public', 'create') as ok`,
          role === 'public' ? [] : [role],
        );
        expect(r.rows[0]!.ok, role).toBe(false);
      }
    });
  });

  it('locks report_device_runs to its functions: row security on and forced, no API privileges', async () => {
    const r = await db.query<{ rls: boolean; force: boolean }>(
      `select relrowsecurity as rls, relforcerowsecurity as force from pg_class where oid = 'report_device_runs'::regclass`,
    );
    expect(r.rows[0]).toEqual({ rls: true, force: true });
    for (const role of ['anon', 'authenticated']) {
      const p = await db.query<{ ok: boolean }>(`select has_table_privilege($1, 'report_device_runs', 'select') as ok`, [role]);
      expect(p.rows[0]!.ok, role).toBe(false);
    }
  });
});
