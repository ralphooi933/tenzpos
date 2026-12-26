import { describe, it, expect } from 'vitest';
import { receiptInputFromSale } from '../../../src/counter/services/receipt';
import type { Sale, SaleLine, Settings } from '../../../src/counter/db/schema';

const settings = {
  id: 'settings', deviceId: 'd', businessName: 'Demo Bakery', ssmNo: '202401234567', address: 'Jalan Demo 1',
  phone: '012-3456789', footerMessage: 'Thanks', sst: { enabled: false, rateBp: 600, sstNo: 'W10-1' },
  paymentMethods: ['cash'], receiptWidth: 32,
} as Settings;

const sale = {
  id: 's1', receiptNo: 'T1-000001', createdAt: '2026-11-20T04:00:00.000Z', paymentMethod: 'cash',
  tenderedSen: 6000, changeSen: 600,
  summary: { subtotalSen: 5400, promotionDiscountSen: 100, voucherDiscountSen: 50, manualDiscountSen: 20,
    sstSen: 0, roundingAdjustmentSen: -2, totalSen: 5400 },
} as unknown as Sale;

const line = (lineIndex: number, itemName: string, variantName: string, extra = {}): SaleLine =>
  ({ lineIndex, itemName, variantName, qty: 1, grossSen: 100, promotionDiscountSen: 0, manualDiscountSen: 0,
    cartDiscountSen: 0, ...extra }) as SaleLine;

describe('receiptInputFromSale', () => {
  it('maps stored values, sorts lines, names variants and sums discounts', () => {
    const input = receiptInputFromSale(
      sale,
      [
        line(2, 'Gift Box', 'M', { promotionDiscountSen: 10, manualDiscountSen: 5, cartDiscountSen: 3 }),
        line(0, 'Croissant', 'Croissant'),
        line(1, 'Croissant', 'Croissant Large'),
      ],
      settings,
      'Aina',
      true,
    );
    expect(input.lines.map((l) => l.name)).toEqual(['Croissant', 'Croissant Large', 'Gift Box M']);
    expect(input.lines[2]?.discountSen).toBe(18);
    expect(input.discountSen).toBe(170);
    expect(input.sstNo).toBeNull();
    expect(input).toMatchObject({ staffName: 'Aina', isReprint: true, receiptNo: 'T1-000001', tenderedSen: 6000, changeSen: 600 });
  });

  it('includes the SST number only when SST is enabled', () => {
    const on = { ...settings, sst: { ...settings.sst, enabled: true } };
    expect(receiptInputFromSale(sale, [], on, 'Aina', false).sstNo).toBe('W10-1');
  });
});
