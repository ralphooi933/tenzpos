/* Shared setup for the stage 6 attacks: shop A with outlets MAIN (tablet T1) and MALL (tablet T2), shop B with its own. */
import { randomUUID } from 'node:crypto';
import { beforeEach } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addShop, addUser, as, DEFAULT_SHOP, sharedServer } from '../harness';
import * as fx from '../fixtures';
import type { Json } from '../fixtures';

export { fx, as, addShop, addUser, DEFAULT_SHOP, randomUUID };
export type { Json };

export interface World { db: PGlite; owner: string; t1: string; t2: string; A: string; B: string; shopB: string; ownerB: string; outB: string }

export function world() {
  const server = sharedServer({ supabaseDefaults: true });
  const w = {} as World;
  beforeEach(async () => {
    fx.resetReceipts();
    const db = (w.db = server());
    Object.assign(w, await fx.seedPushServer(db));
    w.A = (await fx.one<{ id: string }>(db, `select id from outlets where shop_id = $1 and is_default`, [DEFAULT_SHOP])).id;
    w.B = (await bo<{ id: string }>(w, 'bo_save_outlet', { name: 'Mall', code: 'MALL' })).id;
    await as(db, w.owner, (tx) => tx.query(`select bo_move_device('T2', $1::uuid)`, [w.B]));
    await db.query(`update device_outlet_assignments set from_at = '2020-01-01', acked_at = now() where device_id = 'T2' and outlet_id = $1`, [w.B]);
    await db.query(`update device_outlet_assignments set from_at = '2019-01-01' where device_id = 'T2' and outlet_id <> $1`, [w.B]);
    await fx.push(db, w.t1, 'sync_push_shift', { action_id: randomUUID(), shift: fx.shift('sh1') });
    await fx.push(db, w.t2, 'sync_push_shift', { action_id: randomUUID(), shift: fx.shift('sh2', { device_id: 'T2' }) });
    w.shopB = await addShop(db, 'Shop B');
    w.ownerB = await addUser(db, 'owner', undefined, w.shopB);
    w.outB = (await fx.one<{ id: string }>(db, `select id from outlets where shop_id = $1 and is_default`, [w.shopB])).id;
  });
  return w;
}

export const bo = <T = any>(w: World, fn: string, p: Json, user = w.owner) => fx.push(w.db, user, fn, p) as unknown as Promise<T>;
export const rpc = <T = any>(w: World, user: string | null, sql: string, params: unknown[] = []) =>
  as(w.db, user, async (tx) => (await tx.query<{ r: T }>(`select ${sql} as r`, params)).rows[0]!.r);
export const rows = async <T = any>(w: World, sql: string, params: unknown[] = []) => (await w.db.query<T>(sql, params)).rows;
export const errorOf = (p: Promise<unknown>) => p.then((r) => `ANSWERED ${JSON.stringify(r)}`, (e: Error & { code?: string }) => `${e.code ?? ''} ${e.message}`);
export const report = (w: World, name: string | null, from: string | null, to: string | null, outlet: string | null = null, user: string | null = w.owner) =>
  rpc<any>(w, user, 'bo_report($1, $2::date, $3::date, $4::uuid)', [name, from, to, outlet]);

/** Seeded PRNG, so a failure replays. */
export function prng(seed: number) {
  let a = seed >>> 0;
  return (n: number) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) % n);
  };
}

export const myt = (iso: string) => new Date(Date.parse(iso) + 8 * 3600_000).toISOString().slice(0, 10);
export const round5 = (sen: number) => Math.round(sen / 5) * 5;

export interface MLine { id: string; variant: string; qty: number; net: number; sst: number; bp: number; cost: number; unitCost: number; grams: number; refunded: number }
export interface MSale { id: string; dev: string; outlet: string; at: string; d: string; method: string; lines: MLine[]; sc: number; scSst: number; rounding: number; total: number; voided: boolean; disc: number; receipt: string; scLeft: number; scSstLeft: number }
export interface MRefund { id: string; sale: MSale; at: string; d: string; isVoid: boolean; method: string; outlet: string; total: number; rounding: number; sc: number; scSst: number; lines: { l: MLine; qty: number; net: number; sst: number; cost: number }[] }
export interface Model { sales: MSale[]; refunds: MRefund[] }

/** Random sales, partial refunds and voids over a few Malaysian days at both outlets, pushed as the tablets would. */
export async function randomTrade(w: World, seed: number, nSales: number, opts: { onSale?: (a: Json, s: MSale) => void } = {}): Promise<Model> {
  const r = prng(seed);
  await w.db.query(`insert into categories (id, name) values ('c2', 'Drinks'), ('c3', 'Deli')`);
  await w.db.query(`insert into items (id, name, category_id) values ('i2', 'Coffee', 'c2'), ('i3', 'Ham', 'c3')`);
  await w.db.query(`insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen) values ('v2', 'COF', 'i2', 'c2', 'Cup', 800, 313)`);
  await w.db.query(`insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, sold_by) values ('v3', 'HAM', 'i3', 'c3', 'Sliced', 4990, 3111, 'kg')`);
  await w.db.query(`insert into settings (id, business_name, order_types, service_charge_bp, sst_enabled, sst_rate_bp, sst_on_service_charge)
    values ('settings', 'Kopi', '{takeaway,dine_in}', 1000, true, 600, true)`);
  const model: Model = { sales: [], refunds: [] };
  const days = ['2026-11-21', '2026-11-22', '2026-11-23'];
  const counters: Record<string, number> = { T1: 0, T2: 0 };
  const instant = () => {
    const day = days[r(3)]!;
    // UTC times that straddle the Malaysian midnight (16:00Z).
    const hhmm = ['02:00', '04:30', '09:15', '15:59', '16:00', '23:30'][r(6)]!;
    return `${day}T${hhmm}:00.000Z`;
  };
  for (let i = 0; i < nSales; i++) {
    const dev = r(2) ? 'T2' : 'T1';
    const user = dev === 'T1' ? w.t1 : w.t2;
    const id = `${dev}-s${i}`;
    const at = instant();
    const taxedSale = r(3) > 0;
    const lines: MLine[] = [];
    const nLines = 1 + r(3);
    const json: Json[] = [];
    let subtotal = 0, disc = 0;
    for (let j = 0; j < nLines; j++) {
      const variant = ['v1', 'v2', 'v3'][r(3)]!;
      const weighed = variant === 'v3';
      const grams = weighed ? 50 + r(1500) : 0;
      const qty = weighed ? 1 : 1 + r(4);
      const price = weighed ? Math.round((4990 * grams) / 1000) : variant === 'v1' ? 450 : 800;
      const unitCost = weighed ? Math.round((3111 * grams) / 1000) : variant === 'v1' ? 200 : 313;
      const gross = price * qty;
      const manual = r(5) === 0 ? r(Math.floor(gross / 2)) : 0;
      const net = gross - manual;
      const bp = taxedSale && variant !== 'v1' ? 600 : 0;
      const sst = Math.round((net * bp) / 10000);
      const lid = `${id}-l${j}`;
      subtotal += gross; disc += manual;
      lines.push({ id: lid, variant, qty, net, sst, bp, cost: unitCost * qty, unitCost, grams, refunded: 0 });
      json.push(fx.line(id, j, {
        id: lid, device_id: dev, variant_id: variant, item_name: variant === 'v1' ? 'Loaf' : variant === 'v2' ? 'Coffee' : 'Ham',
        variant_name: variant === 'v1' ? 'Whole' : variant === 'v2' ? 'Cup' : 'Sliced', qty, unit_price_sen: price, unit_cost_sen: unitCost,
        gross_sen: gross, manual_discount_sen: manual, manual_discount_reason: manual ? 'bruised' : null, net_sen: net, sst_rate_bp: bp, sst_sen: sst,
        ...(weighed ? { weight_g: grams, sold_by: 'kg', rate_sen: 4990 } : {}),
      }));
    }
    const dine = r(2) === 0;
    const netSum = lines.reduce((a, l) => a + l.net, 0);
    const sc = dine ? Math.round(netSum / 10) : 0;
    const scSst = dine && taxedSale ? Math.round((sc * 6) / 100) : 0;
    const sst = lines.reduce((a, l) => a + l.sst, 0) + scSst;
    const tbr = netSum + sst + sc;
    const method = r(2) ? 'cash' : 'card';
    const total = method === 'cash' ? round5(tbr) : tbr;
    const n = ++counters[dev]!;
    const receipt = `${dev}-${String(n).padStart(6, '0')}`;
    const a = fx.saleAction(id, {
      device_id: dev, shift_id: dev === 'T1' ? 'sh1' : 'sh2', receipt_no: receipt, created_at: at, payment_method: method,
      tendered_sen: method === 'cash' ? total : null, change_sen: method === 'cash' ? 0 : null, subtotal_sen: subtotal, manual_discount_sen: disc,
      manual_discount_reasons: disc ? ['bruised'] : [], sst_sen: sst, total_before_rounding_sen: tbr, rounding_adjustment_sen: total - tbr, total_sen: total,
      order_type: dine ? 'dine_in' : 'takeaway', service_charge_sen: sc, service_charge_sst_sen: scSst,
    });
    a.lines = json; a.movements = [];
    const s: MSale = { id, dev, outlet: dev === 'T1' ? w.A : w.B, at, d: myt(at), method, lines, sc, scSst, rounding: total - tbr, total, voided: false, disc, receipt, scLeft: sc, scSstLeft: scSst };
    opts.onSale?.(a, s);
    await fx.push(w.db, user, 'sync_push_sale', a);
    model.sales.push(s);
  }
  let k = 0;
  for (const s of model.sales) {
    const roll = r(10);
    if (roll < 2) await refundSale(w, model, s, `rv${k++}`, true, r);
    else if (roll < 6) {
      await refundSale(w, model, s, `rp${k++}`, false, r);
      if (r(3) === 0) await refundSale(w, model, s, `rq${k++}`, false, r);
    }
  }
  return model;
}

export async function refundSale(w: World, model: Model, s: MSale, id: string, isVoid: boolean, r: (n: number) => number, atOverride?: string): Promise<MRefund | null> {
  const open = s.lines.filter((l) => l.refunded < l.qty);
  if (!open.length) return null;
  const pick = isVoid
    ? open.map((l) => ({ l, qty: l.qty }))
    : open.filter((_, i) => i === 0 || r(2)).map((l) => ({ l, qty: l.grams ? 1 : 1 + r(l.qty - l.refunded) }));
  const lines = pick.map(({ l, qty }) => {
    const done = l.refunded;
    const share = (x: number) => Math.floor((x * (done + qty)) / l.qty) - Math.floor((x * done) / l.qty);
    return { l, qty, net: share(l.net), sst: share(l.sst), cost: l.unitCost * qty };
  });
  const all = s.lines.every((l) => l.refunded + (lines.find((x) => x.l === l)?.qty ?? 0) === l.qty);
  const sc = all ? s.scLeft : Math.min(s.scLeft, Math.round(s.sc / 3));
  const scSst = all ? s.scSstLeft : Math.min(s.scSstLeft, Math.round(s.scSst / 3));
  const tbr = lines.reduce((a, x) => a + x.net + x.sst, 0) + sc + scSst;
  const method = isVoid ? s.method : r(2) ? 'cash' : s.method;
  const taken = sum(model.refunds.filter((x) => x.sale === s), (x) => x.total);
  const total = isVoid || (all && s.method === 'cash' && method === 'cash') ? Math.max(0, s.total - taken) : method === 'cash' ? round5(tbr) : tbr;
  const at = atOverride ?? (r(2) ? new Date(Date.parse(s.at) + 60_000).toISOString() : `2026-11-2${4 + r(2)}T${r(2) ? '03:00' : '16:30'}:00.000Z`);
  const a = fx.refundAction(id, s.id, lines.map((x) => [x.l.id, x.qty] as [string, number]), {
    device_id: s.dev, shift_id: s.dev === 'T1' ? 'sh1' : 'sh2', method, is_void: isVoid, total_before_rounding_sen: tbr, rounding_adjustment_sen: total - tbr, total_sen: total,
    service_charge_sen: sc, service_charge_sst_sen: scSst, created_at: at,
  });
  a.refund_lines = lines.map((x) => ({ device_id: s.dev, sale_line_id: x.l.id, qty: x.qty, net_sen: x.net, sst_sen: x.sst, cost_sen: x.cost, restock: false }));
  a.movements = [];
  const signed = fx.approve(a, 'refund', 'own1', Date.now(), { shopId: DEFAULT_SHOP, deviceId: s.dev });
  (signed.approval_proof as Json).device_id = s.dev;
  await fx.push(w.db, s.dev === 'T1' ? w.t1 : w.t2, 'sync_push_refund', signed);
  for (const x of lines) x.l.refunded += x.qty;
  s.scLeft -= sc; s.scSstLeft -= scSst;
  if (isVoid) s.voided = true;
  const m: MRefund = { id, sale: s, at, d: myt(at), isVoid, method, outlet: s.outlet, total, rounding: total - tbr, sc, scSst, lines };
  model.refunds.push(m);
  return m;
}

export const sum = <T>(a: T[], f: (x: T) => number) => a.reduce((n, x) => n + f(x), 0);

/** The figures of a period and outlet, worked out from the model alone. */
export function expected(m: Model, from: string, to: string, outlet: string | null) {
  const sales = m.sales.filter((s) => s.d >= from && s.d <= to && (!outlet || s.outlet === outlet));
  const refunds = m.refunds.filter((s) => s.d >= from && s.d <= to && (!outlet || s.outlet === outlet));
  const done = sales.filter((s) => !s.voided);
  const real = refunds.filter((x) => !x.isVoid && !x.sale.voided);
  const net = sum(sales, (s) => s.total) - sum(refunds, (x) => x.total);
  const sstItems = sum(sales, (s) => sum(s.lines, (l) => l.sst)) - sum(refunds, (x) => sum(x.lines, (l) => l.sst));
  const sstSc = sum(sales, (s) => s.scSst) - sum(refunds, (x) => x.scSst);
  const sc = sum(sales, (s) => s.sc) - sum(refunds, (x) => x.sc);
  const rounding = sum(sales, (s) => s.rounding) - sum(refunds, (x) => x.rounding);
  const revenue = sum(sales, (s) => sum(s.lines, (l) => l.net)) - sum(refunds, (x) => sum(x.lines, (l) => l.net));
  const cost = sum(sales, (s) => sum(s.lines, (l) => l.cost)) - sum(refunds, (x) => sum(x.lines, (l) => l.cost));
  return {
    bills: done.length, billTotalSen: sum(done, (s) => s.total), voids: sales.length - done.length, refunds: real.length,
    refundedSen: sum(real, (x) => x.total), discountSen: sum(done, (s) => s.disc),
    netSen: net, sstSen: sstItems + sstSc, sstScSen: sstSc, serviceChargeSen: sc, roundingSen: rounding, revenueSen: revenue, costSen: cost, profitSen: revenue - cost,
  };
}
