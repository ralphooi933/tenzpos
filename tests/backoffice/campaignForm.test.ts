import { describe, expect, it } from 'vitest';
import type { Campaign, Promotion } from '../../src/domain/types';
import { validateCondition } from '../../src/domain/promotions/schedule';
import {
  endsAtOf,
  fromCampaign,
  fromCondition,
  newCampaignForm,
  newCondition,
  periodText,
  toCampaignInput,
  toConditionInput,
  validateConditionForm,
  validateGeneral,
  validateTerms,
} from '../../src/backoffice/promotions/campaignForm';

const items = { kind: 'items' as const, variantIds: ['v1'], categoryIds: ['c1'] };
const mk = (p: Pick<Promotion, 'discountType' | 'rule' | 'scope'> & Partial<Promotion>): Promotion => ({
  id: 'p1', campaignId: 'camp', name: 'n', displayOrder: 0, optionalSettings: {}, ...p,
});

describe('campaign form conversions', () => {
  const cases: Promotion[] = [
    mk({ discountType: 'bill_discount', rule: { type: 'percent_off', bp: 1250 }, scope: { kind: 'cart' } }),
    mk({ discountType: 'bill_discount', rule: { type: 'amount_off', sen: 200 }, scope: { kind: 'cart' }, optionalSettings: { minSpendSen: 2000, capSen: 300 } }),
    mk({ discountType: 'item_discount', rule: { type: 'percent_off', bp: 1000 }, scope: items }),
    mk({ discountType: 'bxgy_same', rule: { type: 'bxgy_same', buyQty: 2, getQty: 1, reward: { type: 'free' } }, scope: items, optionalSettings: { maxSets: 2 } }),
    mk({ discountType: 'bxgy_different', rule: { type: 'bxgy_different', buyQty: 1, getQty: 1, reward: { type: 'percent', bp: 5000 }, rewardVariantIds: ['v2'], rewardCategoryIds: [] }, scope: items }),
    mk({ discountType: 'bxgy_mixed', rule: { type: 'buy_x_get_y', buyQty: 2, getQty: 1, reward: { type: 'fixed_price', sen: 100 } }, scope: items }),
    mk({ discountType: 'combo', rule: { type: 'bundle_price', qty: 3, sen: 800 }, scope: items }),
    mk({
      discountType: 'combo',
      rule: { type: 'combo_fixed', slots: [{ variantIds: ['v1'], categoryIds: [] }, { variantIds: [], categoryIds: ['c1'] }], sen: 600 },
      scope: { kind: 'items', variantIds: [], categoryIds: [] },
    }),
    mk({ discountType: 'different_price', rule: { type: 'fixed_price', sen: 350 }, scope: items }),
  ];

  it.each(cases.map((c, i) => [i, c] as const))('round-trips condition %i and stays valid', (_i, p) => {
    const form = fromCondition(p);
    expect(validateConditionForm(form)).toEqual({});
    const out = toConditionInput(form);
    expect(out).toMatchObject({ discountType: p.discountType, rule: p.rule, scope: p.scope, optionalSettings: p.optionalSettings });
    expect(validateCondition({ ...out, id: 'p1', campaignId: 'camp', displayOrder: 0 })).toEqual([]);
  });

  it('flags unfinished conditions per field', () => {
    expect(validateConditionForm(newCondition('combo'))).toMatchObject({ price: expect.any(String), set: expect.any(String) });
    expect(validateConditionForm(newCondition('bill_discount'))).toHaveProperty('value');
    const b = { ...newCondition('item_discount'), minOn: true };
    expect(validateConditionForm(b)).toMatchObject({ min: expect.any(String), set: expect.any(String), value: expect.any(String) });
  });

  it('treats an end date alone as running through that day, and a time as that moment', () => {
    const f = { ...newCampaignForm('2026-11-25'), endDate: '2026-11-30' };
    expect(endsAtOf(f)).toBe('2026-11-30T16:00:00.000Z');
    expect(endsAtOf({ ...f, endTime: '18:30' })).toBe('2026-11-30T10:30:00.000Z');
    expect(periodText(f)).toBe('25/11/2026 \u2013 30/11/2026');
    const input = toCampaignInput(f, null, { isDraft: false, promotionImage: null });
    expect(fromCampaign({ ...input, id: 'x', createdAt: '2026-01-01T00:00:00.000Z' })).toMatchObject({ endDate: '2026-11-30', endTime: '' });
  });

  it('keeps the current On/Off state on a full save; a new campaign starts On', () => {
    const f = { ...newCampaignForm('2026-11-25'), name: 'x' };
    const base = (active: boolean, isDraft: boolean) =>
      ({ id: 'c1', createdAt: '2026-01-01T00:00:00.000Z', ...toCampaignInput(f, null, { isDraft, promotionImage: null }), active }) as Campaign;
    expect(toCampaignInput(f, null, { isDraft: false, promotionImage: null }).active).toBe(true);
    // A duplicate (draft, Off) stays Off after a full save; an On draft stays On; an Off live one stays Off.
    expect(toCampaignInput(f, base(false, true), { isDraft: false, promotionImage: null }).active).toBe(false);
    expect(toCampaignInput(f, base(true, true), { isDraft: false, promotionImage: null }).active).toBe(true);
    expect(toCampaignInput(f, base(false, false), { isDraft: false, promotionImage: null }).active).toBe(false);
    // The wizard's switch overrides.
    expect(toCampaignInput(f, base(false, true), { isDraft: false, promotionImage: null, active: true }).active).toBe(true);
  });

  it('validates schedule and time limitation', () => {
    expect(validateGeneral({ ...newCampaignForm('2026-11-25'), name: 'x', endDate: '2026-11-01' })).toHaveProperty('endDate');
    expect(validateGeneral({ ...newCampaignForm(''), name: 'x' })).toHaveProperty('startDate');
    const custom = { ...newCampaignForm('2026-11-25'), timeType: 'custom' as const };
    expect(validateTerms(custom)).toHaveProperty('days');
    expect(validateTerms({ ...custom, from: '09:00' })).toHaveProperty('window');
    expect(validateTerms({ ...custom, from: '10:00', to: '09:00' })).toHaveProperty('window');
    expect(validateTerms({ ...custom, days: [6], from: '09:00', to: '12:00' })).toEqual({});
  });
});
