/* Shared setup for the stage 5 attacks: one shop, two tables, QR ordering on, two kitchen stations, a kitchen login. */
import { randomUUID } from 'node:crypto';
import { beforeEach } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addAuthUser, addShop, addUser, as, DEFAULT_SHOP, sharedServer } from '../harness';
import * as fx from '../fixtures';
import { line, resetReceipts, saleAction, shift, T0, type Json } from '../fixtures';

export { fx, as, addShop, addUser, addAuthUser, DEFAULT_SHOP, randomUUID, line, saleAction, T0 };
export type { Json };

export interface World {
  db: PGlite; owner: string; t1: string; t2: string; kds: string; outlet: string; area: string;
  tables: string[]; tokens: string[]; hot: string; drinks: string;
}

export function world() {
  const server = sharedServer({ supabaseDefaults: true });
  const w = {} as World;
  beforeEach(async () => {
    resetReceipts();
    const db = (w.db = server());
    Object.assign(w, await fx.seedPushServer(db));
    await fx.push(db, w.t1, 'sync_push_shift', { action_id: randomUUID(), shift: shift() });
    await db.query(`insert into settings (id, business_name, order_types) values ('settings', 'Kopi', '{takeaway,dine_in}')`);
    await db.exec(`
      insert into categories (id, name) values ('c2', 'Drinks');
      insert into items (id, name, category_id) values ('i2', 'Coffee', 'c2');
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen) values ('v2', 'COF', 'i2', 'c2', 'Cup', 800, 313);
      insert into item_addons (id, item_id, name, price_sen) values ('ad1', 'i2', 'Oat milk', 150);`);
    w.outlet = (await fx.one<{ id: string }>(db, `select id from outlets where shop_id = $1 and is_default`, [DEFAULT_SHOP])).id;
    w.area = (await bo(w, 'bo_save_floor_area', { outlet_id: w.outlet, name: 'Inside' })).id as string;
    w.tables = [];
    for (const name of ['1', '2', '3']) w.tables.push((await bo(w, 'bo_save_table', { area_id: w.area, name })).id as string);
    await bo(w, 'bo_qr_save_settings', { enabled: true, auto_accept: false, max_lines: 5, max_qty: 10, max_pending: 3 });
    const o = (await bo(w, 'bo_qr_overview', { outlet_id: w.outlet })) as any;
    w.tokens = o.tables.map((t: Json) => t.token as string);
    w.hot = (await bo(w, 'bo_save_kitchen_station', { outlet_id: w.outlet, name: 'Hot', printer_device_id: 'T1' })).id as string;
    w.drinks = (await bo(w, 'bo_save_kitchen_station', { outlet_id: w.outlet, name: 'Drinks' })).id as string;
    await bo(w, 'bo_save_kitchen_route', { outlet_id: w.outlet, category_id: 'c1', station_id: w.hot });
    await bo(w, 'bo_save_kitchen_route', { outlet_id: w.outlet, category_id: 'c2', station_id: w.drinks });
    w.kds = await kitchenLogin(w, 'K1');
  });
  return w;
}

export const bo = (w: World, fn: string, p: Json) => fx.push(w.db, w.owner, fn, p);
export const dev = (w: World, fn: string, p: Json, user = w.t1) => fx.push(w.db, user, fn, p);
export async function kitchenLogin(w: World, device: string): Promise<string> {
  const email = `${device.toLowerCase()}-${randomUUID().slice(0, 6)}@kitchen.local`;
  const id = await addAuthUser(w.db, email);
  await fx.markPaired(w.db, id);
  await as(w.db, w.owner, (tx) => tx.query(`select bo_provision_kitchen($1, $2)`, [email, device]));
  return id;
}
export const rpc = <T = any>(w: World, user: string | null, sql: string, params: unknown[] = []) =>
  as(w.db, user, async (tx) => (await tx.query<{ r: T }>(`select ${sql} as r`, params)).rows[0]!.r);
/** As a member of the public. */
export const anon = <T = any>(w: World, sql: string, params: unknown[] = []) => rpc<T>(w, null, sql, params);
export const menu = (w: World, token = w.tokens[0]!) => anon(w, 'qr_menu($1)', [token]);
export const status = (w: World, reqId: string | null, token = w.tokens[0]!) => anon(w, 'qr_order_status($1, $2)', [token, reqId]);
export const rid = () => `req-${randomUUID()}`;
export const body = (w: World, over: Json = {}, lines: unknown = [{ variant_id: 'v1', qty: 1 }]): Json =>
  ({ token: w.tokens[0]!, request_id: rid(), lines, ...over });
export const place = (w: World, p: unknown) => anon(w, 'qr_place_order($1::jsonb)', [JSON.stringify(p)]);
export const rows = async <T = any>(w: World, sql: string, params: unknown[] = []) => (await w.db.query<T>(sql, params)).rows;
export const errorOf = (p: Promise<unknown>) => p.then((r) => `ANSWERED ${JSON.stringify(r)}`, (e: Error & { code?: string }) => `${e.code ?? ''} ${e.message}`);

export const orderLine = (id: string, variant = 'v1', qty = 1, over: Json = {}): Json => ({
  id, device_id: 'T1', variant_id: variant, item_name: variant === 'v2' ? 'Coffee' : 'Loaf', variant_name: variant === 'v2' ? 'Cup' : 'Whole',
  qty, unit_price_sen: variant === 'v2' ? 800 : 450, addons: [], staff_id: 'stf1', added_at: new Date().toISOString(), ...over,
});
export const voidRow = (id: string, lineId: string, qty = 1, over: Json = {}): Json => ({
  id, device_id: 'T1', line_id: lineId, qty, reason: 'spilt', staff_id: 'stf1', created_at: new Date().toISOString(), ...over,
});
export const orderAction = (w: World, id: string, lines: Json[] = [], voids: Json[] = [], table = w.tables[0]!, over: Json = {}): Json => ({
  action_id: randomUUID(), order: { id, device_id: 'T1', table_id: table, opened_by: 'stf1', created_at: T0 }, lines, voids, ...over,
});
