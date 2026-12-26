import { describe, expect, it } from 'vitest';
import { pricingErrorMessage } from '../../../src/counter/ui/useCart';

describe('pricingErrorMessage', () => {
  it('fills in the minimum spend', () => {
    expect(pricingErrorMessage({ code: 'VOUCHER_MIN_SPEND', minSpendSen: 2000 })).toBe(
      'Spend at least RM 20.00 to use this voucher',
    );
  });
  it('falls back when minSpendSen is missing', () => {
    expect(pricingErrorMessage({ code: 'VOUCHER_MIN_SPEND' })).toBe('Spend more to use this voucher');
  });
  it('uses the fixed copy for other codes', () => {
    expect(pricingErrorMessage({ code: 'VOUCHER_NOT_FOUND' })).toBe('Voucher code not found');
  });
});
