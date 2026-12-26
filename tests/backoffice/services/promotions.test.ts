import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import {
  campaignAnalytics,
  deleteCampaign,
  duplicateCampaign,
  getCampaign,
  listCampaigns,
  listPricingRules,
  saveCampaign,
  setCampaignActive,
  type CampaignInput,
  type ConditionInput,
} from '../../../src/backoffice/services/promotions';
import { saveCategory, saveItem, saveVariant, setClearance } from '../../../src/backoffice/services/catalog';
import { ValidationError } from '../../../src/counter/services/errors';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner } from '../helpers';

describe('campaigns service', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
  });

  async function seed() {
    const cat = await saveCategory(deps, { name: 'Bread', sortOrder: 1, active: true });
    const item = await saveItem(deps, { name: 'Loaf', categoryId: cat.id, sortOrder: 1, active: true });
    const base = await saveVariant(deps, {
      itemId: item.id, name: 'Whole', priceSen: 500, costSen: 200, lowStockThreshold: 0, active: true,
    });
    const other = await saveVariant(deps, {
      itemId: item.id, name: 'Rye', priceSen: 600, costSen: 250, lowStockThreshold: 0, active: true,
    });
    const clearance = (await setClearance(deps, base.id, { priceSen: 200 }))!;
    return { cat, item, base, other, clearance };
  }

  const camp = (over: Partial<CampaignInput> = {}): CampaignInput => ({
    name: 'Raya',
    description: 'Festive',
    triggerType: 'making_order',
    startsAt: '2026-11-25T16:00:00.000Z',
    endsAt: '2026-12-31T16:00:00.000Z',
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
    ...over,
  });
  const bill = (over: Partial<ConditionInput> = {}): ConditionInput => ({
    name: 'Bill 10%',
    discountType: 'bill_discount',
    rule: { type: 'percent_off', bp: 1000 },
    scope: { kind: 'cart' },
    optionalSettings: {},
    ...over,
  });
  const count = async (t: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ${t}`)).rows[0]!.n;

  it('saves a campaign with conditions in order and round-trips every field', async () => {
    const { base, cat } = await seed();
    const input = camp({
      timeLimitationType: 'custom', daysOfWeek: [1, 2, 3], startTime: '09:00', endTime: '18:00',
      promotionImage: 'https://x.test/a.png', targetAudienceType: 'member_segment', targetAudienceConfig: { segment: 'gold' },
      locationScope: 'selected', locationIds: ['kl'],
    });
    const conds: ConditionInput[] = [
      bill({ name: 'Second type first?' }),
      {
        name: 'Buy 2 get 1', discountType: 'bxgy_same',
        rule: { type: 'bxgy_same', buyQty: 2, getQty: 1, reward: { type: 'free' } },
        scope: { kind: 'items', variantIds: [base.id], categoryIds: [cat.id] },
        optionalSettings: { maxSets: 2, minSpendSen: 1000, capSen: 500 },
      },
    ];
    const saved = await saveCampaign(deps, input, conds);
    expect(saved.campaign).toMatchObject({ ...input, id: expect.any(String), createdAt: expect.any(String) });
    expect(saved.conditions.map((c) => [c.name, c.displayOrder, c.campaignId])).toEqual([
      ['Second type first?', 0, saved.campaign.id],
      ['Buy 2 get 1', 1, saved.campaign.id],
    ]);
    expect(saved.conditions[1]).toMatchObject({ discountType: 'bxgy_same', optionalSettings: { maxSets: 2, minSpendSen: 1000, capSen: 500 } });
    expect(await getCampaign(deps, saved.campaign.id)).toEqual(saved);
    expect(await listCampaigns(deps)).toEqual([saved]);
  });

  it('keeps a never-ending campaign (endsAt null)', async () => {
    const saved = await saveCampaign(deps, camp({ endsAt: null }), [bill()]);
    expect(saved.campaign.endsAt).toBeNull();
    expect((await getCampaign(deps, saved.campaign.id))!.campaign.endsAt).toBeNull();
  });

  it('replaces the conditions on edit: update listed ids, add new ones, delete the rest', async () => {
    const a = await saveCampaign(deps, camp(), [bill({ name: 'A' }), bill({ name: 'B', rule: { type: 'amount_off', sen: 100 } })]);
    const [ca, cb] = a.conditions;
    const b = await saveCampaign(deps, { ...camp({ name: 'Raya 2' }), id: a.campaign.id }, [
      bill({ name: 'C' }),
      { ...bill({ name: 'A renamed' }), id: ca!.id },
    ]);
    expect(b.campaign.id).toBe(a.campaign.id);
    expect(b.campaign.createdAt).toBe(a.campaign.createdAt);
    expect(b.conditions.map((c) => c.name)).toEqual(['C', 'A renamed']);
    expect(b.conditions[1]!.id).toBe(ca!.id);
    expect(b.conditions.some((c) => c.id === cb!.id)).toBe(false);
    expect(await count('promotions')).toBe(2);
    expect(await count('campaigns')).toBe(1);
  });

  it('lets a draft save with no conditions, but not a live campaign', async () => {
    const d = await saveCampaign(deps, camp({ isDraft: true, active: false }), []);
    expect(d.conditions).toEqual([]);
    await expect(saveCampaign(deps, camp({ name: 'Live' }), [])).rejects.toBeInstanceOf(ValidationError);
    expect(await count('campaigns')).toBe(1);
  });

  it.each<[string, Partial<CampaignInput>, string]>([
    ['blank name', { name: '  ' }, 'Name is required'],
    ['end before start', { endsAt: '2026-11-01T00:00:00.000Z' }, ''],
    ['overnight window', { timeLimitationType: 'custom', startTime: '18:00', endTime: '09:00' }, ''],
    ['start time alone', { timeLimitationType: 'custom', startTime: '09:00' }, ''],
    ['long description', { description: 'x'.repeat(501) }, ''],
  ])('rejects %s before any write', async (_n, over, msg) => {
    await seed();
    const rpc = vi.spyOn(deps.gw, 'rpc');
    const err = await saveCampaign(deps, camp(over), [bill()]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toContain(msg);
    expect(rpc).not.toHaveBeenCalled();
    expect(await count('campaigns')).toBe(0);
  });

  it('rejects a bad condition and writes nothing, even when the campaign is valid', async () => {
    const err = await saveCampaign(deps, camp(), [bill(), bill({ rule: { type: 'percent_off', bp: 0 } })]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toContain('Condition 2');
    expect(await count('campaigns')).toBe(0);
    expect(await count('promotions')).toBe(0);
  });

  it('rejects unknown variants and categories, including in a reward set and combo slot', async () => {
    const { cat, base } = await seed();
    const item = (variantIds: string[], categoryIds: string[]) => ({ kind: 'items', variantIds, categoryIds }) as const;
    const pct = { type: 'percent_off', bp: 100 } as const;
    await expect(
      saveCampaign(deps, camp(), [bill({ discountType: 'item_discount', rule: pct, scope: item(['nope'], []) })]),
    ).rejects.toThrow(/Unknown variant/);
    await expect(
      saveCampaign(deps, camp(), [bill({ discountType: 'item_discount', rule: pct, scope: item([], ['nope', cat.id]) })]),
    ).rejects.toThrow(/Unknown category/);
    await expect(
      saveCampaign(deps, camp(), [
        bill({
          discountType: 'bxgy_different',
          rule: { type: 'bxgy_different', buyQty: 1, getQty: 1, reward: { type: 'free' }, rewardVariantIds: ['ghost'], rewardCategoryIds: [] },
          scope: item([base.id], []),
        }),
      ]),
    ).rejects.toThrow(/Unknown variant/);
    await expect(
      saveCampaign(deps, camp(), [
        bill({
          discountType: 'combo',
          rule: { type: 'combo_fixed', sen: 100, slots: [{ variantIds: [base.id], categoryIds: [] }, { variantIds: ['ghost'], categoryIds: [] }] },
          scope: item([], []),
        }),
      ]),
    ).rejects.toThrow(/Unknown variant/);
    expect(await count('campaigns')).toBe(0);
  });

  it('rejects a clearance variant', async () => {
    const { clearance } = await seed();
    const err = await saveCampaign(deps, camp(), [
      bill({ discountType: 'item_discount', rule: { type: 'percent_off', bp: 100 }, scope: { kind: 'items', variantIds: [clearance.id], categoryIds: [] } }),
    ]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toMatch(/clearance items are excluded from promotions/);
    expect(await count('campaigns')).toBe(0);
  });

  it('switches a campaign off and on without deleting it', async () => {
    const a = await saveCampaign(deps, camp(), [bill()]);
    await setCampaignActive(deps, a.campaign.id, false);
    expect((await listCampaigns(deps))[0]!.campaign.active).toBe(false);
    await setCampaignActive(deps, a.campaign.id, true);
    expect((await listCampaigns(deps))[0]!.campaign.active).toBe(true);
    await expect(setCampaignActive(deps, 'nope', true)).rejects.toThrow('Campaign not found');
  });

  it('duplicates as "Copy of ...", draft and off, with new ids and the same conditions', async () => {
    const { base } = await seed();
    const a = await saveCampaign(deps, camp({ endsAt: null }), [
      bill(),
      bill({ name: 'Items', discountType: 'item_discount', rule: { type: 'amount_off', sen: 50 }, scope: { kind: 'items', variantIds: [base.id], categoryIds: [] } }),
    ]);
    const copy = await duplicateCampaign(deps, a.campaign.id);
    expect(copy.campaign.id).not.toBe(a.campaign.id);
    expect(copy.campaign).toMatchObject({ name: 'Copy of Raya', isDraft: true, active: false, endsAt: null, description: 'Festive' });
    expect(copy.conditions.map((c) => [c.name, c.discountType, c.rule, c.scope, c.displayOrder])).toEqual(
      a.conditions.map((c) => [c.name, c.discountType, c.rule, c.scope, c.displayOrder]),
    );
    expect(copy.conditions.every((c) => c.campaignId === copy.campaign.id && !a.conditions.some((o) => o.id === c.id))).toBe(true);
    expect(await count('campaigns')).toBe(2);
    expect(await count('promotions')).toBe(4);
    expect((await getCampaign(deps, a.campaign.id))).toEqual(a);
    await expect(duplicateCampaign(deps, 'nope')).rejects.toThrow('Campaign not found');
  });

  it('duplicating a copy keeps adding "Copy of"', async () => {
    const a = await saveCampaign(deps, camp(), [bill()]);
    const c1 = await duplicateCampaign(deps, a.campaign.id);
    const c2 = await duplicateCampaign(deps, c1.campaign.id);
    expect(c2.campaign.name).toBe('Copy of Copy of Raya');
  });

  it('deletes a campaign with its conditions', async () => {
    const a = await saveCampaign(deps, camp(), [bill(), bill({ name: 'x', rule: { type: 'amount_off', sen: 10 } })]);
    await saveCampaign(deps, camp({ name: 'Other' }), [bill()]);
    await deleteCampaign(deps, a.campaign.id);
    expect(await getCampaign(deps, a.campaign.id)).toBeNull();
    expect(await count('promotions')).toBe(1);
    expect((await listCampaigns(deps)).map((c) => c.campaign.name)).toEqual(['Other']);
    await expect(deleteCampaign(deps, a.campaign.id)).rejects.toThrow('Campaign not found');
  });

  it('lists campaigns newest first and flattens them for pricing', async () => {
    const a = await saveCampaign(deps, camp({ name: 'First' }), [bill()]);
    await new Promise((r) => setTimeout(r, 15));
    const b = await saveCampaign(deps, camp({ name: 'Second' }), [bill(), bill({ name: 'y', rule: { type: 'amount_off', sen: 10 } })]);
    const list = await listCampaigns(deps);
    expect(list.map((c) => c.campaign.id)).toEqual([b.campaign.id, a.campaign.id]);
    const flat = await listPricingRules(deps);
    expect(flat.campaigns).toHaveLength(2);
    expect(flat.promotions).toHaveLength(3);
  });

  it('reports zeros for a campaign nothing has sold under', async () => {
    const a = await saveCampaign(deps, camp(), [bill()]);
    expect(await campaignAnalytics(deps, a.campaign.id)).toEqual({ salesCount: 0, revenueSen: 0, discountSen: 0, unitsDiscounted: 0 });
  });
});
