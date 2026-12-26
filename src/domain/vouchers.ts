import type { PricingErrorCode, Variant, Voucher } from './types';
import type { Sen } from './money';
import { percentOf } from './money';
import { parseInstant } from './time';

export type VoucherResult =
  | { ok: true; discountSen: Sen; freeVariantId: string | null }
  | { ok: false; code: PricingErrorCode; minSpendSen?: Sen };

export function normalizeVoucherCode(code: string): string {
  return code.trim().toUpperCase();
}

const isInt = (n: number): boolean => Number.isInteger(n);

/** Returns a list of problems with the voucher's numbers; empty when valid. */
export function validateVoucher(v: Voucher): string[] {
  const errors: string[] = [];
  const kind = v.kind;
  if (kind.type === 'amount' && !(isInt(kind.sen) && kind.sen >= 0)) {
    errors.push('sen must be a non-negative integer');
  }
  if (kind.type === 'percent' && !(isInt(kind.bp) && kind.bp >= 1 && kind.bp <= 10000)) {
    errors.push('bp must be an integer between 1 and 10000');
  }
  if (!(isInt(v.minSpendSen) && v.minSpendSen >= 0)) errors.push('minSpendSen must be a non-negative integer');
  if (!(isInt(v.maxUses) && v.maxUses >= 1)) errors.push('maxUses must be an integer >= 1');
  if (!(isInt(v.usedCount) && v.usedCount >= 0)) errors.push('usedCount must be a non-negative integer');
  return errors;
}

const fail = (code: PricingErrorCode): VoucherResult => ({ ok: false, code });

export function evaluateVoucher(
  code: string,
  vouchers: Voucher[],
  now: Date,
  baseSen: Sen,
  cartVariantIds: string[],
  variants: Record<string, Variant>,
): VoucherResult {
  const wanted = normalizeVoucherCode(code);
  const voucher = vouchers.find((v) => normalizeVoucherCode(v.code) === wanted);
  if (!voucher) return fail('VOUCHER_NOT_FOUND');
  if (validateVoucher(voucher).length > 0) return fail('VOUCHER_INVALID');
  if (!voucher.active) return fail('VOUCHER_INACTIVE');
  // Fail closed: an unparseable or offset-less expiry (NaN) counts as expired.
  if (voucher.expiresAt != null) {
    const exp = parseInstant(voucher.expiresAt);
    if (Number.isNaN(exp) || now.getTime() >= exp) return fail('VOUCHER_EXPIRED');
  }
  if (voucher.usedCount >= voucher.maxUses) return fail('VOUCHER_USED_UP');
  if (baseSen < voucher.minSpendSen) return { ok: false, code: 'VOUCHER_MIN_SPEND', minSpendSen: voucher.minSpendSen };

  const cap = (d: Sen): Sen => Math.max(0, Math.min(d, baseSen));
  const kind = voucher.kind;
  switch (kind.type) {
    case 'amount':
      return { ok: true, discountSen: cap(kind.sen), freeVariantId: null };
    case 'percent':
      return { ok: true, discountSen: cap(percentOf(baseSen, kind.bp)), freeVariantId: null };
    case 'free_item': {
      const variant = Object.hasOwn(variants, kind.variantId) ? variants[kind.variantId] : undefined;
      if (!cartVariantIds.includes(kind.variantId) || !variant) {
        return fail('VOUCHER_ITEM_NOT_IN_CART');
      }
      return { ok: true, discountSen: cap(variant.priceSen), freeVariantId: kind.variantId };
    }
  }
}
