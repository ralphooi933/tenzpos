import type { Sen, BasisPoints } from './money';

/**
 * A payment type's id (payment_types.id). The four ids every shop started with are 'cash', 'duitnow', 'tng' and
 * 'card'; a shop can add its own, so this is any string. What the type DOES (rounding, drawer) comes from its kind.
 */
export type PaymentMethod = string;

/** What a payment type is. 'store_credit' is reserved for the members build; the back office does not offer it yet. */
export type PaymentKind = 'cash' | 'card' | 'ewallet' | 'bank_transfer' | 'other' | 'store_credit';

/** How a variant is priced: per unit, or per kilogram / per 100 g (its stock is then in grams). */
export type SoldBy = 'unit' | 'kg' | '100g';

export type OrderType = 'takeaway' | 'dine_in' | 'delivery';

export interface ServiceChargeConfig {
  rateBp: BasisPoints;
  /** Order types the charge applies to. */
  orderTypes: OrderType[];
  /** Charge SST (at the shop's rate) on the service charge too. */
  sstOnCharge: boolean;
}

export interface Variant {
  id: string;
  sku: string;
  itemId: string;
  categoryId: string;
  name: string;
  priceSen: Sen;
  costSen: Sen;
  lowStockThreshold: number;
  isClearance: boolean;
  clearanceOfVariantId: string | null;
  active: boolean;
  /** The cashier types the price at the counter (within openPriceMinSen..openPriceMaxSen when set). Absent = false. */
  openPrice?: boolean;
  openPriceMinSen?: Sen | null;
  openPriceMaxSen?: Sen | null;
  /** 'kg' or '100g': priceSen is the price of that weight and the counter asks for the weight. Absent = 'unit'. */
  soldBy?: SoldBy;
  /**
   * Made to order: its recipe uses ingredients when it is sold, so it has no finished-goods stock to count. The counter shows no
   * Low or Negative flag for it. A plain flag; the tablet never receives a recipe or an ingredient.
   */
  madeToOrder?: boolean;
}

/** An extra a customer can add to an item (Milk +RM1). Priced on top of the item's variant. */
export interface ItemAddon {
  id: string;
  itemId: string;
  name: string;
  priceSen: Sen;
  sortOrder: number;
  active: boolean;
}

/** What a bxgy reward unit gets: free, a percentage off its price, or a fixed price (RM) for the unit. */
export type BxgyReward = { type: 'free' } | { type: 'percent'; bp: BasisPoints } | { type: 'fixed_price'; sen: Sen };

/** One slot of a fixed combo: a unit of any of these variants or categories fills it. */
export interface ComboSlot {
  variantIds: string[];
  categoryIds: string[];
}

export type PromotionRule =
  | { type: 'percent_off'; bp: BasisPoints }
  | { type: 'amount_off'; sen: Sen } // item scope: per unit; cart scope: once per sale
  | { type: 'fixed_price'; sen: Sen } // item scope only: per unit ("use different price")
  /** Buy X get Y, mixed: any X+Y units from the scope, the cheapest Y get the reward. */
  | { type: 'buy_x_get_y'; buyQty: number; getQty: number; reward?: BxgyReward }
  /** Buy X get Y of the same variant: X+Y units of one variant, the cheapest Y of them get the reward. */
  | { type: 'bxgy_same'; buyQty: number; getQty: number; reward: BxgyReward }
  /** Buy X from the scope (set A), the reward goes on Y units from the reward set (set B) that are in the cart. */
  | {
      type: 'bxgy_different';
      buyQty: number;
      getQty: number;
      reward: BxgyReward;
      rewardVariantIds: string[];
      rewardCategoryIds: string[];
    }
  | { type: 'bundle_price'; qty: number; sen: Sen } // combo "any N from the scope for RM X"
  /** Fixed combo: one unit for each slot, together for RM X. The scope is not used. */
  | { type: 'combo_fixed'; slots: ComboSlot[]; sen: Sen };

export type PromotionScope = { kind: 'cart' } | { kind: 'items'; variantIds: string[]; categoryIds: string[] };

export type DiscountType =
  | 'bill_discount'
  | 'item_discount'
  | 'bxgy_same'
  | 'bxgy_different'
  | 'bxgy_mixed'
  | 'combo'
  | 'different_price';

export const DISCOUNT_TYPES: readonly DiscountType[] = [
  'bill_discount',
  'item_discount',
  'bxgy_same',
  'bxgy_different',
  'bxgy_mixed',
  'combo',
  'different_price',
];

/** Optional per-condition limits. Each is a positive integer when present. */
export interface OptionalSettings {
  /** The reward applies at most this many times per bill (groups; for per-unit rules, units). Ignored by a bill discount. */
  maxSets?: number;
  /** Applies only when the bill subtotal before any discount (add-ons included) is at least this. */
  minSpendSen?: Sen;
  /** This condition's total discount per bill is at most this. */
  capSen?: Sen;
}

/**
 * A discount condition: one discount inside a campaign. It runs on the campaign's schedule.
 * Its configuration is `rule` + `scope`, which must agree with `discountType` (see validateCondition).
 */
export interface Promotion {
  id: string;
  campaignId: string;
  name: string;
  discountType: DiscountType;
  displayOrder: number;
  rule: PromotionRule;
  scope: PromotionScope;
  optionalSettings: OptionalSettings;
}

export type CampaignTrigger = 'making_order';
export type TimeLimitationType = 'all_time' | 'custom';
export type TargetAudienceType = 'all' | 'member_segment' | 'custom';
export type LocationScope = 'all' | 'selected';

/** A named, scheduled group of discount conditions (see Promotion). */
export interface Campaign {
  id: string;
  name: string;
  description: string;
  triggerType: CampaignTrigger;
  startsAt: string; // ISO instant; active in [startsAt, endsAt)
  endsAt: string | null; // null = never ends
  /** 'custom' uses daysOfWeek and the daily window; 'all_time' ignores them (and they are null). */
  timeLimitationType: TimeLimitationType;
  daysOfWeek: number[] | null; // 0=Sun..6=Sat, MYT; null = every day
  startTime: string | null; // 'HH:MM' MYT, [start, end); both null = all day
  endTime: string | null;
  /** Saved only: the till applies a campaign for 'all' customers and treats the others as not applicable. */
  targetAudienceType: TargetAudienceType;
  targetAudienceConfig: Record<string, unknown>;
  /** Saved only: there is one shop. */
  locationScope: LocationScope;
  locationIds: string[];
  promotionImage: string | null;
  active: boolean;
  isDraft: boolean;
  createdAt: string;
}

export type CampaignStatus = 'draft' | 'disabled' | 'scheduled' | 'active' | 'expired';

export type VoucherKind =
  | { type: 'amount'; sen: Sen }
  | { type: 'percent'; bp: BasisPoints }
  | { type: 'free_item'; variantId: string };

export interface Voucher {
  code: string;
  kind: VoucherKind;
  minSpendSen: Sen;
  expiresAt: string | null;
  maxUses: number;
  usedCount: number;
  active: boolean;
}

export type ManualDiscount = ({ kind: 'percent'; bp: BasisPoints } | { kind: 'amount'; sen: Sen }) & {
  reason: string;
};

/**
 * A line price frozen at pre-order key-in. `promotionDiscountSen` is the line's whole promotion
 * discount, including its share of any cart promotion at that time.
 */
export interface FrozenLine {
  unitPriceSen: Sen;
  promotionId: string | null;
  promotionDiscountSen: Sen;
}

/** An add-on picked for a cart line, copied from the catalog when it was added (name and price at that moment). */
export interface CartAddon {
  addonId: string;
  name: string;
  priceSen: Sen;
}

export interface CartLineInput {
  lineId: string;
  variantId: string;
  qty: number;
  manualDiscount: ManualDiscount | null;
  /** Add-ons picked for this line. Each unit costs the variant price plus these prices. Absent = none. */
  addons?: CartAddon[];
  /** When set, the catalog price and promotions are ignored for this line. */
  frozen?: FrozenLine;
  /** A table order line: the unit price (add-ons in it) fixed when it was added. Promotions still apply. */
  fixedUnitPriceSen?: Sen;
  /** Open-price variant: the price the cashier typed, in sen. */
  openPriceSen?: Sen;
  /** Variant sold by weight: the weight in whole grams. qty must be 1. */
  weightG?: number;
}

export interface CartInput {
  lines: CartLineInput[];
  cartManualDiscount: ManualDiscount | null;
  voucherCode: string | null;
  /** The payment type id. */
  paymentMethod: PaymentMethod | null;
  /** The chosen payment type's kind. Only 'cash' is rounded to 5 sen. Absent: the id 'cash' is cash, anything else is not. */
  paymentKind?: PaymentKind | null;
  /**
   * The bill discount a member's points redemption is worth, in sen. Applied last, after promotions, the voucher and the
   * manual discounts, and capped at what is left of the bill. The caller works it out from the points (src/domain/loyalty.ts).
   */
  pointsDiscountSen?: Sen;
  /** The member on the sale (for the loyalty record; pricing itself ignores it). */
  memberId?: string | null;
  /** Points the member redeems on this sale. */
  redeemPoints?: number;
  /** Absent = takeaway. */
  orderType?: OrderType;
  /** A table order takes no promotions yet. */
  noPromotions?: boolean;
}

export interface PricingContext {
  variants: Record<string, Variant>;
  /** Every item size, archived ones too: prices lines fixed when ordered. Absent = `variants`. */
  allVariants?: Record<string, Variant>;
  promotions: Promotion[];
  /** Campaigns the promotions may belong to; a promotion whose campaign is missing here is not active. */
  campaigns?: Campaign[];
  vouchers: Voucher[];
  now: Date;
  sst: { enabled: boolean; rateBp: BasisPoints };
  /** The order types switched on. Absent = only takeaway. */
  orderTypes?: OrderType[];
  /** Absent = the shop charges no service charge. */
  serviceCharge?: ServiceChargeConfig;
  /** Items that never carry SST (item.sstApplicable === false). Absent = every item follows the shop setting. */
  nonSstItemIds?: string[];
  /** Per-item limits on the quantity of one bill (units; grams for a weighed item). Absent = no limits. */
  itemLimits?: Record<string, { minQty: number | null; maxQty: number | null }>;
}

export type PricingErrorCode =
  | 'UNKNOWN_VARIANT'
  | 'BAD_QTY'
  | 'BAD_ADDON'
  | 'DUPLICATE_LINE'
  | 'MANUAL_REASON_REQUIRED'
  | 'VOUCHER_NOT_FOUND'
  | 'VOUCHER_INVALID'
  | 'VOUCHER_INACTIVE'
  | 'VOUCHER_EXPIRED'
  | 'VOUCHER_USED_UP'
  | 'VOUCHER_MIN_SPEND'
  | 'VOUCHER_ITEM_NOT_IN_CART'
  | 'WEIGHT_REQUIRED'
  | 'BAD_WEIGHT'
  | 'PRICE_REQUIRED'
  | 'BAD_PRICE'
  | 'PRICE_BELOW_MIN'
  | 'PRICE_ABOVE_MAX'
  | 'QTY_BELOW_MIN'
  | 'QTY_ABOVE_MAX';

export interface PricingError {
  code: PricingErrorCode;
  lineId?: string;
  /** Set for VOUCHER_MIN_SPEND: the minimum spend that was not met. */
  minSpendSen?: Sen;
  /** Set for PRICE_BELOW_MIN / PRICE_ABOVE_MAX: the limit in sen. For QTY_BELOW_MIN / QTY_ABOVE_MAX: the limit in units (grams when weighed). */
  limit?: number;
  /** Set for QTY_BELOW_MIN / QTY_ABOVE_MAX: the item. */
  itemId?: string;
}

export interface PricedLine {
  lineId: string;
  variantId: string;
  qty: number;
  /** Variant price plus the add-ons' prices (or the frozen price). */
  unitPriceSen: Sen;
  unitCostSen: Sen;
  grossSen: Sen;
  promotionId: string | null;
  promotionDiscountSen: Sen;
  manualDiscountSen: Sen;
  cartDiscountSen: Sen; // this line's share of the cart promo, voucher and cart manual discount
  netSen: Sen;
  /** SST rate applied to this line: ctx.sst.rateBp when SST is on and the item is not SST-exempt, else 0. */
  sstRateBp: BasisPoints;
  sstSen: Sen;
  /** The line's add-ons, already counted in unitPriceSen. Rows stored before add-ons existed lack it: read as []. */
  addons?: CartAddon[];
  /**
   * Sold by weight: the weight in grams, the variant's price per kg or per 100 g in `rateSen`. qty is 1 and
   * unitPriceSen is the price of the whole weight, so every amount formula stays qty x unit price.
   * Stock leaves by `weightG` grams (see saleStockQty).
   */
  weightG?: number;
  soldBy?: SoldBy;
  rateSen?: Sen;
  /** The price was typed by the cashier (an open-price variant). */
  openPrice?: boolean;
}

export interface PricedCart {
  lines: PricedLine[];
  subtotalSen: Sen;
  promotionDiscountSen: Sen;
  voucherDiscountSen: Sen;
  manualDiscountSen: Sen;
  /** The points redemption (a bill-level discount, applied after the others). Absent on sales from before members existed: read as 0. */
  pointsDiscountSen?: Sen;
  /** All SST on the bill: the lines' plus the service charge's. */
  sstSen: Sen;
  /** Set only when the bill carries a service charge; absent reads as 0. */
  serviceChargeSen?: Sen;
  /** SST on the service charge (included in sstSen). Set with serviceChargeSen. */
  serviceChargeSstSen?: Sen;
  totalBeforeRoundingSen: Sen;
  roundingAdjustmentSen: Sen;
  totalSen: Sen;
  appliedPromotionIds: string[];
  cartPromotionId: string | null;
  voucherCode: string | null;
  errors: PricingError[];
}
