import { describe, expect, it } from 'vitest';
import {
  LEGACY_PAYMENT_TYPES,
  
  activePaymentTypes,
  legacyKindOf,
  legacyNameOf,
  paymentTypeProblem,
  priceCart,
  type CartInput,
  type PaymentType,
} from '../../src/domain';
import { makeCtx } from '../fixtures/catalog';

const cart = (over: Partial<CartInput>): CartInput => ({
  lines: [{ lineId: 'L1', variantId: 'croissant', qty: 1, manualDiscount: null }],
  cartManualDiscount: null,
  voucherCode: null,
  paymentMethod: null,
  ...over,
});

describe('payment types', () => {
  it('the four legacy types keep their old ids', () => {
    expect(LEGACY_PAYMENT_TYPES.map((t) => t.id)).toEqual(['cash', 'duitnow', 'tng', 'card']);
    expect(LEGACY_PAYMENT_TYPES.map((t) => t.name)).toEqual(['Cash', 'DuitNow', "Touch 'n Go", 'Card']);
    expect(LEGACY_PAYMENT_TYPES.find((t) => t.id === 'cash')!.opensDrawer).toBe(true);
  });
  it('a record with only an id keeps its old meaning', () => {
    expect(legacyKindOf('cash')).toBe('cash');
    expect(legacyKindOf('tng')).toBe('ewallet');
    expect(legacyKindOf('card')).toBe('card');
    expect(legacyKindOf('anything-else')).toBe('other');
    expect(legacyNameOf('duitnow')).toBe('DuitNow QR');
    expect(legacyNameOf('grabpay')).toBe('grabpay');
  });
  it('lists active types by sort order', () => {
    const t = (id: string, sortOrder: number, active = true): PaymentType => ({
      id, name: id, kind: 'other', opensDrawer: false, needsReference: false, active, sortOrder,
    });
    expect(activePaymentTypes([t('c', 3), t('a', 1), t('off', 0, false), t('b', 2)]).map((x) => x.id)).toEqual(['a', 'b', 'c']);
  });
  it('validates a type', () => {
    const ok = { name: 'Grab', kind: 'ewallet' as const, sortOrder: 5 };
    expect(paymentTypeProblem(ok, [])).toBeNull();
    expect(paymentTypeProblem({ ...ok, name: '  ' }, [])).toMatch(/required/);
    expect(paymentTypeProblem({ ...ok, name: 'x'.repeat(31) }, [])).toMatch(/30/);
    expect(paymentTypeProblem({ ...ok, kind: 'crypto' as never }, [])).toMatch(/kind/);
    expect(paymentTypeProblem({ ...ok, sortOrder: 1.5 }, [])).toMatch(/whole/);
    expect(paymentTypeProblem(ok, [{ name: 'grab' }])).toMatch(/Another/);
    // Runs of spaces count as one.
    expect(paymentTypeProblem({ ...ok, name: 'Bank   Transfer' }, [{ name: 'bank transfer' }])).toMatch(/Another/);
    expect(paymentTypeProblem({ ...ok, name: 'Bank Transfer' }, [{ name: ' Bank \t Transfer ' }])).toMatch(/Another/);
  });
});

describe('cash rounding follows the kind', () => {
  // croissant is RM 4.50: no 5-sen rounding needed, so use a cart that sums to a non-multiple of 5
  const ctx = makeCtx({ sst: { enabled: true, rateBp: 600 } });
  it('a cash kind rounds, whatever its id', () => {
    const r = priceCart(cart({ paymentMethod: 'cash-usd', paymentKind: 'cash' }), ctx);
    expect(r.totalBeforeRoundingSen).toBe(477);
    expect(r.totalSen % 5).toBe(0);
    expect(r.roundingAdjustmentSen).toBe(r.totalSen - 477);
  });
  it('a non-cash kind never rounds, even with the id "cash"', () => {
    const r = priceCart(cart({ paymentMethod: 'cash', paymentKind: 'card' }), ctx);
    expect(r.totalSen).toBe(477);
    expect(r.roundingAdjustmentSen).toBe(0);
  });
  it('with no kind given the old rule holds: id cash rounds, any other id does not', () => {
    expect(priceCart(cart({ paymentMethod: 'cash' }), ctx).totalSen % 5).toBe(0);
    expect(priceCart(cart({ paymentMethod: 'tng' }), ctx).totalSen).toBe(477);
    expect(priceCart(cart({ paymentMethod: null }), ctx).totalSen).toBe(477);
  });
  it('store credit, which the members build adds, does not round', () => {
    expect(priceCart(cart({ paymentMethod: 'store-credit', paymentKind: 'store_credit' }), ctx).totalSen).toBe(477);
  });
});
