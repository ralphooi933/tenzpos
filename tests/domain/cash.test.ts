import { describe, it, expect } from 'vitest';
import { expectedCash, cashBreakdown, cashChange, cashDifference, type CashEvent } from '../../src/domain';

describe('expectedCash', () => {
  it('combines float, sales, pre-order cash, refunds, in and out', () => {
    expect(
      expectedCash(10000, [
        { kind: 'cash_sale', roundedTotalSen: 380 },
        { kind: 'cash_sale', roundedTotalSen: 1050 },
        { kind: 'cash_refund', roundedTotalSen: 380 },
        { kind: 'cash_in', sen: 2000 },
        { kind: 'cash_out', sen: 500 },
        { kind: 'cash_preorder_payment', roundedTotalSen: 4500 },
      ]),
    ).toBe(17050);
  });

  it('returns the float with no events', () => {
    expect(expectedCash(10000, [])).toBe(10000);
  });

  it('rejects negative and non-integer amounts', () => {
    expect(() => expectedCash(-1, [])).toThrow(RangeError);
    expect(() => expectedCash(0, [{ kind: 'cash_in', sen: -5 }])).toThrow(RangeError);
    expect(() => expectedCash(0, [{ kind: 'cash_sale', roundedTotalSen: 1.5 }])).toThrow(RangeError);
  });
});

describe('cashChange', () => {
  it('returns tendered minus total', () => {
    expect(cashChange(380, 1000)).toBe(620);
    expect(cashChange(380, 380)).toBe(0);
  });
  it('throws when tendered is short', () => {
    expect(() => cashChange(380, 300)).toThrow(RangeError);
  });
});

describe('cashDifference', () => {
  it('is counted minus expected', () => {
    expect(cashDifference(11450, 11880)).toBe(-430);
    expect(cashDifference(100, 100)).toBe(0);
  });
  it('rejects negative or non-integer amounts', () => {
    expect(() => cashDifference(-1, 0)).toThrow(RangeError);
    expect(() => cashDifference(0, 1.5)).toThrow(RangeError);
  });
  it('allows a negative expected value', () => {
    expect(expectedCash(1000, [{ kind: 'cash_refund', roundedTotalSen: 5000 }])).toBe(-4000);
    expect(cashDifference(0, -4000)).toBe(4000);
  });
});

describe('cashBreakdown', () => {
  it('groups events and agrees with expectedCash', () => {
    const events: CashEvent[] = [
      { kind: 'cash_sale', roundedTotalSen: 380 },
      { kind: 'cash_sale', roundedTotalSen: 1050 },
      { kind: 'cash_preorder_payment', roundedTotalSen: 2000 },
      { kind: 'cash_refund', roundedTotalSen: 380 },
      { kind: 'cash_in', sen: 2000 },
      { kind: 'cash_out', sen: 500 },
    ];
    expect(cashBreakdown(10000, events)).toEqual({
      float: 10000,
      cashSales: 1430,
      cashPreorders: 2000,
      cashRefunds: 380,
      cashIn: 2000,
      cashOut: 500,
      expected: expectedCash(10000, events),
    });
    expect(cashBreakdown(10000, events).expected).toBe(14550);
  });
  it('is all zero apart from the float with no events', () => {
    expect(cashBreakdown(5000, [])).toEqual({
      float: 5000, cashSales: 0, cashPreorders: 0, cashRefunds: 0, cashIn: 0, cashOut: 0, expected: 5000,
    });
  });
});
