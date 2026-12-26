import { describe, it, expect } from 'vitest';
import {
  campaignStatus,
  discountTypeOf,
  isCampaignActive,
  isPromotionActive,
  validateCampaign,
  validateCondition,
} from '../../../src/domain/promotions/schedule';
import type { Campaign, Promotion, PromotionScope } from '../../../src/domain/types';
import { makeCampaign, makeCondition } from '../../fixtures/catalog';

const at = (s: string) => new Date(s);
const base = { startsAt: '2026-11-10T00:00:00+08:00', endsAt: '2026-11-20T00:00:00+08:00' };
const campaign = (over: Partial<Campaign> = {}): Campaign => makeCampaign({ ...base, ...over });
const custom = (over: Partial<Campaign>): Campaign => campaign({ timeLimitationType: 'custom', ...over });

describe('isCampaignActive', () => {
  it('is active at start and inactive at end', () => {
    expect(isCampaignActive(campaign(), at('2026-11-10T00:00:00+08:00'))).toBe(true);
    expect(isCampaignActive(campaign(), at('2026-11-09T23:59:59+08:00'))).toBe(false);
    expect(isCampaignActive(campaign(), at('2026-11-20T00:00:00+08:00'))).toBe(false);
  });
  it('never ends when endsAt is null', () => {
    expect(isCampaignActive(campaign({ endsAt: null }), at('2030-01-01T00:00:00+08:00'))).toBe(true);
    expect(isCampaignActive(campaign({ endsAt: null }), at('2026-11-09T23:59:59+08:00'))).toBe(false);
  });
  it('is inactive when switched off or a draft', () => {
    expect(isCampaignActive(campaign({ active: false }), at('2026-11-12T12:00:00+08:00'))).toBe(false);
    expect(isCampaignActive(campaign({ isDraft: true }), at('2026-11-12T12:00:00+08:00'))).toBe(false);
  });
  it('honours days of week (MYT) and the daily window [start, end) when custom', () => {
    const c = custom({ daysOfWeek: [1], startTime: '17:00', endTime: '19:00' }); // 2026-11-16 is a Monday
    expect(isCampaignActive(c, at('2026-11-16T17:00:00+08:00'))).toBe(true);
    expect(isCampaignActive(c, at('2026-11-16T18:59:00+08:00'))).toBe(true);
    expect(isCampaignActive(c, at('2026-11-16T19:00:00+08:00'))).toBe(false);
    expect(isCampaignActive(c, at('2026-11-16T16:59:00+08:00'))).toBe(false);
    expect(isCampaignActive(c, at('2026-11-17T18:00:00+08:00'))).toBe(false);
  });
  it('ignores days and window when all_time', () => {
    const c = campaign({ daysOfWeek: [1], startTime: '17:00', endTime: '19:00' });
    expect(isCampaignActive(c, at('2026-11-17T08:00:00+08:00'))).toBe(true);
  });
  it('fails closed on a half-set window or malformed dates', () => {
    expect(isCampaignActive(custom({ startTime: '09:00' }), at('2026-11-12T12:00:00+08:00'))).toBe(false);
    expect(isCampaignActive(custom({ endTime: '19:00' }), at('2026-11-12T12:00:00+08:00'))).toBe(false);
    expect(isCampaignActive(campaign({ startsAt: 'nope' }), at('2026-11-12T12:00:00+08:00'))).toBe(false);
    expect(isCampaignActive(campaign({ startsAt: '2026-11-10T00:00:00' }), at('2026-11-12T12:00:00+08:00'))).toBe(false);
    expect(isCampaignActive(campaign({ endsAt: '2026-11-20' }), at('2026-11-12T12:00:00+08:00'))).toBe(false);
  });
  it('applies only for everyone: a member or custom audience is not applicable', () => {
    const noon = at('2026-11-12T12:00:00+08:00');
    expect(isCampaignActive(campaign({ targetAudienceType: 'all' }), noon)).toBe(true);
    expect(isCampaignActive(campaign({ targetAudienceType: 'member_segment' }), noon)).toBe(false);
    expect(isCampaignActive(campaign({ targetAudienceType: 'custom' }), noon)).toBe(false);
  });
  it('ignores the location', () => {
    expect(isCampaignActive(campaign({ locationScope: 'selected', locationIds: ['kl'] }), at('2026-11-12T12:00:00+08:00'))).toBe(true);
  });
});

describe('campaignStatus', () => {
  const noon = at('2026-11-12T12:00:00+08:00');
  it('is Active inside the dates', () => {
    expect(campaignStatus(campaign(), noon)).toBe('active');
  });
  it('is Draft before anything else', () => {
    expect(campaignStatus(campaign({ isDraft: true, active: false }), noon)).toBe('draft');
    expect(campaignStatus(campaign({ isDraft: true, startsAt: '2027-01-01T00:00:00+08:00' }), noon)).toBe('draft');
  });
  it('is Disabled when off, even if scheduled or expired', () => {
    expect(campaignStatus(campaign({ active: false }), noon)).toBe('disabled');
    expect(campaignStatus(campaign({ active: false, endsAt: '2026-11-11T00:00:00+08:00' }), noon)).toBe('disabled');
  });
  it('is Scheduled before the start, Expired from the end', () => {
    expect(campaignStatus(campaign(), at('2026-11-09T23:59:59+08:00'))).toBe('scheduled');
    expect(campaignStatus(campaign(), at('2026-11-20T00:00:00+08:00'))).toBe('expired');
    expect(campaignStatus(campaign(), at('2026-11-19T23:59:59+08:00'))).toBe('active');
  });
  it('never expires without an end date', () => {
    expect(campaignStatus(campaign({ endsAt: null }), at('2040-01-01T00:00:00+08:00'))).toBe('active');
    expect(campaignStatus(campaign({ endsAt: null }), at('2026-01-01T00:00:00+08:00'))).toBe('scheduled');
  });
  it('does not look at the daily window', () => {
    expect(campaignStatus(custom({ startTime: '17:00', endTime: '19:00' }), noon)).toBe('active');
  });
});

describe('isPromotionActive', () => {
  const cond = makeCondition('p1', { type: 'percent_off', bp: 1000 }, { kind: 'cart' });
  const noon = at('2026-11-12T12:00:00+08:00');
  it('runs while its campaign does', () => {
    expect(isPromotionActive(cond, noon, [campaign()])).toBe(true);
  });
  it('stops when the campaign is off, a draft, outside its dates or hours', () => {
    expect(isPromotionActive(cond, noon, [campaign({ active: false })])).toBe(false);
    expect(isPromotionActive(cond, noon, [campaign({ isDraft: true })])).toBe(false);
    expect(isPromotionActive(cond, at('2026-11-25T12:00:00+08:00'), [campaign()])).toBe(false);
    expect(isPromotionActive(cond, noon, [custom({ startTime: '13:00', endTime: '14:00' })])).toBe(false);
  });
  it('fails closed when the campaign is missing', () => {
    expect(isPromotionActive(cond, noon, [campaign({ id: 'other' })])).toBe(false);
    expect(isPromotionActive(cond, noon)).toBe(false);
  });
});

const items: PromotionScope = { kind: 'items', variantIds: ['v1'], categoryIds: [] };
const cond = (over: Partial<Promotion> = {}): Promotion =>
  makeCondition('p1', { type: 'percent_off', bp: 1000 }, { kind: 'cart' }, over);
const typed = (rule: Promotion['rule'], scope: Promotion['scope'], over: Partial<Promotion> = {}): Promotion =>
  makeCondition('p1', rule, scope, over);

describe('validateCondition', () => {
  it('accepts a valid condition of every type', () => {
    const free = { type: 'free' } as const;
    const ok: Promotion[] = [
      cond(),
      typed({ type: 'amount_off', sen: 100 }, { kind: 'cart' }),
      typed({ type: 'percent_off', bp: 500 }, items),
      typed({ type: 'fixed_price', sen: 0 }, items),
      typed({ type: 'buy_x_get_y', buyQty: 2, getQty: 1 }, items),
      typed({ type: 'buy_x_get_y', buyQty: 2, getQty: 1, reward: { type: 'percent', bp: 5000 } }, items),
      typed({ type: 'bxgy_same', buyQty: 2, getQty: 1, reward: free }, items),
      typed({ type: 'bxgy_same', buyQty: 1, getQty: 1, reward: { type: 'fixed_price', sen: 100 } }, items),
      typed(
        { type: 'bxgy_different', buyQty: 1, getQty: 1, reward: free, rewardVariantIds: ['v2'], rewardCategoryIds: [] },
        items,
      ),
      typed({ type: 'bundle_price', qty: 3, sen: 1000 }, items),
      typed(
        { type: 'combo_fixed', sen: 600, slots: [{ variantIds: ['v1'], categoryIds: [] }, { variantIds: [], categoryIds: ['c'] }] },
        { kind: 'items', variantIds: [], categoryIds: [] },
      ),
      cond({ optionalSettings: { maxSets: 2, minSpendSen: 1000, capSen: 500 } }),
    ];
    for (const p of ok) expect(validateCondition(p), `${p.discountType} ${p.rule.type}`).toEqual([]);
  });

  const free = { type: 'free' } as const;
  const invalid: Array<[string, Promotion]> = [
    ['no campaign', cond({ campaignId: '' })],
    ['unknown discount type', cond({ discountType: 'nope' as Promotion['discountType'] })],
    ['type that does not fit the rule', cond({ discountType: 'item_discount' })],
    ['fixed_price on cart', typed({ type: 'fixed_price', sen: 100 }, { kind: 'cart' })],
    ['buy_x_get_y on cart', typed({ type: 'buy_x_get_y', buyQty: 1, getQty: 1 }, { kind: 'cart' })],
    ['bp 0', cond({ rule: { type: 'percent_off', bp: 0 } })],
    ['bp 10001', cond({ rule: { type: 'percent_off', bp: 10001 } })],
    ['fractional bp', cond({ rule: { type: 'percent_off', bp: 10.5 } })],
    ['zero amount off', cond({ rule: { type: 'amount_off', sen: 0 } })],
    ['negative sen', cond({ rule: { type: 'amount_off', sen: -1 } })],
    ['negative display order', cond({ displayOrder: -1 })],
    ['items scope empty', typed({ type: 'percent_off', bp: 100 }, { kind: 'items', variantIds: [], categoryIds: [] })],
    ['buyQty 0', typed({ type: 'buy_x_get_y', buyQty: 0, getQty: 1 }, items)],
    ['getQty fractional', typed({ type: 'buy_x_get_y', buyQty: 1, getQty: 1.5 }, items)],
    ['bad reward percent', typed({ type: 'bxgy_same', buyQty: 1, getQty: 1, reward: { type: 'percent', bp: 0 } }, items)],
    ['negative reward price', typed({ type: 'bxgy_same', buyQty: 1, getQty: 1, reward: { type: 'fixed_price', sen: -1 } }, items)],
    ['missing reward', typed({ type: 'bxgy_same', buyQty: 1, getQty: 1 } as never, items)],
    [
      'different with empty reward set',
      typed({ type: 'bxgy_different', buyQty: 1, getQty: 1, reward: free, rewardVariantIds: [], rewardCategoryIds: [] }, items),
    ],
    [
      'different with empty buy set',
      typed(
        { type: 'bxgy_different', buyQty: 1, getQty: 1, reward: free, rewardVariantIds: ['v2'], rewardCategoryIds: [] },
        { kind: 'items', variantIds: [], categoryIds: [] },
      ),
    ],
    ['bundle qty 0', typed({ type: 'bundle_price', qty: 0, sen: 100 }, items)],
    ['bundle negative price', typed({ type: 'bundle_price', qty: 2, sen: -5 }, items)],
    ['combo with one slot', typed({ type: 'combo_fixed', sen: 100, slots: [{ variantIds: ['v1'], categoryIds: [] }] }, items)],
    [
      'combo with an empty slot',
      typed(
        { type: 'combo_fixed', sen: 100, slots: [{ variantIds: ['v1'], categoryIds: [] }, { variantIds: [], categoryIds: [] }] },
        items,
      ),
    ],
    ['maxSets 0', cond({ optionalSettings: { maxSets: 0 } })],
    ['fractional min spend', cond({ optionalSettings: { minSpendSen: 1.5 } })],
    ['cap 0', cond({ optionalSettings: { capSen: 0 } })],
  ];
  it.each(invalid)('rejects %s', (_name, p) => {
    expect(validateCondition(p).length).toBeGreaterThanOrEqual(1);
  });
});

describe('discountTypeOf', () => {
  it('maps rule and scope to the type, and null when none fits', () => {
    expect(discountTypeOf({ rule: { type: 'percent_off', bp: 1 }, scope: { kind: 'cart' } })).toBe('bill_discount');
    expect(discountTypeOf({ rule: { type: 'percent_off', bp: 1 }, scope: items })).toBe('item_discount');
    expect(discountTypeOf({ rule: { type: 'fixed_price', sen: 1 }, scope: items })).toBe('different_price');
    expect(discountTypeOf({ rule: { type: 'buy_x_get_y', buyQty: 1, getQty: 1 }, scope: items })).toBe('bxgy_mixed');
    expect(discountTypeOf({ rule: { type: 'bundle_price', qty: 2, sen: 1 }, scope: items })).toBe('combo');
    expect(discountTypeOf({ rule: { type: 'bundle_price', qty: 2, sen: 1 }, scope: { kind: 'cart' } })).toBeNull();
  });
});

describe('validateCampaign', () => {
  const one = [cond()];
  it('accepts a base campaign and a custom one', () => {
    expect(validateCampaign(campaign(), one)).toEqual([]);
    expect(validateCampaign(custom({ daysOfWeek: [0, 6], startTime: '09:00', endTime: '18:00' }), one)).toEqual([]);
    expect(validateCampaign(campaign({ endsAt: null }), one)).toEqual([]);
  });
  it('accepts an end date equal to the start date', () => {
    expect(validateCampaign(campaign({ endsAt: base.startsAt }), one)).toEqual([]);
  });
  it('lets a draft have no conditions, but nothing else', () => {
    expect(validateCampaign(campaign({ isDraft: true }), [])).toEqual([]);
    expect(validateCampaign(campaign(), []).join()).toMatch(/at least one/i);
  });
  it('reports a bad condition with its number', () => {
    const errors = validateCampaign(campaign(), [cond(), cond({ rule: { type: 'percent_off', bp: 0 } })]);
    expect(errors.some((e) => e.startsWith('Condition 2:'))).toBe(true);
    expect(errors.some((e) => e.startsWith('Condition 1:'))).toBe(false);
  });
  const invalid: Array<[string, Partial<Campaign>]> = [
    ['blank name', { name: '  ' }],
    ['501-character description', { description: 'x'.repeat(501) }],
    ['endsAt < startsAt', { endsAt: '2026-11-01T00:00:00+08:00' }],
    ['startsAt without offset', { startsAt: '2026-11-10T00:00:00' }],
    ['endsAt date only', { endsAt: '2026-11-20' }],
    ['trigger that does not exist', { triggerType: 'x' as Campaign['triggerType'] }],
    ['custom without days or window', { timeLimitationType: 'custom' }],
    ['all_time with days', { daysOfWeek: [1] }],
    ['only startTime', { timeLimitationType: 'custom', startTime: '17:00' }],
    ['overnight window', { timeLimitationType: 'custom', startTime: '22:00', endTime: '02:00' }],
    ['equal times', { timeLimitationType: 'custom', startTime: '17:00', endTime: '17:00' }],
    ['bad time text', { timeLimitationType: 'custom', startTime: '5pm', endTime: '19:00' }],
    ['empty days', { timeLimitationType: 'custom', daysOfWeek: [] }],
    ['day 7', { timeLimitationType: 'custom', daysOfWeek: [7] }],
    ['unknown audience', { targetAudienceType: 'vip' as Campaign['targetAudienceType'] }],
    ['selected locations without ids', { locationScope: 'selected', locationIds: [] }],
    ['blank image', { promotionImage: ' ' }],
  ];
  it.each(invalid)('rejects %s', (_n, overrides) => {
    expect(validateCampaign(campaign(overrides), one).length).toBeGreaterThanOrEqual(1);
  });
  it('accepts a 500-character description', () => {
    expect(validateCampaign(campaign({ description: 'x'.repeat(500) }), one)).toEqual([]);
  });
});
