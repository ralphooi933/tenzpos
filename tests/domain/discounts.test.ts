import { describe, expect, it } from 'vitest';
import { lineDiscountSen, totalDiscountSen, type PricedLine } from '../../src/domain';

const line: PricedLine = {
  lineId: 'l1',
  variantId: 'v1',
  qty: 2,
  unitPriceSen: 1000,
  unitCostSen: 400,
  grossSen: 2000,
  promotionId: 'p1',
  promotionDiscountSen: 300,
  manualDiscountSen: 200,
  cartDiscountSen: 150,
  netSen: 1350,
  sstRateBp: 0,
  sstSen: 0,
};

describe('discount helpers', () => {
  it('lineDiscountSen adds promotion, manual and cart share', () => {
    expect(lineDiscountSen(line)).toBe(650);
    expect(line.grossSen - lineDiscountSen(line)).toBe(line.netSen);
  });

  it('lineDiscountSen is 0 for an undiscounted line', () => {
    expect(lineDiscountSen({ ...line, promotionDiscountSen: 0, manualDiscountSen: 0, cartDiscountSen: 0 })).toBe(0);
  });

  it('totalDiscountSen adds promotion, voucher and manual discounts', () => {
    expect(totalDiscountSen({ promotionDiscountSen: 100, voucherDiscountSen: 500, manualDiscountSen: 25 })).toBe(625);
    expect(totalDiscountSen({ promotionDiscountSen: 0, voucherDiscountSen: 0, manualDiscountSen: 0 })).toBe(0);
  });
});
