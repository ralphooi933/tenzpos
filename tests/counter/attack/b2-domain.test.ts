import { describe, expect, it } from 'vitest';
import { freezeLines, priceCart, refundLineAmount, refundServiceCharge, type CartInput, type ManualDiscount, type PricingContext, type Promotion } from '../../../src/domain';
import { makeCampaign, makeCondition, makeCtx } from '../../fixtures/catalog';

/* Attack: the money rules under seeded random carts. */

/** mulberry32: the same numbers every run. */
function rng(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)]!;
  return { next, int, pick };
}
type R = ReturnType<typeof rng>;

const IDS = ['croissant', 'muffin', 'cake6', 'cake8', 'giftboxM', 'croissantClr'];
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

function world(r: R): { ctx: PricingContext; cart: CartInput } {
  const ctx = makeCtx({ sst: { enabled: r.next() < 0.8, rateBp: r.pick([600, 800, 1000]) } });
  for (const v of Object.values(ctx.variants)) v.priceSen = r.int(0, 12_000);
  ctx.variants.kg = { ...ctx.variants.muffin!, id: 'kg', itemId: 'kg', soldBy: 'kg', priceSen: r.int(1, 9_999) };
  if (r.next() < 0.4) ctx.nonSstItemIds = [r.pick(['croissant', 'muffin', 'cake', 'kg'])];
  if (r.next() < 0.5) ctx.serviceCharge = { rateBp: r.pick([500, 1000]), orderTypes: ['dine_in'], sstOnCharge: r.next() < 0.5 };
  const scope = { kind: 'items' as const, variantIds: [r.pick(IDS)], categoryIds: r.next() < 0.5 ? ['pastry'] : [] };
  const all: Array<() => Promotion> = [
    () => makeCondition('p1', { type: 'percent_off', bp: r.int(1, 10_000) }, scope, { optionalSettings: r.next() < 0.5 ? { capSen: r.int(1, 900) } : {} }),
    () => makeCondition('p2', { type: 'amount_off', sen: r.int(1, 5_000) }, scope, { optionalSettings: r.next() < 0.5 ? { maxSets: r.int(1, 3) } : {} }),
    () => makeCondition('p3', { type: 'bxgy_same', buyQty: r.int(1, 3), getQty: 1, reward: { type: 'free' } }, scope),
    () => makeCondition('p4', { type: 'bundle_price', qty: r.int(2, 4), sen: r.int(1, 9_000) }, scope),
    () => makeCondition('p5', { type: 'percent_off', bp: r.int(1, 10_000) }, { kind: 'cart' }),
    () => makeCondition('p6', { type: 'amount_off', sen: r.int(1, 9_000) }, { kind: 'cart' }),
  ];
  ctx.campaigns = [makeCampaign()];
  ctx.promotions = all.filter(() => r.next() < 0.4).map((f) => f());
  ctx.vouchers = [{ code: 'V', kind: r.pick([{ type: 'amount', sen: r.int(1, 20_000) }, { type: 'percent', bp: r.int(1, 10_000) }] as const), minSpendSen: 0, expiresAt: null, maxUses: 1, usedCount: 0, active: true }];
  const manual = (): ManualDiscount | null =>
    r.next() < 0.7 ? null : r.next() < 0.5 ? { kind: 'percent', bp: r.int(1, 10_000), reason: 'x' } : { kind: 'amount', sen: r.int(1, 15_000), reason: 'x' };
  const lines = Array.from({ length: r.int(1, 5) }, (_, i) => {
    const weighed = r.next() < 0.2;
    return {
      lineId: `L${i}`, variantId: weighed ? 'kg' : r.pick(IDS), qty: weighed ? 1 : r.int(1, 7), manualDiscount: manual(),
      ...(weighed ? { weightG: r.int(1, 5_000) } : {}),
      ...(r.next() < 0.3 ? { addons: [{ addonId: 'a', name: 'A', priceSen: r.int(0, 300) }] } : {}),
    };
  });
  return {
    ctx,
    cart: {
      lines, cartManualDiscount: manual(), voucherCode: r.next() < 0.3 ? 'V' : null, paymentMethod: r.pick(['cash', 'card']),
      orderType: r.pick(['takeaway', 'dine_in']),
    },
  };
}

describe('domain invariants (seeded random)', () => {
  it('a bill adds up: lines, discounts, service charge, SST and cash rounding', () => {
    for (let seed = 1; seed <= 1500; seed++) {
      const { ctx, cart } = world(rng(seed));
      const p = priceCart(cart, ctx);
      const at = `seed ${seed}`;
      expect(p.errors, at).toEqual([]);
      const net = sum(p.lines.map((l) => l.netSen));
      expect(p.subtotalSen, at).toBe(sum(p.lines.map((l) => l.grossSen)));
      expect(p.subtotalSen - p.promotionDiscountSen - p.voucherDiscountSen - p.manualDiscountSen, at).toBe(net);
      expect(p.sstSen, at).toBe(sum(p.lines.map((l) => l.sstSen)) + (p.serviceChargeSstSen ?? 0));
      expect(p.totalBeforeRoundingSen, at).toBe(net + (p.serviceChargeSen ?? 0) + p.sstSen);
      expect(p.totalSen, at).toBe(p.totalBeforeRoundingSen + p.roundingAdjustmentSen);
      for (const l of p.lines) {
        expect(l.netSen, at).toBeGreaterThanOrEqual(0);
        expect(l.grossSen - l.promotionDiscountSen - l.manualDiscountSen - l.cartDiscountSen, at).toBe(l.netSen);
      }
      if (cart.paymentMethod === 'cash') {
        expect(p.totalSen % 5, at).toBe(0);
        expect(Math.abs(p.roundingAdjustmentSen), at).toBeLessThanOrEqual(2);
      } else expect(p.roundingAdjustmentSen, at).toBe(0);
    }
  });

  it('refunds unit by unit in any order give back exactly the net, SST and service charge', () => {
    for (let seed = 1; seed <= 600; seed++) {
      const r = rng(seed);
      const { ctx, cart } = world(r);
      const p = priceCart(cart, ctx);
      const units = p.lines.flatMap((l) => Array.from({ length: l.qty }, () => l.lineId)).sort(() => r.next() - 0.5);
      const before: Record<string, number> = {};
      const sale = p.lines.map((l) => ({ id: l.lineId, qty: l.qty, netSen: l.netSen }));
      let back = 0;
      for (const id of units) {
        const l = p.lines.find((x) => x.lineId === id)!;
        const a = refundLineAmount(l, before[id] ?? 0, 1);
        const c = refundServiceCharge(sale, p.serviceChargeSen ?? 0, p.serviceChargeSstSen ?? 0, before, [{ id, qty: 1 }]);
        for (const n of [a.netSen, a.sstSen, c.chargeSen, c.sstSen]) expect(n, `seed ${seed}`).toBeGreaterThanOrEqual(0);
        back += a.netSen + a.sstSen + c.chargeSen + c.sstSen;
        before[id] = (before[id] ?? 0) + 1;
      }
      expect(back, `seed ${seed}`).toBe(p.totalBeforeRoundingSen);
    }
  });

  it('a pre-order frozen today costs the same after the catalog prices and promotions change', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const { ctx, cart } = world(rng(seed));
      const c: CartInput = {
        ...cart, voucherCode: null, cartManualDiscount: null, paymentMethod: 'card', orderType: 'takeaway',
        lines: cart.lines.filter((l) => l.weightG === undefined).map((l) => ({ ...l, manualDiscount: null })),
      };
      const first = priceCart(c, ctx);
      const f = freezeLines(first);
      const later = { ...ctx, promotions: [], variants: Object.fromEntries(Object.entries(ctx.variants).map(([k, v]) => [k, { ...v, priceSen: v.priceSen + 777 }])) };
      const second = priceCart({ ...c, lines: c.lines.map((l, i) => ({ ...l, frozen: f[i]! })) }, later);
      expect(second.totalSen, `seed ${seed}`).toBe(first.totalSen);
    }
  });
});
