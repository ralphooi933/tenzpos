import { describe, it, expect } from 'vitest';
import { evaluateVoucher, normalizeVoucherCode, validateVoucher } from '../../src/domain/vouchers';
import type { Voucher } from '../../src/domain/types';
import { variants } from '../fixtures/catalog';

const now = new Date('2026-11-20T04:00:00Z');

function voucher(over: Partial<Voucher> = {}): Voucher {
  return {
    code: 'RM5OFF',
    kind: { type: 'amount', sen: 500 },
    minSpendSen: 0,
    expiresAt: null,
    maxUses: 10,
    usedCount: 0,
    active: true,
    ...over,
  };
}

const run = (vs: Voucher[], base = 5400, cart: string[] = [], code = 'RM5OFF') =>
  evaluateVoucher(code, vs, now, base, cart, variants);

describe('normalizeVoucherCode', () => {
  it('trims and upper-cases', () => {
    expect(normalizeVoucherCode('  rm5off ')).toBe('RM5OFF');
  });
});

describe('evaluateVoucher errors', () => {
  it('VOUCHER_NOT_FOUND', () => {
    expect(run([], 5400, [], 'NOPE')).toEqual({ ok: false, code: 'VOUCHER_NOT_FOUND' });
  });
  it('VOUCHER_INACTIVE', () => {
    expect(run([voucher({ active: false })])).toEqual({ ok: false, code: 'VOUCHER_INACTIVE' });
  });
  it('VOUCHER_EXPIRED', () => {
    expect(run([voucher({ expiresAt: '2026-11-19T00:00:00Z' })])).toEqual({ ok: false, code: 'VOUCHER_EXPIRED' });
  });
  it('expiry exactly at now is expired', () => {
    expect(run([voucher({ expiresAt: '2026-11-20T04:00:00Z' })])).toEqual({ ok: false, code: 'VOUCHER_EXPIRED' });
  });
  it('one ms before expiry is still valid', () => {
    expect(run([voucher({ expiresAt: '2026-11-20T04:00:00.001Z' })]).ok).toBe(true);
  });
  it('unparseable expiresAt fails closed as expired', () => {
    expect(run([voucher({ expiresAt: 'garbage' })])).toEqual({ ok: false, code: 'VOUCHER_EXPIRED' });
  });
  it('VOUCHER_USED_UP', () => {
    expect(run([voucher({ usedCount: 10 })])).toEqual({ ok: false, code: 'VOUCHER_USED_UP' });
  });
  it('VOUCHER_MIN_SPEND carries the minimum spend', () => {
    expect(run([voucher({ minSpendSen: 6000 })])).toEqual({ ok: false, code: 'VOUCHER_MIN_SPEND', minSpendSen: 6000 });
  });
  it('date-only expiresAt (no offset) fails closed as expired', () => {
    expect(run([voucher({ expiresAt: '2026-12-31' })])).toEqual({ ok: false, code: 'VOUCHER_EXPIRED' });
  });
  it('expiresAt with an explicit +08:00 offset works', () => {
    expect(run([voucher({ expiresAt: '2026-12-31T23:59:59+08:00' })]).ok).toBe(true);
    // 2026-11-20T12:00+08:00 is exactly now (04:00Z), so it is expired.
    expect(run([voucher({ expiresAt: '2026-11-20T12:00:00+08:00' })])).toEqual({ ok: false, code: 'VOUCHER_EXPIRED' });
  });
  it('VOUCHER_INVALID for bp 20000', () => {
    expect(run([voucher({ kind: { type: 'percent', bp: 20000 } })])).toEqual({ ok: false, code: 'VOUCHER_INVALID' });
  });
  it('VOUCHER_INVALID for negative sen', () => {
    expect(run([voucher({ kind: { type: 'amount', sen: -100 } })])).toEqual({ ok: false, code: 'VOUCHER_INVALID' });
  });
  it('VOUCHER_INVALID for NaN bp', () => {
    expect(run([voucher({ kind: { type: 'percent', bp: NaN } })])).toEqual({ ok: false, code: 'VOUCHER_INVALID' });
  });
  it('VOUCHER_INVALID is checked straight after not-found, before inactive', () => {
    const v = voucher({ active: false, kind: { type: 'percent', bp: 0 } });
    expect(run([v])).toEqual({ ok: false, code: 'VOUCHER_INVALID' });
  });
  it('min spend exactly met is ok', () => {
    expect(run([voucher({ minSpendSen: 5400 })]).ok).toBe(true);
  });
  it('VOUCHER_ITEM_NOT_IN_CART', () => {
    const v = voucher({ kind: { type: 'free_item', variantId: 'croissant' } });
    expect(run([v], 5400, ['muffin'])).toEqual({ ok: false, code: 'VOUCHER_ITEM_NOT_IN_CART' });
  });
  it('free item missing from variants map is VOUCHER_ITEM_NOT_IN_CART', () => {
    const v = voucher({ kind: { type: 'free_item', variantId: 'ghost' } });
    expect(run([v], 5400, ['ghost'])).toEqual({ ok: false, code: 'VOUCHER_ITEM_NOT_IN_CART' });
  });
  it('inactive wins over expired', () => {
    const v = voucher({ active: false, expiresAt: '2026-11-19T00:00:00Z' });
    expect(run([v])).toEqual({ ok: false, code: 'VOUCHER_INACTIVE' });
  });
});

describe('evaluateVoucher discounts', () => {
  it('matches code case-insensitively and trimmed', () => {
    expect(run([voucher()], 5400, [], ' rm5off ')).toEqual({ ok: true, discountSen: 500, freeVariantId: null });
  });
  it('matches when stored code is lowercase/padded', () => {
    expect(run([voucher({ code: ' rm5off ' })])).toEqual({ ok: true, discountSen: 500, freeVariantId: null });
  });
  it('amount RM5 on 5400 gives 500', () => {
    expect(run([voucher()])).toEqual({ ok: true, discountSen: 500, freeVariantId: null });
  });
  it('amount RM100 on 450 is capped at 450', () => {
    const v = voucher({ kind: { type: 'amount', sen: 10000 } });
    expect(run([v], 450)).toEqual({ ok: true, discountSen: 450, freeVariantId: null });
  });
  it('10% on 5400 gives 540', () => {
    const v = voucher({ kind: { type: 'percent', bp: 1000 } });
    expect(run([v])).toEqual({ ok: true, discountSen: 540, freeVariantId: null });
  });
  it('free croissant with croissant in cart gives 450', () => {
    const v = voucher({ kind: { type: 'free_item', variantId: 'croissant' } });
    expect(run([v], 5400, ['croissant'])).toEqual({ ok: true, discountSen: 450, freeVariantId: 'croissant' });
  });
  it('free item discount is capped at base', () => {
    const v = voucher({ kind: { type: 'free_item', variantId: 'giftboxM' } });
    expect(run([v], 300, ['giftboxM'])).toEqual({ ok: true, discountSen: 300, freeVariantId: 'giftboxM' });
  });
  it('100% voucher equals base (capped at base)', () => {
    const v = voucher({ kind: { type: 'percent', bp: 10000 } });
    expect(run([v], 777)).toEqual({ ok: true, discountSen: 777, freeVariantId: null });
  });
  it('any voucher on a base of 0 gives 0', () => {
    expect(run([voucher({ kind: { type: 'percent', bp: 5000 } })], 0)).toEqual({ ok: true, discountSen: 0, freeVariantId: null });
    expect(run([voucher()], 0)).toEqual({ ok: true, discountSen: 0, freeVariantId: null });
  });
});

describe('validateVoucher', () => {
  it('accepts valid vouchers of each kind', () => {
    expect(validateVoucher(voucher())).toEqual([]);
    expect(validateVoucher(voucher({ kind: { type: 'amount', sen: 0 } }))).toEqual([]);
    expect(validateVoucher(voucher({ kind: { type: 'percent', bp: 1 } }))).toEqual([]);
    expect(validateVoucher(voucher({ kind: { type: 'percent', bp: 10000 } }))).toEqual([]);
    expect(validateVoucher(voucher({ kind: { type: 'free_item', variantId: 'croissant' } }))).toEqual([]);
    expect(validateVoucher(voucher({ maxUses: 1, usedCount: 0, minSpendSen: 0 }))).toEqual([]);
  });
  const invalid: Array<[string, Partial<Voucher>]> = [
    ['sen negative', { kind: { type: 'amount', sen: -1 } }],
    ['sen fractional', { kind: { type: 'amount', sen: 1.5 } }],
    ['sen NaN', { kind: { type: 'amount', sen: NaN } }],
    ['bp 0', { kind: { type: 'percent', bp: 0 } }],
    ['bp 10001', { kind: { type: 'percent', bp: 10001 } }],
    ['bp fractional', { kind: { type: 'percent', bp: 10.5 } }],
    ['bp NaN', { kind: { type: 'percent', bp: NaN } }],
    ['minSpend negative', { minSpendSen: -1 }],
    ['minSpend fractional', { minSpendSen: 0.5 }],
    ['maxUses 0', { maxUses: 0 }],
    ['maxUses fractional', { maxUses: 1.5 }],
    ['usedCount negative', { usedCount: -1 }],
    ['usedCount NaN', { usedCount: NaN }],
  ];
  it.each(invalid)('rejects %s', (_name, over) => {
    expect(validateVoucher(voucher(over)).length).toBe(1);
  });
});
