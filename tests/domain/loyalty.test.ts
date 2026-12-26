import { describe, expect, it } from 'vitest';
import {
  addMonths, DEFAULT_LOYALTY, earnBaseSen, earnPoints, expirablePoints, ledgerBalance, maxRedeemablePoints, 
  pointsValueSen, reversePoints, tierForSpend, upgradedTier, validateCreditPayment, validateRedeem,
  type LoyaltySettings, type Tier,
} from '../../src/domain/loyalty';
import { formatMyPhone, normalizeMyPhone, } from '../../src/domain/members';

const on: LoyaltySettings = { ...DEFAULT_LOYALTY, enabled: true };
const tiers: Tier[] = [
  { id: 'gold', name: 'Gold', minSpendSen: 200000, multiplierBp: 15000 },
  { id: 'basic', name: 'Basic', minSpendSen: 0, multiplierBp: 10000 },
  { id: 'silver', name: 'Silver', minSpendSen: 50000, multiplierBp: 12000 },
];

describe('earnPoints', () => {
  it('earns N points per RM1, rounded down', () => {
    expect(earnPoints(1000, on)).toBe(10); // RM10.00 at 1 pt/RM
    expect(earnPoints(1099, on)).toBe(10); // RM10.99 is still 10
    expect(earnPoints(99, on)).toBe(0);
    expect(earnPoints(1000, { ...on, earnPointsPerRm: 3 })).toBe(30);
  });

  it('applies the tier multiplier before rounding down', () => {
    expect(earnPoints(1000, on, 15000)).toBe(15);
    expect(earnPoints(1099, on, 15000)).toBe(16); // 10.99 x 1.5 = 16.485
    expect(earnPoints(900, on, 12000)).toBe(10); // 9 x 1.2 = 10.8
    expect(earnPoints(1000, { ...on, earnPointsPerRm: 2 }, 12000)).toBe(24);
  });

  it('earns nothing while loyalty is off, at zero spend or at a zero rate', () => {
    expect(earnPoints(5000, DEFAULT_LOYALTY)).toBe(0);
    expect(earnPoints(0, on)).toBe(0);
    expect(earnPoints(-100, on)).toBe(0);
    expect(earnPoints(5000, { ...on, earnPointsPerRm: 0 })).toBe(0);
  });

  it('refuses fractional inputs', () => {
    expect(() => earnPoints(10.5, on)).toThrow(RangeError);
  });

  it('earns on the net amount without SST or cash rounding', () => {
    // RM10.00 net, 6% SST = RM0.60; before rounding RM10.60; cash rounds the bill to RM10.60 or RM10.55, never the base.
    expect(earnBaseSen({ totalBeforeRoundingSen: 1060, sstSen: 60 })).toBe(1000);
    expect(earnBaseSen({ totalBeforeRoundingSen: 0, sstSen: 0 })).toBe(0);
  });
});

describe('redeeming points', () => {
  it('turns points into a bill discount at the shop rate, rounding down', () => {
    expect(pointsValueSen(100, on)).toBe(100); // 100 points per RM1: 100 pts = RM1
    expect(pointsValueSen(250, on)).toBe(250);
    expect(pointsValueSen(150, { ...on, redeemPointsPerRm: 50 })).toBe(300);
    expect(pointsValueSen(10, { ...on, redeemPointsPerRm: 300 })).toBe(3); // 3.33 sen
    expect(pointsValueSen(0, on)).toBe(0);
  });

  it('caps the redeemable points by the balance and by the bill', () => {
    expect(maxRedeemablePoints(500, 10000, on)).toBe(500);
    expect(maxRedeemablePoints(5000, 1234, on)).toBe(1234); // bill RM12.34 = 1234 pts
    expect(maxRedeemablePoints(5000, 1234, { ...on, redeemPointsPerRm: 50 })).toBe(617);
    // the discount of what it returns never exceeds the bill
    for (const bill of [1, 99, 1234, 99999]) {
      const p = maxRedeemablePoints(1_000_000, bill, { ...on, redeemPointsPerRm: 300, minRedeemPoints: 0 });
      expect(pointsValueSen(p, { ...on, redeemPointsPerRm: 300 })).toBeLessThanOrEqual(bill);
    }
  });

  it('returns 0 below the minimum, when off, or with nothing to spend', () => {
    expect(maxRedeemablePoints(99, 10000, on)).toBe(0); // minimum is 100
    expect(maxRedeemablePoints(500, 50, on)).toBe(0); // bill of 50 sen caps at 50 pts, under the minimum
    expect(maxRedeemablePoints(500, 10000, DEFAULT_LOYALTY)).toBe(0);
    expect(maxRedeemablePoints(0, 10000, on)).toBe(0);
    expect(maxRedeemablePoints(500, 0, on)).toBe(0);
  });

  it('validates a redemption with a plain reason', () => {
    expect(validateRedeem(0, 0, 1000, on)).toBeNull();
    expect(validateRedeem(200, 500, 1000, on)).toBeNull();
    expect(validateRedeem(50, 500, 1000, on)).toMatch(/at least 100/);
    expect(validateRedeem(600, 500, 1000, on)).toMatch(/does not have/);
    expect(validateRedeem(1200, 5000, 1000, on)).toMatch(/more than the bill/);
    expect(validateRedeem(200, 500, 1000, DEFAULT_LOYALTY)).toMatch(/not switched on/);
    expect(validateRedeem(150.5, 500, 1000, on)).toMatch(/whole number/);
  });
});

describe('tiers', () => {
  it('picks the highest tier the spend reaches', () => {
    expect(tierForSpend(tiers, 0)?.id).toBe('basic');
    expect(tierForSpend(tiers, 49999)?.id).toBe('basic');
    expect(tierForSpend(tiers, 50000)?.id).toBe('silver');
    expect(tierForSpend(tiers, 250000)?.id).toBe('gold');
    expect(tierForSpend([], 1000)).toBeNull();
  });

  it('only upgrades: a refund never demotes', () => {
    expect(upgradedTier(tiers, 'basic', 60000)?.id).toBe('silver');
    expect(upgradedTier(tiers, 'gold', 100)?.id).toBe('gold');
    expect(upgradedTier(tiers, null, 60000)?.id).toBe('silver');
    expect(upgradedTier(tiers, 'silver', 60000)?.id).toBe('silver');
    expect(upgradedTier(tiers, 'gone', 0)?.id).toBe('basic'); // the member's tier was deleted
  });

  it('the multiplier of the member tier changes what a sale earns', () => {
    const gold = tierForSpend(tiers, 300000)!;
    expect(earnPoints(2000, on, gold.multiplierBp)).toBe(30);
    expect(earnPoints(2000, on, tierForSpend(tiers, 0)!.multiplierBp)).toBe(20);
  });
});

describe('refund reversal', () => {
  it('takes back the share of the earned points', () => {
    // earned 20 on a RM20.00 sale; refund RM5.00 of it
    expect(reversePoints({ earned: 20, saleNetSen: 2000, alreadyRefundedNetSen: 0, refundNetSen: 500 })).toBe(5);
  });

  it('partial refunds add up to exactly the earned points, never more', () => {
    const net = 1000;
    const earned = 10;
    const parts = [333, 333, 334];
    let done = 0;
    let back = 0;
    for (const p of parts) {
      back += reversePoints({ earned, saleNetSen: net, alreadyRefundedNetSen: done, refundNetSen: p });
      done += p;
    }
    expect(back).toBe(earned);
    // over-refund cannot take more
    expect(reversePoints({ earned, saleNetSen: net, alreadyRefundedNetSen: 1000, refundNetSen: 500 })).toBe(0);
  });

  it('rounds down the first small refund and catches up later', () => {
    expect(reversePoints({ earned: 3, saleNetSen: 1000, alreadyRefundedNetSen: 0, refundNetSen: 300 })).toBe(0);
    expect(reversePoints({ earned: 3, saleNetSen: 1000, alreadyRefundedNetSen: 300, refundNetSen: 400 })).toBe(2);
  });

  it('is 0 when nothing was earned or the sale had no net', () => {
    expect(reversePoints({ earned: 0, saleNetSen: 1000, alreadyRefundedNetSen: 0, refundNetSen: 500 })).toBe(0);
    expect(reversePoints({ earned: 5, saleNetSen: 0, alreadyRefundedNetSen: 0, refundNetSen: 500 })).toBe(0);
  });
});

describe('ledger and expiry', () => {
  it('the balance is the sum of the ledger', () => {
    expect(ledgerBalance([{ points: 120 }, { points: -100 }, { points: 30 }, { points: -5 }])).toBe(45);
    expect(ledgerBalance([])).toBe(0);
  });

  it('adds calendar months, clamping the day', () => {
    expect(addMonths('2026-01-31T04:00:00.000Z', 1)).toBe('2026-02-28T04:00:00.000Z');
    expect(addMonths('2026-11-15T04:00:00.000Z', 3)).toBe('2027-02-15T04:00:00.000Z');
    expect(addMonths('2028-01-31T04:00:00.000Z', 1)).toBe('2028-02-29T04:00:00.000Z');
  });

  it('expires the oldest points first and never more than the balance', () => {
    const now = '2027-06-01T00:00:00.000Z';
    const earn = (points: number, expiresAt: string | null) => ({ kind: 'earn' as const, points, expiresAt });
    // 100 expired, 50 not yet; nothing spent: 100 expire
    expect(expirablePoints([earn(100, '2027-05-01T00:00:00.000Z'), earn(50, '2027-12-01T00:00:00.000Z')], now)).toBe(100);
    // 60 redeemed since: they came out of the oldest, so 40 expire
    expect(
      expirablePoints([earn(100, '2027-05-01T00:00:00.000Z'), earn(50, '2027-12-01T00:00:00.000Z'), { kind: 'redeem', points: -60 }], now),
    ).toBe(40);
    // all expired points already spent
    expect(expirablePoints([earn(100, '2027-05-01T00:00:00.000Z'), { kind: 'redeem', points: -100 }], now)).toBe(0);
    // an earlier expiry run counts as taken
    expect(expirablePoints([earn(100, '2027-05-01T00:00:00.000Z'), { kind: 'expire', points: -100 }], now)).toBe(0);
    // never above the balance (a manual adjustment took points away)
    expect(expirablePoints([earn(100, '2027-05-01T00:00:00.000Z'), { kind: 'adjust', points: -80 }], now)).toBe(20);
    // earns with no expiry never expire
    expect(expirablePoints([earn(100, null)], now)).toBe(0);
  });
});

describe('store credit', () => {
  it('pays the whole sale or not at all', () => {
    expect(validateCreditPayment(1000, 1000)).toBeNull();
    expect(validateCreditPayment(999, 1000)).toMatch(/Not enough/);
  });
});

describe('Malaysian phone numbers', () => {
  it('normalises the usual ways of writing a number', () => {
    for (const t of ['012-345 6789', '0123456789', '+60 12-345 6789', '60123456789', '(012) 3456789', '123456789']) {
      expect(normalizeMyPhone(t), t).toBe('+60123456789');
    }
    expect(normalizeMyPhone('011-2345 6789')).toBe('+601123456789');
    expect(normalizeMyPhone('03-1234 5678')).toBe('+60312345678');
  });

  it('refuses what is not a Malaysian number', () => {
    for (const t of ['', 'abc', '12345', '+65 9123 4567', '+1 415 555 2671', '0000000000', '012-34']) {
      expect(normalizeMyPhone(t), t).toBeNull();
    }
  });

  it('formats and compares by digits', () => {
    expect(formatMyPhone('+60123456789')).toBe('012-345 6789');
    expect(formatMyPhone('+601123456789')).toBe('011-234 56789');
  });
});
