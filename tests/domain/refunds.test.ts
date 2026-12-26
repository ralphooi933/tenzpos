import { describe, it, expect } from 'vitest';
import { closingCashRefund, refundLineAmount, refundTotal } from '../../src/domain';

const line = { qty: 3, netSen: 1000, sstSen: 80, unitCostSen: 200 };

describe('refundLineAmount', () => {
  it('refunds one at a time with cumulative flooring so parts sum to the total', () => {
    const a = refundLineAmount(line, 0, 1);
    const b = refundLineAmount(line, 1, 1);
    const c = refundLineAmount(line, 2, 1);
    expect([a.netSen, b.netSen, c.netSen]).toEqual([333, 333, 334]);
    expect([a.sstSen, b.sstSen, c.sstSen]).toEqual([26, 27, 27]);
    expect(a.netSen + b.netSen + c.netSen).toBe(1000);
    expect(a.sstSen + b.sstSen + c.sstSen).toBe(80);
    expect(a.costSen).toBe(200);
  });

  it('full refund in one go equals the line amounts', () => {
    expect(refundLineAmount(line, 0, 3)).toEqual({ netSen: 1000, sstSen: 80, costSen: 600 });
  });

  it('throws when refunding more than remaining', () => {
    expect(() => refundLineAmount(line, 2, 2)).toThrow(RangeError);
    expect(() => refundLineAmount(line, 0, 4)).toThrow(RangeError);
  });

  it('throws on invalid quantities', () => {
    expect(() => refundLineAmount(line, 0, 0)).toThrow(RangeError);
    expect(() => refundLineAmount(line, -1, 1)).toThrow(RangeError);
    expect(() => refundLineAmount(line, 0, 1.5)).toThrow(RangeError);
    expect(() => refundLineAmount(line, 0.5, 1)).toThrow(RangeError);
  });
});

describe('refundTotal', () => {
  it('rounds cash refunds to 5 sen', () => {
    expect(refundTotal([{ netSen: 382, sstSen: 0 }], 'cash')).toEqual({
      totalBeforeRoundingSen: 382,
      roundingAdjustmentSen: -2,
      totalSen: 380,
    });
  });

  it('does not round card refunds', () => {
    expect(refundTotal([{ netSen: 382, sstSen: 0 }], 'card')).toEqual({
      totalBeforeRoundingSen: 382,
      roundingAdjustmentSen: 0,
      totalSen: 382,
    });
  });

  it('sums net and SST across parts; empty gives zeros', () => {
    expect(
      refundTotal([{ netSen: 100, sstSen: 8 }, { netSen: 50, sstSen: 4 }], 'duitnow').totalSen,
    ).toBe(162);
    expect(refundTotal([], 'cash')).toEqual({
      totalBeforeRoundingSen: 0,
      roundingAdjustmentSen: 0,
      totalSen: 0,
    });
  });

  it('throws RangeError for a negative or non-integer netSen', () => {
    expect(() => refundTotal([{ netSen: -1, sstSen: 0 }], 'card')).toThrow(RangeError);
    expect(() => refundTotal([{ netSen: 1.5, sstSen: 0 }], 'card')).toThrow(RangeError);
  });

  it('throws RangeError for a negative or non-integer sstSen', () => {
    expect(() => refundTotal([{ netSen: 100, sstSen: -8 }], 'cash')).toThrow(RangeError);
    expect(() => refundTotal([{ netSen: 100, sstSen: 0.5 }], 'cash')).toThrow(RangeError);
  });
});

describe('closingCashRefund', () => {
  it('pays what is left of the cash collected, so the refunds sum to the sale total', () => {
    // Net 1146 over 3 units, cash total 1145: each unit floors to 382 and rounds to 380.
    const l = { qty: 3, netSen: 1146, sstSen: 0, unitCostSen: 0 };
    const r1 = refundTotal([refundLineAmount(l, 0, 1)], 'cash');
    const r2 = refundTotal([refundLineAmount(l, 1, 1)], 'cash');
    expect([r1.totalSen, r2.totalSen]).toEqual([380, 380]);
    const last = closingCashRefund(1145, [r1.totalSen, r2.totalSen], refundLineAmount(l, 2, 1).netSen);
    expect(last).toEqual({ totalBeforeRoundingSen: 382, roundingAdjustmentSen: 3, totalSen: 385 });
    expect(r1.totalSen + r2.totalSen + last.totalSen).toBe(1145);
  });

  it('is the whole cash total when nothing was refunded before', () => {
    expect(closingCashRefund(1145, [], 1146)).toEqual({ totalBeforeRoundingSen: 1146, roundingAdjustmentSen: -1, totalSen: 1145 });
  });

  it('is never negative', () => {
    expect(closingCashRefund(500, [300, 300], 0).totalSen).toBe(0);
  });

  it('rejects non-integer or negative amounts', () => {
    expect(() => closingCashRefund(1.5, [], 0)).toThrow(RangeError);
    expect(() => closingCashRefund(100, [-5], 0)).toThrow(RangeError);
    expect(() => closingCashRefund(100, [], -1)).toThrow(RangeError);
  });
});
