import { describe, expect, it } from 'vitest';
import {
  formatQueueNo,
  priceCart,
  refundServiceCharge,
  serviceChargeFor,
  type CartInput,
  type PricingContext,
  type ServiceChargeConfig,
  type Variant,
} from '../../src/domain';

const cfg: ServiceChargeConfig = { rateBp: 1000, orderTypes: ['dine_in'], sstOnCharge: false };

const variant = (id: string, priceSen: number): Variant => ({
  id,
  itemId: `i-${id}`,
  categoryId: 'c',
  priceSen,
  costSen: 0,
  isClearance: false,
}) as Variant;

const ctx = (over: Partial<PricingContext> = {}): PricingContext => ({
  variants: { a: variant('a', 1005), b: variant('b', 333) },
  promotions: [],
  vouchers: [],
  now: new Date('2026-12-22T04:00:00Z'),
  sst: { enabled: true, rateBp: 600 },
  serviceCharge: cfg,
  ...over,
});

const cart = (over: Partial<CartInput> = {}): CartInput => ({
  lines: [
    { lineId: '1', variantId: 'a', qty: 1, manualDiscount: null },
    { lineId: '2', variantId: 'b', qty: 3, manualDiscount: null },
  ],
  cartManualDiscount: null,
  voucherCode: null,
  paymentMethod: 'cash',
  orderType: 'dine_in',
  ...over,
});

describe('serviceChargeFor', () => {
  it('rounds once per bill, half up, only for the chosen order types', () => {
    expect(serviceChargeFor(1005, 'dine_in', cfg, 600)).toEqual({ chargeSen: 101, sstSen: 0 });
    expect(serviceChargeFor(1004, 'dine_in', cfg, 600)).toEqual({ chargeSen: 100, sstSen: 0 });
    expect(serviceChargeFor(1005, 'takeaway', cfg, 600)).toEqual({ chargeSen: 0, sstSen: 0 });
    expect(serviceChargeFor(1005, 'dine_in', undefined, 600)).toEqual({ chargeSen: 0, sstSen: 0 });
    expect(serviceChargeFor(1005, 'dine_in', { ...cfg, sstOnCharge: true }, 600)).toEqual({ chargeSen: 101, sstSen: 6 });
  });
});

describe('priceCart with a service charge', () => {
  it('charges the net after discounts, adds it to the total and rounds cash after it', () => {
    const p = priceCart(cart({ cartManualDiscount: { kind: 'amount', sen: 4, reason: 'x' } }), ctx());
    // net 1005 + 999 - 4 = 2000; charge 200; SST on the lines only
    const sst = p.lines.reduce((s, l) => s + l.sstSen, 0);
    expect(p.serviceChargeSen).toBe(200);
    expect(p.serviceChargeSstSen).toBe(0);
    expect(p.sstSen).toBe(sst);
    expect(p.totalBeforeRoundingSen).toBe(2000 + sst + 200);
    expect(p.totalSen).toBe(p.totalBeforeRoundingSen + p.roundingAdjustmentSen);
    expect(p.totalSen % 5).toBe(0);
  });

  it('includes SST on the charge in sstSen when the shop says so', () => {
    const p = priceCart(cart(), ctx({ serviceCharge: { ...cfg, sstOnCharge: true } }));
    const lineSst = p.lines.reduce((s, l) => s + l.sstSen, 0);
    expect(p.serviceChargeSen).toBe(200);
    expect(p.serviceChargeSstSen).toBe(12);
    expect(p.sstSen).toBe(lineSst + 12);
    expect(p.totalBeforeRoundingSen).toBe(2004 + p.sstSen + 200);
  });

  it('adds nothing for takeaway, with SST off the charge has no SST', () => {
    const t = priceCart(cart({ orderType: 'takeaway' }), ctx());
    expect(t.serviceChargeSen).toBeUndefined();
    const off = priceCart(cart(), ctx({ sst: { enabled: false, rateBp: 600 }, serviceCharge: { ...cfg, sstOnCharge: true } }));
    expect(off.serviceChargeSstSen).toBe(0);
  });
});

describe('refundServiceCharge', () => {
  const lines = [
    { id: 'l1', qty: 1, netSen: 1005 },
    { id: 'l2', qty: 3, netSen: 999 },
  ];

  it('a full refund returns the whole charge', () => {
    expect(refundServiceCharge(lines, 201, 12, {}, [{ id: 'l1', qty: 1 }, { id: 'l2', qty: 3 }])).toEqual({ chargeSen: 201, sstSen: 12 });
  });

  it('partial refunds add up exactly in any order', () => {
    for (const order of [['l1', 'l2', 'l2', 'l2'], ['l2', 'l2', 'l1', 'l2'], ['l2', 'l2', 'l2', 'l1']]) {
      const done: Record<string, number> = {};
      let charge = 0;
      let sst = 0;
      for (const id of order) {
        const r = refundServiceCharge(lines, 201, 13, done, [{ id, qty: 1 }]);
        charge += r.chargeSen;
        sst += r.sstSen;
        done[id] = (done[id] ?? 0) + 1;
      }
      expect([charge, sst]).toEqual([201, 13]);
    }
  });

  it('no charge, nothing back', () => {
    expect(refundServiceCharge(lines, 0, 0, {}, [{ id: 'l1', qty: 1 }])).toEqual({ chargeSen: 0, sstSen: 0 });
  });
});

describe('formatQueueNo', () => {
  it('carries the tablet prefix and at least three digits', () => {
    expect(formatQueueNo('A', 12)).toBe('A-012');
    expect(formatQueueNo('T1', 1234)).toBe('T1-1234');
  });
});
