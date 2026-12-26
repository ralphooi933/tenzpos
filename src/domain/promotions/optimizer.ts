import { percentOf, type Sen } from '../money';
import type { Campaign, Promotion } from '../types';
import { conditionOutcome, type PromoLine, type RuleOutcome } from './calculators';
import { isPromotionActive, validateCondition } from './schedule';

export interface OptimizerLine {
  lineId: string;
  variantId: string;
  categoryId: string;
  unitPriceSen: Sen;
  qty: number;
  /** False for clearance lines and lines with a manual discount. */
  eligible: boolean;
}

export interface LinePromotion {
  promotionId: string | null;
  discountSen: Sen;
}

export interface PromotionChoice {
  /** Item-level discounts: each line has at most one condition. */
  perLine: Record<string, LinePromotion>;
  /** The bill discount, taken on what is left after the item-level discounts. */
  cartPromotionId: string | null;
  cartDiscountSen: Sen;
}

const MAX_ASSIGNMENTS = 4096;

/** Item-level outcome: promotion id -> per-line discounts. Only promotions with a total > 0. */
interface ItemResult {
  total: Sen;
  groups: Map<string, RuleOutcome>;
}

const byId = (a: Promotion, b: Promotion): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const matches = (s: { variantIds: string[]; categoryIds: string[] }, l: OptimizerLine): boolean =>
  s.variantIds.includes(l.variantId) || s.categoryIds.includes(l.categoryId);

/** True when the line can take part in the item-level condition: it is in its scope, its reward set or one of its combo slots. */
function applies(p: Promotion, l: OptimizerLine): boolean {
  if (p.scope.kind !== 'items') return false;
  const { rule } = p;
  if (rule.type === 'combo_fixed') return rule.slots.some((s) => matches(s, l));
  if (rule.type === 'bxgy_different') {
    return matches(p.scope, l) || matches({ variantIds: rule.rewardVariantIds, categoryIds: rule.rewardCategoryIds }, l);
  }
  return matches(p.scope, l);
}

const toPromoLine = (l: OptimizerLine): PromoLine => ({
  lineId: l.lineId,
  variantId: l.variantId,
  categoryId: l.categoryId,
  unitPriceSen: l.unitPriceSen,
  qty: l.qty,
});

/** Evaluates each promotion over its assigned lines; promotions yielding 0 are dropped. */
function evaluate(assigned: Map<Promotion, OptimizerLine[]>): ItemResult {
  const groups = new Map<string, RuleOutcome>();
  let total = 0;
  for (const [p, ls] of assigned) {
    if (ls.length === 0) continue;
    const o = conditionOutcome(p, ls.map(toPromoLine));
    const sum = Object.values(o.discounts).reduce((s, x) => s + x, 0);
    if (sum > 0) {
      groups.set(p.id, o);
      total += sum;
    }
  }
  return { total, groups };
}

/** True when `a` beats `b`: higher total, then fewer promotions, then smaller sorted id list. */
function better(a: ItemResult, b: ItemResult): boolean {
  if (a.total !== b.total) return a.total > b.total;
  if (a.groups.size !== b.groups.size) return a.groups.size < b.groups.size;
  const ia = [...a.groups.keys()].sort();
  const ib = [...b.groups.keys()].sort();
  for (let i = 0; i < ia.length; i++) {
    if (ia[i] !== ib[i]) return (ia[i] as string) < (ib[i] as string);
  }
  return false;
}

function exhaustive(lines: OptimizerLine[], options: Promotion[][]): ItemResult {
  const choice: (Promotion | null)[] = lines.map(() => null);
  let best: ItemResult = { total: 0, groups: new Map() };

  const recurse = (i: number): void => {
    if (i === lines.length) {
      const assigned = new Map<Promotion, OptimizerLine[]>();
      choice.forEach((p, j) => {
        if (p === null) return;
        const list = assigned.get(p) ?? [];
        list.push(lines[j] as OptimizerLine);
        assigned.set(p, list);
      });
      const r = evaluate(assigned);
      if (better(r, best)) best = r;
      return;
    }
    choice[i] = null;
    recurse(i + 1);
    for (const p of options[i] as Promotion[]) {
      choice[i] = p;
      recurse(i + 1);
    }
    choice[i] = null;
  };
  recurse(0);
  return best;
}

function greedy(lines: OptimizerLine[], promos: Promotion[]): ItemResult {
  const groups = new Map<string, RuleOutcome>();
  let total = 0;
  let remaining = [...promos].sort(byId);
  const taken = new Set<string>();

  for (;;) {
    let best: { p: Promotion; o: RuleOutcome; sum: Sen } | null = null;
    for (const p of remaining) {
      const ls = lines.filter((l) => !taken.has(l.lineId) && applies(p, l));
      if (ls.length === 0) continue;
      const o = conditionOutcome(p, ls.map(toPromoLine));
      const sum = Object.values(o.discounts).reduce((s, x) => s + x, 0);
      // `remaining` is sorted by id, so strict > keeps the smaller id on ties.
      if (best === null || sum > best.sum) best = { p, o, sum };
    }
    if (best === null || best.sum <= 0) break;
    groups.set(best.p.id, best.o);
    total += best.sum;
    for (const id of Object.keys(best.o.discounts)) taken.add(id);
    const chosen = best.p;
    remaining = remaining.filter((p) => p !== chosen);
  }
  return { total, groups };
}

/**
 * Picks the discounts for a bill. Item-level conditions: each line takes at most one, and the
 * combination that saves the most wins. Then the best bill discount applies to what is left.
 * `billSubtotalSen` is the whole bill before any discount (add-ons in, ineligible lines in); it
 * defaults to the lines given. Conditions with a minimum spend above it do not apply.
 */
export function choosePromotions(
  lines: OptimizerLine[],
  promotions: Promotion[],
  now: Date,
  campaigns: Campaign[] = [],
  billSubtotalSen?: Sen,
): PromotionChoice {
  const subtotal = billSubtotalSen ?? lines.reduce((s, l) => s + l.unitPriceSen * l.qty, 0);
  const usable = promotions.filter(
    (p) =>
      isPromotionActive(p, now, campaigns) &&
      validateCondition(p).length === 0 &&
      (p.optionalSettings.minSpendSen === undefined || subtotal >= p.optionalSettings.minSpendSen),
  );
  const itemPromos = usable.filter((p) => p.scope.kind === 'items').sort(byId);
  const cartPromos = usable.filter((p) => p.scope.kind === 'cart').sort(byId);

  const eligible = lines.filter((l) => l.eligible);
  const options = eligible.map((l) => itemPromos.filter((p) => applies(p, l)));

  let count = 1;
  for (const o of options) {
    count *= o.length + 1;
    if (count > MAX_ASSIGNMENTS) break;
  }
  const items = count > MAX_ASSIGNMENTS ? greedy(eligible, itemPromos) : exhaustive(eligible, options);

  const eligibleGross = eligible.reduce((s, l) => s + l.unitPriceSen * l.qty, 0);
  // Bill discounts come after the item-level ones, on what is left of the eligible lines.
  const base = eligibleGross - items.total;
  let cartPromotionId: string | null = null;
  let cartDiscountSen: Sen = 0;
  if (base > 0) {
    for (const p of cartPromos) {
      let d: Sen = 0;
      if (p.rule.type === 'percent_off') d = percentOf(base, p.rule.bp);
      else if (p.rule.type === 'amount_off') d = Math.min(p.rule.sen, base);
      if (p.optionalSettings.capSen !== undefined) d = Math.min(d, p.optionalSettings.capSen);
      // Sorted by id, so strict > keeps the smaller id on ties.
      if (d > cartDiscountSen) {
        cartPromotionId = p.id;
        cartDiscountSen = d;
      }
    }
  }

  const perLine: Record<string, LinePromotion> = {};
  for (const l of lines) perLine[l.lineId] = { promotionId: null, discountSen: 0 };

  // Only lines that contributed to the promotion (see RuleOutcome.members) carry its id.
  for (const [id, o] of items.groups) {
    const members = new Set(o.members);
    for (const [lineId, sen] of Object.entries(o.discounts)) {
      perLine[lineId] = { promotionId: members.has(lineId) ? id : null, discountSen: sen };
    }
  }
  return { perLine, cartPromotionId, cartDiscountSen };
}
