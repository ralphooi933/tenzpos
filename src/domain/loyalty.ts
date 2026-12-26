import type { Sen } from './money';

/*
 * Pure loyalty maths: points earned and redeemed, tier multipliers, refund reversal, expiry.
 * Everything is integer arithmetic and rounds DOWN (the shop never gives a fraction of a point or a sen).
 * The server repeats the earn, redeem and reversal formulas in SQL (supabase/migrations/20261209000100_members_loyalty.sql);
 * tests/server/members-loyalty.test.ts checks the two agree.
 */

export interface LoyaltySettings {
  /** false = the shop has not switched loyalty on: nothing is earned or redeemed. */
  enabled: boolean;
  /** Points earned per RM1 of spend (after discounts, before SST). 0 = nothing earned. */
  earnPointsPerRm: number;
  /** Points that are worth RM1 off: 100 means 1 point = 1 sen. */
  redeemPointsPerRm: number;
  /** The fewest points that may be redeemed at once. */
  minRedeemPoints: number;
  /** Points expire this many months after they are earned; null = never. */
  expiryMonths: number | null;
}

export const DEFAULT_LOYALTY: LoyaltySettings = {
  enabled: false,
  earnPointsPerRm: 1,
  redeemPointsPerRm: 100,
  minRedeemPoints: 100,
  expiryMonths: null,
};

export interface Tier {
  id: string;
  name: string;
  /** Lifetime spend (sen, after discounts, before SST) at which a member reaches the tier. */
  minSpendSen: Sen;
  /** Points multiplier in basis points: 10000 = 1x, 15000 = 1.5x. */
  multiplierBp: number;
}

export const BASE_MULTIPLIER_BP = 10000;

const isInt = (n: number): boolean => Number.isInteger(n) && Number.isSafeInteger(n);

/** The tiers from lowest to highest spend threshold (ties: by id), without changing the input. */
export function sortTiers(tiers: readonly Tier[]): Tier[] {
  return [...tiers].sort((a, b) => a.minSpendSen - b.minSpendSen || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The highest tier whose threshold the spend reaches; null when there are no tiers (or none reached). */
export function tierForSpend(tiers: readonly Tier[], lifetimeSpendSen: Sen): Tier | null {
  let best: Tier | null = null;
  for (const t of sortTiers(tiers)) if (t.minSpendSen <= lifetimeSpendSen) best = t;
  return best;
}

/**
 * The tier a member holds after their spend changes. Tiers only ever go up: a member keeps the tier they
 * have (for example after a refund lowers the spend), and moves up when the spend reaches a higher one.
 */
export function upgradedTier(tiers: readonly Tier[], currentTierId: string | null, lifetimeSpendSen: Sen): Tier | null {
  const current = tiers.find((t) => t.id === currentTierId) ?? null;
  const reached = tierForSpend(tiers, lifetimeSpendSen);
  if (!current) return reached;
  if (!reached) return current;
  return reached.minSpendSen > current.minSpendSen ? reached : current;
}

/** What a sale earns points on: its net amount after every discount, without SST (and so without cash rounding). */
export function earnBaseSen(sale: { totalBeforeRoundingSen: Sen; sstSen: Sen; serviceChargeSen?: Sen }): Sen {
  return Math.max(0, sale.totalBeforeRoundingSen - sale.sstSen - (sale.serviceChargeSen ?? 0));
}

/** Points earned on `netSen`: floor(net RM x points per RM x multiplier). 0 while loyalty is off. */
export function earnPoints(netSen: Sen, settings: LoyaltySettings, multiplierBp: number = BASE_MULTIPLIER_BP): number {
  if (!settings.enabled || netSen <= 0 || settings.earnPointsPerRm <= 0) return 0;
  if (!isInt(netSen) || !isInt(settings.earnPointsPerRm) || !isInt(multiplierBp) || multiplierBp < 0) {
    throw new RangeError('earnPoints needs integer sen, points per RM and multiplier');
  }
  return Math.floor((netSen * settings.earnPointsPerRm * multiplierBp) / (100 * 10000));
}

/** The bill discount `points` are worth: floor(points x 100 / points-per-RM). */
export function pointsValueSen(points: number, settings: LoyaltySettings): Sen {
  if (!isInt(points) || points < 0) throw new RangeError(`points must be an integer >= 0, got ${points}`);
  if (settings.redeemPointsPerRm <= 0) return 0;
  return Math.floor((points * 100) / settings.redeemPointsPerRm);
}

/**
 * The most points the member can redeem on this bill: their balance, capped so the discount never exceeds
 * `billNetSen` (the bill after promotions, vouchers and other discounts, before SST). 0 when loyalty is off or
 * the result is under the shop's minimum.
 */
export function maxRedeemablePoints(balance: number, billNetSen: Sen, settings: LoyaltySettings): number {
  if (!settings.enabled || settings.redeemPointsPerRm <= 0 || balance <= 0 || billNetSen <= 0) return 0;
  // The most points whose value stays within the bill: floor(net x rate / 100) never overshoots.
  const capByBill = Math.floor((billNetSen * settings.redeemPointsPerRm) / 100);
  const max = Math.min(Math.floor(balance), capByBill);
  return max >= settings.minRedeemPoints && max > 0 ? max : 0;
}

/** Why `points` cannot be redeemed, in plain English, or null when they can. */
export function validateRedeem(points: number, balance: number, billNetSen: Sen, settings: LoyaltySettings): string | null {
  if (points === 0) return null;
  if (!settings.enabled) return 'Loyalty is not switched on';
  if (!isInt(points) || points < 0) return 'Points must be a whole number';
  if (points < settings.minRedeemPoints) return `Redeem at least ${settings.minRedeemPoints} points`;
  if (balance <= 0) return 'The member has no points to redeem';
  if (points > balance) return 'The member does not have that many points';
  if (pointsValueSen(points, settings) > billNetSen) return 'That is worth more than the bill';
  return null;
}

/**
 * Points to take back for a refund of `refundNetSen`: the earned points are spread over the sale's net amount and
 * the refund returns its share. Cumulative flooring (as for refund amounts), so any series of partial refunds
 * takes back exactly the points earned once the sale is fully refunded, never more.
 */
export function reversePoints(args: {
  earned: number;
  saleNetSen: Sen;
  alreadyRefundedNetSen: Sen;
  refundNetSen: Sen;
}): number {
  const { earned, saleNetSen, alreadyRefundedNetSen, refundNetSen } = args;
  if (earned <= 0 || saleNetSen <= 0 || refundNetSen <= 0) return 0;
  const upTo = Math.min(saleNetSen, alreadyRefundedNetSen + refundNetSen);
  const share = (n: Sen): number => Math.floor((earned * n) / saleNetSen);
  return Math.max(0, share(upTo) - share(Math.min(saleNetSen, alreadyRefundedNetSen)));
}

export type LedgerKind = 'earn' | 'redeem' | 'adjust' | 'expire' | 'reverse' | 'restore';

export interface PointsEntry {
  kind: LedgerKind;
  /** Signed: earns and restores are positive, redeems, expiries and reversals negative, adjustments either. */
  points: number;
  /** For an earn, when it expires (ISO instant); null = never. */
  expiresAt?: string | null;
}

/** The balance is always the sum of the ledger. */
export function ledgerBalance(entries: readonly { points: number }[]): number {
  return entries.reduce((s, e) => s + e.points, 0);
}

/**
 * Points that have expired and are still unspent at `now`. The oldest points are spent first, so what is
 * past its expiry date is the expired earns minus everything taken out since (redeemed, expired, reversed),
 * and never more than the balance.
 */
export function expirablePoints(entries: readonly PointsEntry[], nowIso: string): number {
  const now = Date.parse(nowIso);
  let expiredEarned = 0;
  let taken = 0;
  for (const e of entries) {
    if (e.kind === 'earn' && e.expiresAt && Date.parse(e.expiresAt) <= now) expiredEarned += e.points;
    if (e.kind === 'redeem' || e.kind === 'expire' || e.kind === 'reverse') taken += -e.points;
  }
  return Math.max(0, Math.min(ledgerBalance(entries), expiredEarned - taken));
}

/** `months` calendar months after `iso` (the day is clamped to the end of a shorter month). */
export function addMonths(iso: string, months: number): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new RangeError(`Bad date: ${iso}`);
  const day = d.getUTCDate();
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return target.toISOString();
}

/** Store credit pays the whole sale: refused when the balance is short of the total. */
export function validateCreditPayment(balanceSen: Sen, totalSen: Sen): string | null {
  if (totalSen > balanceSen) return 'Not enough store credit for this sale';
  return null;
}
