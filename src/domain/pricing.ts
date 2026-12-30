import { allocate } from './allocate';
import { assertSen, percentOf, type Sen } from './money';
import { choosePromotions, type OptimizerLine } from './promotions/optimizer';
import { roundCash } from './rounding';
import { serviceChargeFor } from './serviceCharge';
import { isValidWeightG, weightAmountSen } from './weight';
import { legacyKindOf } from './paymentTypes';
import type {
  CartInput,
  FrozenLine,
  ManualDiscount,
  PricedCart,
  PricedLine,
  PricingContext,
  PricingError,
  Variant,
  CartAddon,
  SoldBy,
} from './types';
import { evaluateVoucher, normalizeVoucherCode } from './vouchers';

/** Largest quantity accepted on one cart line; above this is BAD_QTY. */
export const MAX_LINE_QTY = 999;

/** Working state for one valid line while the pipeline runs. */
interface Work {
  lineId: string;
  variant: Variant;
  qty: number;
  addons: CartAddon[];
  gross: Sen;
  manual: ManualDiscount | null; // only a manual discount with a valid reason
  frozen: FrozenLine | null;
  unitPrice: Sen;
  promotionId: string | null;
  promotionDiscount: Sen;
  cartPromoShare: Sen;
  voucherShare: Sen;
  manualDiscount: Sen;
  cartManualShare: Sen;
  /** Weighed line: grams, price per unit of weight, and the cost of the weight. */
  weightG: number | null;
  soldBy: SoldBy;
  rateSen: Sen | null;
  unitCost: Sen;
  openPrice: boolean;
  /** Priced when ordered: outside the quantity limits. */
  fixed: boolean;
  pointsShare: Sen;
}

const hasReason = (d: ManualDiscount): boolean => (d.reason ?? '').trim() !== '';

const isNonNegInt = (n: number): boolean => Number.isInteger(n) && n >= 0;

const remainingOf = (w: Work): Sen =>
  w.gross - w.promotionDiscount - w.cartPromoShare - w.voucherShare - w.manualDiscount - w.cartManualShare - w.pointsShare;

/** Bad config is a setup error, not a cashier error, so it throws instead of becoming a PricingError. */
function assertConfig(ctx: PricingContext): void {
  const bp = ctx.sst.rateBp;
  if (!(Number.isInteger(bp) && bp >= 0 && bp <= 10000)) {
    throw new RangeError(`sst.rateBp must be an integer from 0 to 10000, got ${bp}`);
  }
  if (!(ctx.now instanceof Date) || Number.isNaN(ctx.now.getTime())) {
    throw new RangeError('ctx.now must be a valid Date');
  }
}

function assertVariant(v: Variant): void {
  if (!isNonNegInt(v.priceSen)) throw new RangeError(`Variant ${v.id} priceSen must be an integer >= 0, got ${v.priceSen}`);
  if (!isNonNegInt(v.costSen)) throw new RangeError(`Variant ${v.id} costSen must be an integer >= 0, got ${v.costSen}`);
}

function assertFrozen(lineId: string, f: FrozenLine, qty: number): void {
  if (!isNonNegInt(f.unitPriceSen)) throw new RangeError(`Frozen line ${lineId} unitPriceSen must be an integer >= 0`);
  if (!isNonNegInt(f.promotionDiscountSen) || f.promotionDiscountSen > f.unitPriceSen * qty) {
    throw new RangeError(`Frozen line ${lineId} promotionDiscountSen must be an integer from 0 to the line gross`);
  }
}

function validAddons(a: CartAddon[] | undefined): boolean {
  if (a === undefined) return true;
  if (!Array.isArray(a)) return false;
  return a.every(
    (x) => typeof x?.addonId === 'string' && typeof x.name === 'string' && isNonNegInt(x.priceSen),
  );
}

/** Manual discount amount for `base`, clamped to [0, base]. */
function manualAmount(d: ManualDiscount, base: Sen): Sen {
  const raw = d.kind === 'percent' ? percentOf(base, d.bp) : assertSen(d.sen);
  return Math.max(0, Math.min(raw, base));
}

/** Splits `total` over `lines` weighted by each line's current remaining amount; 0 if all are 0. */
function split(total: Sen, lines: Work[]): Sen[] {
  const weights = lines.map(remainingOf);
  if (weights.reduce((a, b) => a + b, 0) === 0) return lines.map(() => 0);
  return allocate(total, weights);
}

/**
 * Snapshot of priced lines for a pre-order, in the same order as `priced.lines`.
 * Meant for carts with no voucher or manual discount: a line's cart-level discount is taken to be
 * its share of a cart promotion and is folded into `promotionDiscountSen`.
 */
export function freezeLines(priced: PricedCart): FrozenLine[] {
  return priced.lines.map((l) => ({
    unitPriceSen: l.unitPriceSen,
    promotionId: l.promotionId,
    promotionDiscountSen: l.promotionDiscountSen + l.cartDiscountSen,
  }));
}

export function priceCart(input: CartInput, ctx: PricingContext): PricedCart {
  assertConfig(ctx);
  const errors: PricingError[] = [];

  // 1–2. Validate lines and their manual discounts.
  const work: Work[] = [];
  const seenIds = new Set<string>();
  for (const l of input.lines) {
    // A reused lineId is a duplicate even when the first line with that id was itself rejected.
    if (seenIds.has(l.lineId)) {
      errors.push({ code: 'DUPLICATE_LINE', lineId: l.lineId });
      continue;
    }
    seenIds.add(l.lineId);
    // A line whose price was fixed when ordered (a table order, a pre-order) is paid as it was ordered: the item size may
    // since have been archived, and the rules for selling it no longer apply.
    const fixed = l.frozen !== undefined || l.fixedUnitPriceSen !== undefined;
    const known = fixed ? (ctx.allVariants ?? ctx.variants) : ctx.variants;
    const variant = Object.hasOwn(known, l.variantId) ? known[l.variantId] : undefined;
    if (!variant) {
      errors.push({ code: 'UNKNOWN_VARIANT', lineId: l.lineId });
      continue;
    }
    assertVariant(variant);
    if (!Number.isInteger(l.qty) || l.qty < 1 || l.qty > MAX_LINE_QTY) {
      errors.push({ code: 'BAD_QTY', lineId: l.lineId });
      continue;
    }
    let soldBy: SoldBy = variant.soldBy ?? 'unit';
    // A fixed line is weighed if it was weighed when ordered, whatever the item is now.
    if (fixed) soldBy = l.weightG === undefined ? 'unit' : soldBy === 'unit' ? 'kg' : soldBy;
    // Weighed variants: qty is 1 and the weight (whole grams) is required; unit variants take no weight.
    let weightG: number | null = null;
    if (soldBy !== 'unit') {
      if (l.weightG === undefined) {
        errors.push({ code: 'WEIGHT_REQUIRED', lineId: l.lineId });
        continue;
      }
      if (!isValidWeightG(l.weightG) || l.qty !== 1) {
        errors.push({ code: 'BAD_WEIGHT', lineId: l.lineId });
        continue;
      }
      weightG = l.weightG;
    } else if (l.weightG !== undefined) {
      errors.push({ code: 'BAD_WEIGHT', lineId: l.lineId });
      continue;
    }
    // Open price: the typed price must be a whole number of sen inside the variant's limits.
    const openPrice = fixed ? l.openPriceSen !== undefined : variant.openPrice === true;
    if (!fixed && openPrice) {
      if (l.openPriceSen === undefined) {
        errors.push({ code: 'PRICE_REQUIRED', lineId: l.lineId });
        continue;
      }
      if (!isNonNegInt(l.openPriceSen)) {
        errors.push({ code: 'BAD_PRICE', lineId: l.lineId });
        continue;
      }
      const lo = variant.openPriceMinSen ?? null;
      const hi = variant.openPriceMaxSen ?? null;
      if (lo !== null && l.openPriceSen < lo) {
        errors.push({ code: 'PRICE_BELOW_MIN', lineId: l.lineId, limit: lo });
        continue;
      }
      if (hi !== null && l.openPriceSen > hi) {
        errors.push({ code: 'PRICE_ABOVE_MAX', lineId: l.lineId, limit: hi });
        continue;
      }
    } else if (!fixed && l.openPriceSen !== undefined) {
      errors.push({ code: 'BAD_PRICE', lineId: l.lineId });
      continue;
    }
    if (!validAddons(l.addons)) {
      errors.push({ code: 'BAD_ADDON', lineId: l.lineId });
      continue;
    }
    const addons = l.addons ?? [];
    let manual: ManualDiscount | null = null;
    if (l.manualDiscount) {
      if (hasReason(l.manualDiscount)) manual = l.manualDiscount;
      else errors.push({ code: 'MANUAL_REASON_REQUIRED', lineId: l.lineId });
    }
    const frozen = l.frozen ?? null;
    if (frozen) assertFrozen(l.lineId, frozen, l.qty);
    const addonSum = addons.reduce((s, a) => s + a.priceSen, 0);
    const base =
      weightG !== null ? weightAmountSen(variant.priceSen, weightG, soldBy) : openPrice ? (l.openPriceSen as Sen) : variant.priceSen;
    const unitPrice = frozen ? frozen.unitPriceSen : (l.fixedUnitPriceSen ?? base + addonSum);
    work.push({
      lineId: l.lineId,
      variant,
      qty: l.qty,
      addons,
      gross: assertSen(unitPrice * l.qty),
      manual,
      frozen,
      unitPrice,
      promotionId: frozen ? frozen.promotionId : null,
      promotionDiscount: frozen ? frozen.promotionDiscountSen : 0,
      cartPromoShare: 0,
      voucherShare: 0,
      manualDiscount: 0,
      cartManualShare: 0,
      weightG,
      soldBy,
      rateSen: weightG !== null ? variant.priceSen : null,
      unitCost: weightG !== null ? weightAmountSen(variant.costSen, weightG, soldBy) : variant.costSen,
      openPrice,
      fixed,
      pointsShare: 0,
    });
  }

  // Quantity limits per item across the bill (grams for a weighed item), shown on the item's first line. They are checked
  // when ordering, never when an order is paid.
  if (ctx.itemLimits) {
    const totals = new Map<string, { units: number; lineId: string }>();
    for (const w of work) {
      if (w.fixed) continue;
      const t = totals.get(w.variant.itemId) ?? { units: 0, lineId: w.lineId };
      t.units += w.weightG ?? w.qty;
      totals.set(w.variant.itemId, t);
    }
    for (const [itemId, t] of totals) {
      const lim = Object.hasOwn(ctx.itemLimits, itemId) ? ctx.itemLimits[itemId] : undefined;
      if (!lim) continue;
      if (lim.minQty !== null && t.units < lim.minQty) {
        errors.push({ code: 'QTY_BELOW_MIN', lineId: t.lineId, itemId, limit: lim.minQty });
      } else if (lim.maxQty !== null && t.units > lim.maxQty) {
        errors.push({ code: 'QTY_ABOVE_MAX', lineId: t.lineId, itemId, limit: lim.maxQty });
      }
    }
  }

  // 3. Promotions.
  // Frozen lines keep their key-in promotion discount and take no part in promotion matching.
  const live = work.filter((w) => w.frozen === null);
  const optimizerLines: OptimizerLine[] = live.map((w) => ({
    lineId: w.lineId,
    variantId: w.variant.id,
    categoryId: w.variant.categoryId,
    unitPriceSen: w.unitPrice,
    qty: w.qty,
    eligible: !w.variant.isClearance && w.manual === null && w.weightG === null,
  }));
  // A minimum spend is tested against the whole bill before any discount: every valid line counts, add-ons included.
  const billSubtotal = work.reduce((sum, w) => sum + w.gross, 0);
  const choice = choosePromotions(optimizerLines, input.noPromotions ? [] : ctx.promotions, ctx.now, ctx.campaigns, billSubtotal);
  // Copied as is: the optimiser gives the id only to lines that contributed to the group,
  // and such a line keeps it even when its share is 0.
  for (const w of live) {
    const p = choice.perLine[w.lineId];
    if (p) {
      w.promotionId = p.promotionId;
      w.promotionDiscount = p.discountSen;
    }
  }
  if (choice.cartPromotionId !== null) {
    const eligible = live.filter((_, i) => (optimizerLines[i] as OptimizerLine).eligible);
    split(choice.cartDiscountSen, eligible).forEach((s, i) => {
      (eligible[i] as Work).cartPromoShare = s;
    });
  }

  // 4. Voucher, on the total after promotions and before manual discounts.
  let voucherCode: string | null = null;
  if (input.voucherCode !== null) {
    const base = work.reduce((s, w) => s + remainingOf(w), 0);
    const result = evaluateVoucher(
      input.voucherCode,
      ctx.vouchers,
      ctx.now,
      base,
      work.map((w) => w.variant.id),
      ctx.variants,
    );
    if (!result.ok) {
      errors.push(
        result.minSpendSen !== undefined ? { code: result.code, minSpendSen: result.minSpendSen } : { code: result.code },
      );
    } else if (result.freeVariantId !== null) {
      // Credit the matching line with the largest remaining amount (ties: lower index).
      // If every matching line is already at 0, the voucher is not applied (no error).
      let target: Work | null = null;
      for (const w of work) {
        if (w.variant.id !== result.freeVariantId) continue;
        if (target === null || remainingOf(w) > remainingOf(target)) target = w;
      }
      const share = target === null ? 0 : Math.min(result.discountSen, remainingOf(target));
      if (target !== null && share > 0) {
        target.voucherShare = share;
        voucherCode = normalizeVoucherCode(input.voucherCode);
      }
    } else {
      voucherCode = normalizeVoucherCode(input.voucherCode);
      split(result.discountSen, work).forEach((s, i) => {
        (work[i] as Work).voucherShare = s;
      });
    }
  }

  // 5. Line manual discounts.
  for (const w of work) {
    if (w.manual) w.manualDiscount = manualAmount(w.manual, remainingOf(w));
  }

  // 6. Cart manual discount.
  const cm = input.cartManualDiscount;
  if (cm) {
    if (!hasReason(cm)) {
      errors.push({ code: 'MANUAL_REASON_REQUIRED' });
    } else {
      const current = work.reduce((s, w) => s + remainingOf(w), 0);
      split(manualAmount(cm, current), work).forEach((s, i) => {
        (work[i] as Work).cartManualShare = s;
      });
    }
  }

  // 6b. A member's points redemption: a bill-level discount applied last, after promotions, the voucher and the manual
  // discounts, over the lines by what is left of each. It never takes more than what is left of the bill.
  const pd = input.pointsDiscountSen ?? 0;
  if (!Number.isInteger(pd) || pd < 0) throw new RangeError(`pointsDiscountSen must be an integer >= 0, got ${pd}`);
  if (pd > 0) {
    const left = work.reduce((sum, w) => sum + remainingOf(w), 0);
    split(Math.min(pd, Math.max(0, left)), work).forEach((s, i) => {
      (work[i] as Work).pointsShare = s;
    });
  }

  // 7–8. Net and SST per line.
  const shopSstBp = ctx.sst.enabled ? ctx.sst.rateBp : 0;
  const nonSst = new Set(ctx.nonSstItemIds ?? []);
  const lines: PricedLine[] = work.map((w) => {
    const netSen = Math.max(0, remainingOf(w));
    const sstRateBp = nonSst.has(w.variant.itemId) ? 0 : shopSstBp;
    return {
      lineId: w.lineId,
      variantId: w.variant.id,
      qty: w.qty,
      unitPriceSen: w.unitPrice,
      unitCostSen: w.unitCost,
      grossSen: w.gross,
      promotionId: w.promotionId,
      promotionDiscountSen: w.promotionDiscount,
      manualDiscountSen: w.manualDiscount,
      cartDiscountSen: w.cartPromoShare + w.voucherShare + w.cartManualShare + w.pointsShare,
      netSen,
      sstRateBp,
      sstSen: percentOf(netSen, sstRateBp),
      addons: w.addons,
      ...(w.weightG !== null ? { weightG: w.weightG, soldBy: w.soldBy, rateSen: w.rateSen as Sen } : {}),
      ...(w.openPrice ? { openPrice: true } : {}),
    };
  });

  // 9. Totals and cash rounding.
  const sum = (f: (w: Work) => Sen): Sen => work.reduce((s, w) => s + f(w), 0);
  const netSen = lines.reduce((s, l) => s + l.netSen, 0);
  const charge = serviceChargeFor(netSen, input.orderType ?? 'takeaway', ctx.serviceCharge, shopSstBp);
  const sstSen = lines.reduce((s, l) => s + l.sstSen, 0) + charge.sstSen;
  const totalBeforeRoundingSen = netSen + charge.chargeSen + sstSen;
  const { roundedSen, adjustmentSen } =
    (input.paymentKind ?? (input.paymentMethod === null ? null : legacyKindOf(input.paymentMethod))) === 'cash'
      ? roundCash(totalBeforeRoundingSen)
      : { roundedSen: totalBeforeRoundingSen, adjustmentSen: 0 };

  // 10. Summary.
  const ids = new Set<string>();
  for (const w of work) if (w.promotionId !== null && w.frozen === null) ids.add(w.promotionId);
  if (choice.cartPromotionId !== null) ids.add(choice.cartPromotionId);

  return {
    lines,
    subtotalSen: sum((w) => w.gross),
    promotionDiscountSen: sum((w) => w.promotionDiscount + w.cartPromoShare),
    voucherDiscountSen: sum((w) => w.voucherShare),
    manualDiscountSen: sum((w) => w.manualDiscount + w.cartManualShare),
    pointsDiscountSen: sum((w) => w.pointsShare),
    sstSen,
    ...(charge.chargeSen > 0 ? { serviceChargeSen: charge.chargeSen, serviceChargeSstSen: charge.sstSen } : {}),
    totalBeforeRoundingSen,
    roundingAdjustmentSen: adjustmentSen,
    totalSen: roundedSen,
    appliedPromotionIds: [...ids].sort(),
    cartPromotionId: choice.cartPromotionId,
    voucherCode,
    errors,
  };
}
