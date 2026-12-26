import { describe, expect, it } from 'vitest';
import { priceCart, refundLineAmount, type PricingContext } from '../../../src/domain';
import { orderCart } from '../../../src/counter/services/tableOrders';
import { refundChargeFor, refundTotalsFor } from '../../../src/counter/services/refunds';
import { toCamel } from '../../../src/counter/sync/mapping';
import { bo, body, dev, errorOf, place, randomUUID, rows, rpc, saleAction, world, type Json } from './s5-kit';
import { movement, refundAction } from '../fixtures';

const w = world();
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return (n: number) => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s % n; };
}
const PRICES: Record<string, number> = { v1: 450, v2: 800 };
interface Cfg { sst: boolean; sstBp: number; scBp: number; sstOnSc: boolean; p1: number; p2: number; addon: number; taxed1: boolean }
const config = (r: (n: number) => number): Cfg => ({
  sst: r(4) !== 0, sstBp: [600, 800, 1000, 1, 9999, 500][r(6)]!, scBp: [0, 1000, 500, 1, 1250, 10000][r(6)]!, sstOnSc: r(2) === 0,
  p1: 1 + r(2000), p2: 1 + r(3000), addon: r(400), taxed1: r(3) !== 0,
});
async function apply(c: Cfg) {
  await w.db.query(`update settings set sst_enabled = $1, sst_rate_bp = $2, service_charge_bp = $3, sst_on_service_charge = $4`, [c.sst, c.sstBp, c.scBp, c.sstOnSc]);
  await w.db.query(`update variants set price_sen = case id when 'v1' then $1::int else $2::int end where id in ('v1','v2')`, [c.p1, c.p2]);
  await w.db.query(`update item_addons set price_sen = $1 where id = 'ad1'`, [c.addon]);
  await w.db.query(`update items set sst_applicable = $1 where id = 'i1'`, [c.taxed1]);
}
const ctxOf = (c: Cfg): PricingContext => ({
  variants: {
    v1: { id: 'v1', itemId: 'i1', categoryId: 'c1', priceSen: c.p1, costSen: 1 } as any,
    v2: { id: 'v2', itemId: 'i2', categoryId: 'c2', priceSen: c.p2, costSen: 1 } as any,
  },
  promotions: [], vouchers: [], now: new Date(), sst: { enabled: c.sst, rateBp: c.sstBp }, orderTypes: ['takeaway', 'dine_in'],
  serviceCharge: { rateBp: c.scBp, orderTypes: ['dine_in'], sstOnCharge: c.sstOnSc },
  nonSstItemIds: c.taxed1 ? [] : ['i1'],
});

describe('g4 money', () => {
  it('g4-01 by hand: 2 x 4.50 + 8.00 with oat milk 1.50, service 10%, SST 6% on the charge too', async () => {
    await apply({ sst: true, sstBp: 600, scBp: 1000, sstOnSc: true, p1: 450, p2: 800, addon: 150, taxed1: true });
    const r = await place(w, body(w, {}, [{ variant_id: 'v1', qty: 2 }, { variant_id: 'v2', qty: 1, addons: ['ad1'] }]));
    // lines 900 + 950 = 1850; charge 185; SST 54 + 57 + 11 (11.1) = 122; total 2157
    expect(r.order).toMatchObject({ subtotalSen: 1850, serviceChargeSen: 185, sstSen: 122, totalSen: 2157 });
    const p = priceCart({ lines: [{ lineId: 'a', variantId: 'v1', qty: 2, manualDiscount: null }, { lineId: 'b', variantId: 'v2', qty: 1, manualDiscount: null, addons: [{ addonId: 'ad1', name: 'Oat', priceSen: 150 }] }],
      cartManualDiscount: null, voucherCode: null, paymentMethod: 'cash', orderType: 'dine_in' },
    ctxOf({ sst: true, sstBp: 600, scBp: 1000, sstOnSc: true, p1: 450, p2: 800, addon: 150, taxed1: true }));
    expect([p.totalBeforeRoundingSen, p.totalSen, p.roundingAdjustmentSen]).toEqual([2157, 2155, -2]);
  });

  it('g4-02 QR totals equal the tablet\'s for the same lines, before and after accepting (120 random carts)', async () => {
    const r = rng(11);
    const bad: string[] = [];
    for (let i = 0; i < 120; i++) {
      const c = config(r);
      await apply(c);
      await w.db.query('delete from qr_attempts');
      const lines = Array.from({ length: 1 + r(5) }, () => (r(2) ? { variant_id: 'v1', qty: 1 + r(10) } : { variant_id: 'v2', qty: 1 + r(10), addons: r(2) ? ['ad1'] : [] }));
      const table = i % 3;
      const q = await place(w, body(w, { token: w.tokens[table]! }, lines));
      if (!q.ok) { bad.push(`${i} ${q.error}`); continue; }
      const id = (await rows(w, `select id from qr_orders where status = 'pending'`))[0].id;
      await dev(w, 'qr_decide', { id, accept: true, staff_id: 'stf1' });
      const f = await rpc<any>(w, w.t1, 'sync_floor()');
      const o = f.orders.find((x: any) => x.lines.some((l: any) => l.id.startsWith(`qr-${id}-`)));
      const c2 = toCamel(o) as any;
      const mine = o.lines.filter((l: any) => l.id.startsWith(`qr-${id}-`));
      const local = { ...c2, lines: o.lines.map((l: any) => toCamel(l)), voids: [], paid: {} };
      const p = priceCart({ ...orderCart(local, mine.map((l: any) => ({ lineId: l.id, qty: l.qty }))), paymentMethod: 'card' }, ctxOf(c));
      if (p.errors.length || p.totalSen !== q.order.totalSen) bad.push(`${i} ${JSON.stringify(c)} ${JSON.stringify(lines)} qr ${q.order.totalSen} tablet ${p.totalSen} ${JSON.stringify(p.errors)}`);
      // Pay it off so the next cart starts clean.
      await w.db.query(`update open_orders set status = 'closed'`);
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });

  it('g4-03 40 random sales refunded unit by unit: charge, SST and cash add back exactly, unflagged', async () => {
    const r = rng(5);
    const problems: string[] = [];
    for (let i = 0; i < 40; i++) {
      const c = config(r);
      if (c.scBp === 0) c.scBp = 1000;
      await apply(c);
      const n = 2 + r(3);
      const sid = `s${i}`;
      const cart = Array.from({ length: n }, (_, k) => ({ lineId: `x${k}`, variantId: r(2) ? 'v1' : 'v2', qty: 1 + r(3), manualDiscount: null }));
      const p = priceCart({ lines: cart, cartManualDiscount: i % 2 ? { kind: 'percent', bp: 1 + r(9000), reason: 'x' } : null, voucherCode: null, paymentMethod: 'cash', orderType: 'dine_in' }, ctxOf(c));
      expect(p.errors).toEqual([]);
      const md = p.lines.reduce((s2, l) => s2 + l.cartDiscountSen, 0);
      const sc = p.serviceChargeSen ?? 0;
      const scs = p.serviceChargeSstSen ?? 0;
      const a = saleAction(sid, {
        subtotal_sen: p.lines.reduce((s, l) => s + l.grossSen, 0), manual_discount_sen: md, manual_discount_reasons: md ? ['x'] : [], sst_sen: p.sstSen, order_type: 'dine_in', service_charge_sen: sc, service_charge_sst_sen: scs,
        total_before_rounding_sen: p.totalBeforeRoundingSen, rounding_adjustment_sen: p.roundingAdjustmentSen, total_sen: p.totalSen,
        tendered_sen: p.totalSen, change_sen: 0,
      });
      a.lines = p.lines.map((l, k) => ({ id: `${sid}-l${k}`, device_id: 'T1', sale_id: sid, line_index: k, item_name: 'x', variant_name: 'y', manual_discount_reason: null, line_id: l.lineId,
        variant_id: l.variantId, qty: l.qty, unit_price_sen: l.unitPriceSen, unit_cost_sen: 1, gross_sen: l.grossSen, promotion_id: null, promotion_discount_sen: 0,
        manual_discount_sen: 0, cart_discount_sen: l.cartDiscountSen, net_sen: l.netSen, sst_rate_bp: l.sstRateBp, sst_sen: l.sstSen }));
      a.movements = p.lines.map((l, k) => movement(`${sid}-m${k}`, { ref_id: sid, variant_id: l.variantId, qty: -l.qty, unit_cost_sen: 1 }));
      const { approve: ap } = await import('../fixtures');
      await dev(w, 'sync_push_sale', md ? ap(a, 'sale', 'own1') : a);
      const saleLines = p.lines.map((l, k) => ({ id: `${sid}-l${k}`, qty: l.qty, netSen: l.netSen, sstSen: l.sstSen, lineIndex: k }));
      const units: string[] = saleLines.flatMap((l) => Array(l.qty).fill(l.id));
      const sale = { paymentMethod: 'cash', summary: { totalSen: p.totalSen, serviceChargeSen: sc, serviceChargeSstSen: scs } } as any;
      const prior: any[] = [];
      let k = 0;
      while (units.length) {
        const picks = new Map<string, number>();
        for (let t = 1 + r(Math.min(3, units.length)); t > 0; t--) {
          const id = units.splice(r(units.length), 1)[0]!;
          picks.set(id, (picks.get(id) ?? 0) + 1);
        }
        const done = (id: string) => prior.reduce((s, x) => s + x.lines.filter((l: any) => l.saleLineId === id).reduce((a2: number, l: any) => a2 + l.qty, 0), 0);
        const lines = [...picks].map(([id, qty]) => ({ saleLineId: id, qty, ...refundLineAmount(saleLines.find((l) => l.id === id)! as any, done(id), qty) }));
        const charge = refundChargeFor(sale, saleLines as any, prior, lines);
        const tot = refundTotalsFor(sale, prior, [...lines, { netSen: charge.chargeSen, sstSen: charge.sstSen }], 'cash', units.length === 0, { method: true, sale: true });
        const rid = `r${i}-${k++}`;
        const ra = refundAction(rid, sid, lines.map((l) => [l.saleLineId, l.qty] as [string, number]), {});
        // Rebuild with the real amounts, then approve again.
        const { approve } = await import('../fixtures');
        delete (ra as Json).approval_proof;
        Object.assign(ra.refund as Json, { total_before_rounding_sen: tot.totalBeforeRoundingSen, rounding_adjustment_sen: tot.roundingAdjustmentSen, total_sen: tot.totalSen,
          service_charge_sen: charge.chargeSen, service_charge_sst_sen: charge.sstSen });
        ra.refund_lines = lines.map((l) => ({ device_id: 'T1', sale_line_id: l.saleLineId, qty: l.qty, net_sen: l.netSen, sst_sen: l.sstSen, cost_sen: l.qty, restock: true }));
        ra.movements = lines.map((l, m) => movement(`${rid}-m${m}`, { type: 'refund_return', qty: l.qty, ref_id: rid, reason: l.saleLineId,
          variant_id: p.lines[Number(l.saleLineId.split('-l')[1])]!.variantId, unit_cost_sen: 1 }));
        const got = await errorOf(dev(w, 'sync_push_refund', approve(ra, 'refund', 'own1')));
        if (!got.startsWith('ANSWERED')) { problems.push(`sale ${i} refund ${k}: ${got} total ${tot.totalSen}`); break; }
        prior.push({ totalSen: tot.totalSen, lines });
      }
      const s = (await rows(w, `select coalesce(sum(total_sen),0)::int t, coalesce(sum(service_charge_sen),0)::int c, coalesce(sum(service_charge_sst_sen),0)::int s from refunds where sale_id = $1`, [sid]))[0];
      if (s.t !== p.totalSen || s.c !== sc || s.s !== scs) problems.push(`sale ${i} ${JSON.stringify(c)} back ${JSON.stringify(s)} of ${p.totalSen}/${sc}/${scs}`);
    }
    const flags = await rows(w, `select detail from owner_flags where detail::text like '%refund%' or detail::text like '%service_charge%'`);
    expect(problems.slice(0, 5)).toEqual([]);
    expect(flags).toEqual([]);
    const sum = await rpc<any>(w, w.owner, `bo_sales_summary('2026-01-01', '2027-01-01')`);
    console.log('SUMMARY after refunding everything', JSON.stringify(sum).slice(0, 600));
  });

  it('g4-04 a refund claiming more service charge than the sale took is refused', async () => {
    const a = saleAction('s1', { sst_sen: 0, service_charge_sen: 90, total_before_rounding_sen: 990, total_sen: 990, change_sen: 10 });
    await dev(w, 'sync_push_sale', a);
    const ra = refundAction('r1', 's1', [['s1-l0', 1]]);
    delete (ra as Json).approval_proof;
    Object.assign(ra.refund as Json, { service_charge_sen: 91, total_before_rounding_sen: 541, total_sen: 540, rounding_adjustment_sen: -1 });
    const { approve } = await import('../fixtures');
    expect(await errorOf(dev(w, 'sync_push_refund', approve(ra, 'refund', 'own1')))).toMatch(/over-refund/);
  });

  it('g4-05 how far a bill split line by line can drift from the whole bill', async () => {
    const r = rng(9);
    let worst = 0;
    for (let i = 0; i < 2000; i++) {
      const c = config(r);
      const ctx = ctxOf(c);
      const lines = Array.from({ length: 2 + r(4) }, (_, k) => ({ lineId: `x${k}`, variantId: r(2) ? 'v1' : 'v2', qty: 1, manualDiscount: null }));
      const price = (ls: typeof lines) => priceCart({ lines: ls, cartManualDiscount: null, voucherCode: null, paymentMethod: 'card', orderType: 'dine_in' }, ctx).totalSen;
      const diff = lines.reduce((s, l) => s + price([l]), 0) - price(lines);
      expect(Math.abs(diff)).toBeLessThanOrEqual(lines.length);
      worst = Math.max(worst, Math.abs(diff));
    }
    console.log('SPLIT DRIFT worst sen (card)', worst);
  });
});
void bo; void randomUUID;
