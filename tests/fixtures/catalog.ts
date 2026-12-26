import { discountTypeOf } from '../../src/domain/promotions/schedule';
import type { Campaign, PricingContext, Promotion, PromotionRule, PromotionScope, Variant } from '../../src/domain/types';

/** A campaign open all of Nov 2026 (MYT), all time, for everyone; override what a test needs. */
export function makeCampaign(over: Partial<Campaign> = {}): Campaign {
  return {
    id: 'c1',
    name: 'Campaign',
    description: '',
    triggerType: 'making_order',
    startsAt: '2026-11-01T00:00:00+08:00',
    endsAt: '2026-12-01T00:00:00+08:00',
    timeLimitationType: 'all_time',
    daysOfWeek: null,
    startTime: null,
    endTime: null,
    targetAudienceType: 'all',
    targetAudienceConfig: {},
    locationScope: 'all',
    locationIds: [],
    promotionImage: null,
    active: true,
    isDraft: false,
    createdAt: '2026-10-01T00:00:00.000Z',
    ...over,
  };
}

/** A condition in campaign c1 (see makeCampaign); its discount type follows from the rule and scope. */
export function makeCondition(id: string, rule: PromotionRule, scope: PromotionScope, over: Partial<Promotion> = {}): Promotion {
  const base = { rule, scope };
  return {
    id,
    campaignId: 'c1',
    name: id,
    discountType: discountTypeOf(base)!,
    displayOrder: 0,
    optionalSettings: {},
    ...base,
    ...over,
  };
}

function v(
  id: string,
  categoryId: string,
  name: string,
  priceSen: number,
  costSen: number,
  extra: Partial<Variant> = {},
): Variant {
  const itemId = id === 'croissantClr' ? 'croissant' : id === 'cake6' || id === 'cake8' ? 'cake' : id;
  return {
    id,
    sku: id.toUpperCase(),
    itemId,
    categoryId,
    name,
    priceSen,
    costSen,
    lowStockThreshold: 5,
    isClearance: false,
    clearanceOfVariantId: null,
    active: true,
    ...extra,
  };
}

export const variants: Record<string, Variant> = {
  croissant: v('croissant', 'pastry', 'Butter Croissant', 450, 150),
  muffin: v('muffin', 'pastry', 'Chocolate Muffin', 550, 200),
  cake6: v('cake6', 'cake', 'Cake 6"', 6800, 2500),
  cake8: v('cake8', 'cake', 'Cake 8"', 9800, 3500),
  giftboxM: v('giftboxM', 'giftbox', 'Gift Box M', 4500, 2000),
  croissantClr: v('croissantClr', 'pastry', 'Butter Croissant (Clearance)', 200, 150, {
    isClearance: true,
    clearanceOfVariantId: 'croissant',
  }),
};

/** Fresh context each call (12:00 MYT, a Friday), so tests never share mutable state. */
export function makeCtx(overrides: Partial<PricingContext> = {}): PricingContext {
  return {
    variants: Object.fromEntries(Object.entries(variants).map(([k, val]) => [k, { ...val }])),
    promotions: [],
    campaigns: [makeCampaign()],
    vouchers: [],
    now: new Date('2026-11-20T04:00:00Z'),
    sst: { enabled: false, rateBp: 600 },
    ...overrides,
  };
}
