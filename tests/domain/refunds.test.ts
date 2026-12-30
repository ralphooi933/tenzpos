import { describe, it, expect } from 'vitest';
import { refundLineAmount, refundMoney, refundTotal, roundCash } from '../../src/domain';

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

describe('refundMoney', () => {
  type Given = { totalBeforeRoundingSen: number; totalSen: number };
  /** Refunds `parts` one after another; the last one empties the sale. */
  const run = (parts: number[], paidSen: number, cash: boolean | ((i: number) => boolean)) => {
    const prior: Given[] = [];
    for (const [i, exactSen] of parts.entries()) {
      const isCash = typeof cash === 'boolean' ? cash : cash(i);
      prior.push(refundMoney({ exactSen, prior: [...prior], paidSen, cash: isCash, everythingLeft: i === parts.length - 1 }));
    }
    return prior.map((r) => r.totalSen);
  };
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

  it('rounds the running total, not each cash refund', () => {
    expect(run([103, 103, 103], 310, true)).toEqual([105, 100, 105]);
    expect(sum(run(Array(100).fill(103), 10300, true))).toBe(10300);
  });

  it('a card sale refunded in cash gives amounts coins can make', () => {
    expect(run([103], 103, true)).toEqual([105]);
    const ten = run(Array(10).fill(103), 1030, true);
    expect(sum(ten)).toBe(1030);
    expect(ten.every((n) => n % 5 === 0)).toBe(true);
  });

  it('other methods give the exact value, less any cash rounding already given', () => {
    const first = refundMoney({ exactSen: 103, prior: [], paidSen: 309, cash: true, everythingLeft: false });
    expect(refundMoney({ exactSen: 103, prior: [first], paidSen: 309, cash: false, everythingLeft: false }).totalSen).toBe(101);
  });

  it('refunding everything left gives back what is left of what was paid', () => {
    expect(refundMoney({ exactSen: 1146, prior: [], paidSen: 1145, cash: true, everythingLeft: true })).toEqual({
      totalBeforeRoundingSen: 1146, roundingAdjustmentSen: -1, totalSen: 1145,
    });
    expect(refundMoney({ exactSen: 0, prior: [{ totalBeforeRoundingSen: 300, totalSen: 300 }], paidSen: 200, cash: true, everythingLeft: true }).totalSen).toBe(0);
  });

  it('seeded random: a sale refunded in full, in any mix of cash and card, gives back what was paid', () => {
    let seed = 11;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8) % n;
    for (let round = 0; round < 3000; round++) {
      const parts = Array.from({ length: 1 + rnd(12) }, () => rnd(4) === 0 ? rnd(6) : rnd(5000));
      const exact = sum(parts);
      const paidInCash = rnd(2) === 0;
      const paid = paidInCash ? roundCash(exact).roundedSen : exact;
      const mix = rnd(3); // 0: all cash, 1: all card, 2: mixed
      const cash = parts.map(() => (mix === 2 ? rnd(2) === 0 : mix === 0));
      const given = run(parts, paid, (i) => cash[i]!);
      const at = `round ${round}: ${parts.join(',')} paid ${paid} cash ${cash.join(',')}`;
      expect(Math.abs(sum(given) - paid), at).toBeLessThanOrEqual(2);
      if (paidInCash && mix === 0) expect(sum(given), at).toBe(paid);
      given.forEach((n, i) => {
        expect(n, at).toBeGreaterThanOrEqual(0);
        if (cash[i]) expect(n % 5, at).toBe(0);
      });
    }
  });

  it('refuses amounts that are not whole, non-negative sen', () => {
    const ok = { exactSen: 1, prior: [], paidSen: 100, cash: true, everythingLeft: false };
    expect(() => refundMoney({ ...ok, paidSen: 1.5 })).toThrow(RangeError);
    expect(() => refundMoney({ ...ok, exactSen: -1 })).toThrow(RangeError);
    expect(() => refundMoney({ ...ok, prior: [{ totalBeforeRoundingSen: 1, totalSen: -5 }] })).toThrow(RangeError);
  });
});
