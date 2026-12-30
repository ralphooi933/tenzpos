import { randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import { seedDemo } from '../../../src/counter/db/seed';
import { hashPin } from '../../../src/counter/services/pin';
import { refreshFloor } from '../../../src/counter/services/tableOrders';
import { fullResync, pullChanges } from '../../../src/counter/sync/pull';
import { pushOutbox } from '../../../src/counter/sync/push';
import { addUser, DEFAULT_SHOP } from '../../server/harness';
import { testDeps } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from '../sync/pgliteTransport';

/* Attack: one shop with every kind of item, two tablets, and staff of each role. */
export type Tab = ReturnType<typeof testDeps>;
export const PIN = { owner: '111111', cashier: '222222', supervisor: '333333', manager: '444444' } as const;

export interface World {
  server: PGlite; a: Tab; b: Tab; ua: string; ub: string;
  owner: string; cashier: string; supervisor: string; manager: string;
}

export interface ShopOptions { sst?: boolean; sstBp?: number; service?: number; sstOnService?: boolean; types?: string[]; promos?: boolean; tiers?: boolean }

export async function world(server: PGlite, o: ShopOptions = {}): Promise<World> {
  const start = new Date(Date.now() - 8 * 3_600_000).toISOString();
  const mk = (): Tab => ({ ...testDeps(start), newId: () => randomUUID() }) as Tab;
  const a = mk();
  const { ownerId: owner, staffIds } = await seedDemo(a);
  const [cashier, supervisor] = staffIds as [string, string];
  const manager = randomUUID();
  await a.db.staff.put({ id: manager, name: 'Mei', role: 'staff', pin: await hashPin(PIN.manager, 1000), active: true });
  await a.db.vouchers.update('v-rm5off', { maxUses: 1000 });
  const v = (id: string, code: string, kind: object, minSpendSen = 0) =>
    a.db.vouchers.add({ id, code, kind, minSpendSen, expiresAt: null, maxUses: 1000, usedCount: 0, active: true } as never);
  await v('v-pct', 'PCT7', { type: 'percent', bp: 725 }, 500);
  await v('v-free', 'FREEMUF', { type: 'free_item', variantId: 'muffin' });
  const ua = await addUser(server, 'device', 'T1');
  const ub = await addUser(server, 'device', 'T2');
  await seedServerFromDexie(server, a.db);
  for (const [id, preset] of [[cashier, 'cashier'], [supervisor, 'supervisor'], [manager, 'manager']]) {
    await server.query(`update staff set role_id = (select id from shop_roles r where r.shop_id = staff.shop_id and preset = $2) where id = $1`, [id, preset]);
  }
  await server.exec(`
    insert into items (id, name, category_id, sst_applicable) values ('milk', 'Fresh Milk', 'pastry', false), ('nuts', 'Nuts', 'pastry', true), ('deli', 'Deli', 'cake', true), ('misc', 'Special', 'cake', true);
    insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, sold_by) values
      ('milk', 'MILK', 'milk', 'pastry', 'Fresh Milk', 333, 101, 'unit'),
      ('nuts', 'NUTS', 'nuts', 'pastry', 'Nuts', 4199, 1777, 'kg'),
      ('deli', 'DELI', 'deli', 'cake', 'Deli', 687, 301, '100g');
    insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, open_price, open_price_min_sen, open_price_max_sen) values
      ('misc', 'MISC', 'misc', 'cake', 'Special', 0, 50, true, 10, 50000);
    insert into item_addons (id, item_id, name, price_sen) values ('ad1', 'croissant', 'Cheese', 57), ('ad2', 'croissant', 'Ham', 130), ('ad3', 'milk', 'Syrup', 41);
    update payment_types set sort_order = sort_order + 1;
    insert into payment_types (id, name, kind, opens_drawer, sort_order) values ('usd', 'Second drawer', 'cash', true, 60), ('bank', 'Bank transfer', 'bank_transfer', false, 61);
    insert into loyalty_settings (id, enabled, earn_points_per_rm, redeem_points_per_rm, min_redeem_points, expiry_months) values ('loyalty', true, 7, 90, 50, 12);
    insert into floor_areas (id, outlet_id, name) select 'ar', id, 'Main' from outlets where shop_id = '${DEFAULT_SHOP}' limit 1;
    insert into dining_tables (id, outlet_id, area_id, name) select t, o.id, 'ar', t from outlets o, unnest(array['t1','t2','t3']) t where o.shop_id = '${DEFAULT_SHOP}';
    update settings set sst_enabled = ${o.sst ?? false}, sst_rate_bp = ${o.sstBp ?? 800}, order_types = '{${(o.types ?? ['takeaway', 'dine_in', 'delivery']).join(',')}}',
      service_charge_bp = ${o.service ?? 0}, service_charge_order_types = '{dine_in,delivery}', sst_on_service_charge = ${o.sstOnService ?? false};`);
  if (o.tiers) await server.exec(`insert into member_tiers (id, name, min_spend_sen, multiplier_bp) values ('silver', 'Silver', 0, 13750), ('gold', 'Gold', 20000, 21111)`);
  if (o.promos) {
    await server.exec(`insert into campaigns (id, name, starts_at, ends_at, time_limitation_type) values ('c', 'Now', now() - interval '3 days', now() + interval '3 days', 'all_time')`);
    const p = (id: string, type: string, rule: object, scope: object, opt: object = {}) =>
      server.query(`insert into promotions (id, campaign_id, name, discount_type, rule, scope, optional_settings) values ($1, 'c', $1, $2, $3, $4, $5)`,
        [id, type, JSON.stringify(rule), JSON.stringify(scope), JSON.stringify(opt)]);
    const items = (variantIds: string[], categoryIds: string[] = []) => ({ kind: 'items', variantIds, categoryIds });
    await p('p-bill', 'bill_discount', { type: 'percent_off', bp: 333 }, { kind: 'cart' }, { minSpendSen: 5000 });
    await p('p-item', 'item_discount', { type: 'percent_off', bp: 1111 }, items(['giftboxM']));
    await p('p-same', 'bxgy_same', { type: 'bxgy_same', buyQty: 2, getQty: 1, reward: { type: 'percent', bp: 5000 } }, items(['muffin']));
    await p('p-diff', 'bxgy_different', { type: 'bxgy_different', buyQty: 1, getQty: 1, reward: { type: 'fixed_price', sen: 99 }, rewardVariantIds: ['milk'], rewardCategoryIds: [] }, items(['cake6']));
    await p('p-mixed', 'bxgy_mixed', { type: 'buy_x_get_y', buyQty: 3, getQty: 1, reward: { type: 'free' } }, items(['croissant', 'muffin']));
    await p('p-combo', 'combo', { type: 'bundle_price', qty: 3, sen: 1111 }, items(['croissant', 'milk']));
    await p('p-diffprice', 'different_price', { type: 'fixed_price', sen: 9111 }, items(['cake8']));
  }
  const w: World = { server, a, b: mk(), ua, ub, owner, cashier, supervisor, manager };
  await fullResync(a, pgliteTransport(server, ua));
  await w.b.db.settings.put({ ...(await a.db.settings.get('settings'))!, deviceId: 'T2', outlet: undefined } as never);
  await fullResync(w.b, pgliteTransport(server, ub));
  await refreshFloor(a, pgliteTransport(server, ua));
  await refreshFloor(w.b, pgliteTransport(server, ub));
  return w;
}

export const push = (w: World, t: Tab = w.a, lost = 0) =>
  pushOutbox(t, pgliteTransport(w.server, t === w.a ? w.ua : w.ub, lost ? { mode: 'drop-after', failTimes: lost } : {}), t === w.a ? 'T1' : 'T2');
export const pull = (w: World, t: Tab = w.a) => pullChanges(t, pgliteTransport(w.server, t === w.a ? w.ua : w.ub));
export const rows = async <R = Record<string, unknown>>(w: World, sql: string, args: unknown[] = []) => (await w.server.query<R>(sql, args)).rows;
export const flags = (w: World) => rows<{ kind: string; device_id: string; record_id: string; detail: Record<string, unknown> }>(w, 'select kind, device_id, record_id, detail from owner_flags order by created_at');
export const flagText = async (w: World) => (await flags(w)).map((f) => `${f.kind} ${JSON.stringify(f.detail)}`);
export const problemText = async (t: Tab) => (await t.db.syncProblems.toArray()).map((p) => `${p.row.kind}: ${p.error}`);
export const rng = (seed: number) => {
  let s = seed;
  return (n: number) => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
};
