import { allocate } from '../allocate';
import { percentOf, type Sen } from '../money';
import type { BxgyReward, OptionalSettings, Promotion, PromotionRule, PromotionScope } from '../types';

export interface PromoLine {
  lineId: string;
  variantId: string;
  categoryId: string;
  unitPriceSen: Sen;
  qty: number;
}

interface Unit {
  lineId: string;
  variantId: string;
  categoryId: string;
  unitPriceSen: Sen;
}

/** One entry per unit, in input line order. */
function expandUnits(lines: PromoLine[]): Unit[] {
  const units: Unit[] = [];
  for (const l of lines) {
    for (let i = 0; i < l.qty; i++) {
      units.push({ lineId: l.lineId, variantId: l.variantId, categoryId: l.categoryId, unitPriceSen: l.unitPriceSen });
    }
  }
  return units;
}

/** Cheapest first; equal prices keep input order (Array.prototype.sort is stable). */
function cheapestFirst<T extends { unitPriceSen: Sen }>(units: T[]): T[] {
  return [...units].sort((a, b) => a.unitPriceSen - b.unitPriceSen);
}

export interface RuleOutcome {
  /** Discount per lineId (every input line present, possibly 0). */
  discounts: Record<string, Sen>;
  /**
   * Lines that take the promotion id, in input order: for per-unit rules, lines with a
   * discount > 0; for group rules (buy X get Y, combos), lines with at least one unit
   * in a complete, discounting group, even when their share is 0.
   */
  members: string[];
}

/** Line ids (input order) that own at least one of `units`. */
function owners(lines: PromoLine[], units: Unit[]): string[] {
  const ids = new Set(units.map((u) => u.lineId));
  return lines.filter((l) => ids.has(l.lineId)).map((l) => l.lineId);
}

interface IdSet {
  variantIds: string[];
  categoryIds: string[];
}

const inSet = (s: IdSet, u: { variantId: string; categoryId: string }): boolean =>
  s.variantIds.includes(u.variantId) || s.categoryIds.includes(u.categoryId);

/** What one reward unit saves; never above its price. */
function rewardSaving(price: Sen, reward: BxgyReward | undefined): Sen {
  const r = reward ?? { type: 'free' as const };
  if (r.type === 'free') return price;
  if (r.type === 'percent') return percentOf(price, r.bp);
  return Math.max(0, price - r.sen);
}

interface Ctx {
  lines: PromoLine[];
  out: Record<string, Sen>;
  scope: PromotionScope;
  maxSets: number | undefined;
}

const add = (out: Record<string, Sen>, lineId: string, sen: Sen): void => {
  out[lineId] = (out[lineId] ?? 0) + sen;
};

const perLine = (c: Ctx): RuleOutcome => ({
  discounts: c.out,
  members: c.lines.filter((l) => (c.out[l.lineId] ?? 0) > 0).map((l) => l.lineId),
});

/** percent_off, amount_off, fixed_price: a saving per unit. A max-sets cap limits it to that many (cheapest) units. */
function perUnit(c: Ctx, saving: (unitPriceSen: Sen) => Sen, wholeLine: (l: PromoLine) => Sen): RuleOutcome {
  if (c.maxSets === undefined) {
    for (const l of c.lines) c.out[l.lineId] = wholeLine(l);
    return perLine(c);
  }
  const units = cheapestFirst(expandUnits(c.lines)).filter((u) => saving(u.unitPriceSen) > 0);
  for (const u of units.slice(0, c.maxSets)) add(c.out, u.lineId, saving(u.unitPriceSen));
  return perLine(c);
}

/** The saving of each group a pool of units forms, cheapest first: the j-th group rewards the j-th slice of `get` cheapest units. */
function groupSavings(pool: Unit[], buy: number, get: number, reward: BxgyReward | undefined): Sen[] {
  const sorted = cheapestFirst(pool);
  const n = Math.floor(sorted.length / (buy + get));
  const savings: Sen[] = [];
  for (let j = 0; j < n; j++) {
    savings.push(sorted.slice(j * get, (j + 1) * get).reduce((s, u) => s + rewardSaving(u.unitPriceSen, reward), 0));
  }
  return savings;
}

/**
 * Applies buy-X-get-Y groups over one or more pools of units (one pool for mixed, one per variant for
 * same-product). In a pool with g groups the cheapest g*get units get the reward and the next g*buy
 * units are the buy units. A max-sets cap keeps that many groups in all, the smallest savings first
 * (then pool order), so the shop gives the cheapest units.
 */
function applyGroups(c: Ctx, pools: Unit[][], buy: number, get: number, reward: BxgyReward | undefined): RuleOutcome {
  const candidates = pools.flatMap((p, pool) => groupSavings(p, buy, get, reward).map((saving, j) => ({ saving, pool, j })));
  const chosen =
    c.maxSets === undefined
      ? candidates
      : [...candidates].sort((x, y) => x.saving - y.saving || x.pool - y.pool || x.j - y.j).slice(0, c.maxSets);
  const perPool = new Map<number, number>();
  for (const { pool } of chosen) perPool.set(pool, (perPool.get(pool) ?? 0) + 1);

  const taken: Unit[] = [];
  for (const [pool, count] of perPool) {
    const sorted = cheapestFirst(pools[pool] as Unit[]);
    const rewards = sorted.slice(0, count * get);
    taken.push(...rewards, ...sorted.slice(count * get, count * (buy + get)));
    for (const u of rewards) add(c.out, u.lineId, rewardSaving(u.unitPriceSen, reward));
  }
  return { discounts: c.out, members: owners(c.lines, taken) };
}

function bxgyDifferent(c: Ctx, rule: Extract<PromotionRule, { type: 'bxgy_different' }>): RuleOutcome {
  const buyOf = c.scope.kind === 'items' ? c.scope : { variantIds: [], categoryIds: [] };
  const rewardSet: IdSet = { variantIds: rule.rewardVariantIds, categoryIds: rule.rewardCategoryIds };
  const units = expandUnits(c.lines);
  const isA = (u: Unit): boolean => inSet(buyOf, u);
  const isB = (u: Unit): boolean => inSet(rewardSet, u);
  const a = units.filter((u) => isA(u) && !isB(u)).length;
  const b = units.filter((u) => !isA(u) && isB(u)).length;
  const both = units.filter((u) => isA(u) && isB(u)).length;
  const X = rule.buyQty;
  const Y = rule.getQty;

  let groups = 0;
  for (let g = Math.floor((a + b + both) / (X + Y)); g >= 1; g--) {
    if (g * X <= a + both && g * Y <= b + both && Math.max(0, g * X - a) + Math.max(0, g * Y - b) <= both) {
      groups = g;
      break;
    }
  }
  if (c.maxSets !== undefined) groups = Math.min(groups, c.maxSets);
  if (groups === 0) return { discounts: c.out, members: [] };

  // Rewards: the cheapest B units, but never so many shared units that the buy side runs short.
  let sharedAllowed = a + both - groups * X;
  const rewards: Unit[] = [];
  for (const u of cheapestFirst(units.filter(isB))) {
    if (rewards.length === groups * Y) break;
    if (isA(u)) {
      if (sharedAllowed <= 0) continue;
      sharedAllowed--;
    }
    rewards.push(u);
  }
  const rewardSet2 = new Set(rewards);
  const buys = cheapestFirst(units.filter((u) => isA(u) && !rewardSet2.has(u))).slice(0, groups * X);
  for (const u of rewards) add(c.out, u.lineId, rewardSaving(u.unitPriceSen, rule.reward));
  return { discounts: c.out, members: owners(c.lines, [...rewards, ...buys]) };
}

/** Hall's condition: `need` units per slot can be filled from `avail` units of each line without sharing a unit. */
function comboFeasible(avail: number[], need: number[], match: boolean[][]): boolean {
  const k = need.length;
  for (let mask = 1; mask < 1 << k; mask++) {
    let needed = 0;
    for (let s = 0; s < k; s++) if (mask & (1 << s)) needed += need[s] as number;
    let have = 0;
    for (let b = 0; b < avail.length; b++) {
      const row = match[b] as boolean[];
      for (let s = 0; s < k; s++) {
        if (mask & (1 << s) && row[s]) {
          have += avail[b] as number;
          break;
        }
      }
    }
    if (have < needed) return false;
  }
  return true;
}

function comboFixed(c: Ctx, rule: Extract<PromotionRule, { type: 'combo_fixed' }>): RuleOutcome {
  const k = rule.slots.length;
  const none = { discounts: c.out, members: [] as string[] };
  if (k < 2) return none;
  const match = c.lines.map((l) => rule.slots.map((s) => inSet(s, l)));
  const total = c.lines.reduce((s, l) => s + l.qty, 0);

  // Most combos that fit (feasibility only falls as the count rises, so binary search).
  const avail0 = c.lines.map((l) => l.qty);
  let lo = 0;
  let hi = Math.floor(total / k);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (comboFeasible(avail0, new Array<number>(k).fill(mid), match)) lo = mid;
    else hi = mid - 1;
  }
  let groups = lo;
  if (c.maxSets !== undefined) groups = Math.min(groups, c.maxSets);
  if (groups === 0) return none;

  // Walk the units cheapest first. A unit takes the first slot (by position) that still leaves a
  // full set of combos possible from the units not yet passed; otherwise it is left out.
  const need = new Array<number>(k).fill(groups);
  const avail = [...avail0];
  const order = c.lines.map((_, i) => i).sort((x, y) => (c.lines[x] as PromoLine).unitPriceSen - (c.lines[y] as PromoLine).unitPriceSen || x - y);
  const takenQty = c.lines.map(() => 0);
  outer: for (const b of order) {
    const line = c.lines[b] as PromoLine;
    for (let u = 0; u < line.qty; u++) {
      if (need.every((n) => n === 0)) break outer;
      avail[b] = (avail[b] as number) - 1; // this unit is passed either way
      for (let s = 0; s < k; s++) {
        if (!(match[b] as boolean[])[s] || (need[s] as number) === 0) continue;
        need[s] = (need[s] as number) - 1;
        if (comboFeasible(avail, need, match)) {
          takenQty[b] = (takenQty[b] as number) + 1;
          break;
        }
        need[s] = (need[s] as number) + 1;
      }
    }
  }
  if (need.some((n) => n !== 0)) return none; // cannot happen: kept as a guard so a bug never over-discounts

  const weights = c.lines.map((l, i) => l.unitPriceSen * (takenQty[i] as number));
  const takenValue = weights.reduce((s, w) => s + w, 0);
  const discount = Math.max(0, takenValue - groups * rule.sen);
  if (discount === 0) return none;
  allocate(discount, weights).forEach((share, i) => {
    c.out[(c.lines[i] as PromoLine).lineId] = share;
  });
  return { discounts: c.out, members: c.lines.filter((_, i) => (takenQty[i] as number) > 0).map((l) => l.lineId) };
}

/** The rule's own discounts, before the cap. */
function ruleOnly(rule: PromotionRule, scope: PromotionScope, lines: PromoLine[], maxSets: number | undefined): RuleOutcome {
  const out: Record<string, Sen> = {};
  for (const l of lines) out[l.lineId] = 0;
  const c: Ctx = { lines, out, scope, maxSets };

  switch (rule.type) {
    case 'percent_off':
      return perUnit(c, (p) => percentOf(p, rule.bp), (l) => percentOf(l.unitPriceSen * l.qty, rule.bp));
    case 'amount_off':
      return perUnit(c, (p) => Math.min(rule.sen, p), (l) => Math.min(rule.sen, l.unitPriceSen) * l.qty);
    case 'fixed_price':
      return perUnit(c, (p) => Math.max(0, p - rule.sen), (l) => Math.max(0, l.unitPriceSen - rule.sen) * l.qty);
    case 'buy_x_get_y':
      return applyGroups(c, [expandUnits(lines)], rule.buyQty, rule.getQty, rule.reward);
    case 'bxgy_same': {
      const pools = new Map<string, Unit[]>();
      for (const u of expandUnits(lines)) {
        const p = pools.get(u.variantId);
        if (p) p.push(u);
        else pools.set(u.variantId, [u]);
      }
      return applyGroups(c, [...pools.values()], rule.buyQty, rule.getQty, rule.reward);
    }
    case 'bxgy_different':
      return bxgyDifferent(c, rule);
    case 'bundle_price': {
      const units = expandUnits(lines);
      let groups = Math.floor(units.length / rule.qty);
      if (maxSets !== undefined) groups = Math.min(groups, maxSets);
      const taken = cheapestFirst(units).slice(0, groups * rule.qty);
      const takenValue = taken.reduce((s, u) => s + u.unitPriceSen, 0);
      const discount = Math.max(0, takenValue - groups * rule.sen);
      if (discount === 0) return { discounts: out, members: [] };
      const weights = lines.map((l) =>
        taken.filter((u) => u.lineId === l.lineId).reduce((s, u) => s + u.unitPriceSen, 0),
      );
      allocate(discount, weights).forEach((share, i) => {
        out[(lines[i] as PromoLine).lineId] = share;
      });
      return { discounts: out, members: owners(lines, taken) };
    }
    case 'combo_fixed':
      return comboFixed(c, rule);
  }
}

/**
 * Discounts and group members for a rule over lines. Never above a line's gross.
 * Assumes validated input: integer qty >= 1, unique lineIds, valid rule.
 * Scope (cart vs items) is the caller's concern; `scope` only supplies the buy set of bxgy_different.
 */
export function ruleOutcome(
  rule: PromotionRule,
  lines: PromoLine[],
  scope: PromotionScope = { kind: 'items', variantIds: [], categoryIds: [] },
  maxSets?: number,
): RuleOutcome {
  return ruleOnly(rule, scope, lines, maxSets);
}

/** Discount per lineId (every input line present, possibly 0). See `ruleOutcome`. */
export function ruleDiscounts(rule: PromotionRule, lines: PromoLine[], scope?: PromotionScope): Record<string, Sen> {
  return ruleOutcome(rule, lines, scope).discounts;
}

/**
 * A condition's discounts over the lines assigned to it: its rule with its max-sets and cap
 * settings. (Minimum spend is a bill-level test: the optimizer applies it.) A cap above the total
 * changes nothing; below it the discounts shrink proportionally, to the sen.
 */
export function conditionOutcome(
  c: Pick<Promotion, 'rule' | 'scope'> & { optionalSettings?: OptionalSettings },
  lines: PromoLine[],
): RuleOutcome {
  const o = c.optionalSettings ?? {};
  const r = ruleOnly(c.rule, c.scope, lines, o.maxSets);
  if (o.capSen === undefined) return r;
  const total = Object.values(r.discounts).reduce((s, x) => s + x, 0);
  if (total <= o.capSen) return r;
  const weights = lines.map((l) => r.discounts[l.lineId] ?? 0);
  const out: Record<string, Sen> = {};
  allocate(o.capSen, weights).forEach((share, i) => {
    out[(lines[i] as PromoLine).lineId] = share;
  });
  return { discounts: out, members: r.members };
}
