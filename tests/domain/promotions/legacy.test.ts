import { describe, expect, it } from 'vitest';
import {
  isLegacyCampaign,
  isLegacyPromotion,
  upgradeCampaign,
  upgradeLegacyPromotions,
  type LegacyCampaign,
  type LegacyPromotion,
} from '../../../src/domain/promotions/legacy';
import { validateCampaign, validateCondition } from '../../../src/domain/promotions/schedule';
import { makeCampaign, makeCondition } from '../../fixtures/catalog';

const promo = (id: string, over: Partial<LegacyPromotion> = {}): LegacyPromotion => ({
  id, name: id, rule: { type: 'percent_off', bp: 1000 }, scope: { kind: 'cart' },
  startsAt: '2026-11-01T00:00:00+08:00', endsAt: '2026-12-01T00:00:00+08:00',
  daysOfWeek: null, startTime: null, endTime: null, active: true, ...over,
});
const camp = (id: string, over: Partial<LegacyCampaign> = {}): LegacyCampaign => ({
  id, name: id, startsAt: '2026-11-01T00:00:00+08:00', endsAt: '2026-12-01T00:00:00+08:00',
  daysOfWeek: null, startTime: null, endTime: null, active: true, ...over,
});
const at = '2026-11-02T00:00:00.000Z';

describe('legacy row detection', () => {
  it('knows old rows from new ones', () => {
    expect(isLegacyPromotion(promo('a'))).toBe(true);
    expect(isLegacyPromotion(makeCondition('a', { type: 'percent_off', bp: 1 }, { kind: 'cart' }))).toBe(false);
    expect(isLegacyCampaign(camp('a'))).toBe(true);
    expect(isLegacyCampaign(makeCampaign())).toBe(false);
    expect(isLegacyPromotion(null)).toBe(false);
    expect(isLegacyCampaign(undefined)).toBe(false);
  });
});

describe('upgradeCampaign', () => {
  it('maps a plain schedule to all_time and a restricted one to custom', () => {
    expect(upgradeCampaign(camp('a'), at)).toMatchObject({ timeLimitationType: 'all_time', isDraft: false, createdAt: at, targetAudienceType: 'all' });
    expect(upgradeCampaign(camp('a', { daysOfWeek: [1] }), at).timeLimitationType).toBe('custom');
    expect(upgradeCampaign(camp('a', { startTime: '09:00', endTime: '10:00' }), at).timeLimitationType).toBe('custom');
  });
  it('produces campaigns that validate', () => {
    expect(validateCampaign(upgradeCampaign(camp('a', { daysOfWeek: [1, 2], startTime: '09:00', endTime: '10:00' }), at), [makeCondition('p', { type: 'percent_off', bp: 1 }, { kind: 'cart' })])).toEqual([]);
  });
});

describe('upgradeLegacyPromotions', () => {
  it('gives each promotion its own campaign and a valid condition', () => {
    const { promotions, campaigns } = upgradeLegacyPromotions(
      [
        promo('a'),
        promo('b', { rule: { type: 'buy_x_get_y', buyQty: 2, freeQty: 1 }, scope: { kind: 'items', variantIds: ['v'], categoryIds: [] } }),
        promo('c', { rule: { type: 'bundle_price', qty: 3, sen: 900 }, scope: { kind: 'items', variantIds: ['v'], categoryIds: [] } }),
        promo('d', { rule: { type: 'fixed_price', sen: 100 }, scope: { kind: 'items', variantIds: ['v'], categoryIds: [] } }),
      ],
      [],
      at,
    );
    expect(promotions.map((p) => [p.id, p.campaignId, p.discountType])).toEqual([
      ['a', 'cmp-a', 'bill_discount'],
      ['b', 'cmp-b', 'bxgy_mixed'],
      ['c', 'cmp-c', 'combo'],
      ['d', 'cmp-d', 'different_price'],
    ]);
    expect(promotions.every((p) => validateCondition(p).length === 0)).toBe(true);
    expect(promotions[1]!.rule).toEqual({ type: 'buy_x_get_y', buyQty: 2, getQty: 1, reward: { type: 'free' } });
    expect(campaigns.map((c) => c.id)).toEqual(['cmp-a', 'cmp-b', 'cmp-c', 'cmp-d']);
  });

  it('keeps a standalone promotion off when it was off', () => {
    const { campaigns } = upgradeLegacyPromotions([promo('a', { active: false })], [], at);
    expect(campaigns[0]!.active).toBe(false);
  });

  it('narrows a promotion in a campaign to the overlap of the two schedules', () => {
    const { campaigns, promotions } = upgradeLegacyPromotions(
      [promo('a', { campaignId: 'k', daysOfWeek: [1, 2, 3], startTime: '08:00', endTime: '18:00' })],
      [camp('k', { startsAt: '2026-11-10T00:00:00+08:00', endsAt: '2026-11-20T00:00:00+08:00', daysOfWeek: [2, 3, 4], startTime: '12:00', endTime: '20:00' })],
      at,
    );
    expect(promotions).toHaveLength(1);
    expect(campaigns.find((c) => c.id === 'cmp-a')).toMatchObject({
      startsAt: '2026-11-10T00:00:00+08:00', endsAt: '2026-11-20T00:00:00+08:00', daysOfWeek: [2, 3], startTime: '12:00', endTime: '18:00', active: true,
    });
    expect(campaigns.find((c) => c.id === 'k')).toBeDefined();
  });

  it('switches off when either side was off or the schedules never overlap', () => {
    const k = camp('k', { startsAt: '2026-11-10T00:00:00+08:00', endsAt: '2026-11-20T00:00:00+08:00' });
    const run = (p: LegacyPromotion, c: LegacyCampaign) => upgradeLegacyPromotions([p], [c], at).campaigns.find((x) => x.id === 'cmp-a')!;
    // a wide promotion in an off campaign stays in it (the campaign's switch is what applies)
    const stay = upgradeLegacyPromotions([promo('a', { campaignId: 'k' })], [{ ...k, active: false }], at);
    expect(stay.promotions[0]!.campaignId).toBe('k');
    expect(stay.campaigns.find((x) => x.id === 'cmp-a')).toBeUndefined();
    expect(run(promo('a', { campaignId: 'k', active: false }), k).active).toBe(false);
    expect(run(promo('a', { campaignId: 'k', startsAt: '2026-12-01T00:00:00+08:00', endsAt: '2026-12-10T00:00:00+08:00' }), k).active).toBe(false);
    expect(run(promo('a', { campaignId: 'k', daysOfWeek: [1] }), { ...k, daysOfWeek: [2] }).active).toBe(false);
    expect(run(promo('a', { campaignId: 'k', startTime: '08:00', endTime: '09:00' }), { ...k, startTime: '10:00', endTime: '11:00' }).active).toBe(false);
  });

  it('an empty overlap still yields a valid, switched-off campaign', () => {
    const k = camp('k', { startsAt: '2026-11-10T00:00:00+08:00', endsAt: '2026-11-20T00:00:00+08:00', daysOfWeek: [2] });
    const { campaigns, promotions } = upgradeLegacyPromotions([promo('a', { campaignId: 'k', daysOfWeek: [1] })], [k], at);
    const c = campaigns.find((x) => x.id === 'cmp-a')!;
    expect(validateCampaign(c, promotions)).toEqual([]);
  });

  it('keeps a promotion in its campaign when it ran at least as widely and was on', () => {
    const k = camp('k', { startsAt: '2026-11-10T00:00:00+08:00', endsAt: '2026-11-20T00:00:00+08:00' });
    const r = upgradeLegacyPromotions([promo('a', { campaignId: 'k' })], [k], at);
    expect(r.promotions[0]!.campaignId).toBe('k');
    expect(r.campaigns.map((c) => c.id)).toEqual(['k']);
  });

  it('an orphan (campaign gone) is off', () => {
    expect(upgradeLegacyPromotions([promo('a', { campaignId: 'gone' })], [], at).campaigns[0]!.active).toBe(false);
  });

  it('drops a promotion no discount type fits', () => {
    const { promotions, campaigns } = upgradeLegacyPromotions([promo('a', { rule: { type: 'bundle_price', qty: 2, sen: 1 }, scope: { kind: 'cart' } })], [], at);
    expect(promotions).toEqual([]);
    expect(campaigns).toEqual([]);
  });
});
