import type { Campaign, Promotion } from '../../domain/types';
import { validateCampaign } from '../../domain/promotions/schedule';
import { toCamel, toSnake } from '../../counter/sync/mapping';
import { ValidationError } from '../../counter/services/errors';
import { selectAll, type Row } from '../data/gateway';
import type { BoDeps } from '../deps';
import { loadCatalog } from './catalog';
import { assertUnchanged, snapshot } from './unchanged';

/** A campaign and its discount conditions, in display order. */
export interface CampaignWithConditions {
  campaign: Campaign;
  conditions: Promotion[];
}

/** What the back office saves: a campaign (id absent = new; createdAt is the server's). */
export type CampaignInput = Omit<Campaign, 'id' | 'createdAt'> & { id?: string };

/** One discount condition to save (id absent = new). Its campaign and display order come from the save. */
export type ConditionInput = Omit<Promotion, 'id' | 'campaignId' | 'displayOrder'> & { id?: string };

export interface CampaignAnalytics {
  /** Completed sales that applied one of the campaign's conditions. */
  salesCount: number;
  /** The totals of those sales, in sen. */
  revenueSen: number;
  /** What the conditions took off, in sen. */
  discountSen: number;
  /** Units on lines that carry a condition with a discount above 0. */
  unitsDiscounted: number;
}

const iso = (v: unknown): string => new Date(v as string).toISOString();

export function asCondition(r: Row): Promotion {
  const c = toCamel(r);
  return {
    id: c.id as string,
    campaignId: c.campaignId as string,
    name: c.name as string,
    discountType: c.discountType as Promotion['discountType'],
    displayOrder: c.displayOrder as number,
    rule: c.rule as Promotion['rule'],
    scope: c.scope as Promotion['scope'],
    optionalSettings: (c.optionalSettings as Promotion['optionalSettings'] | null) ?? {},
  };
}

export function asCampaign(r: Row): Campaign {
  const c = toCamel(r);
  return {
    id: c.id as string,
    name: c.name as string,
    description: (c.description as string | null) ?? '',
    triggerType: c.triggerType as Campaign['triggerType'],
    startsAt: iso(c.startsAt),
    endsAt: c.endsAt === null || c.endsAt === undefined ? null : iso(c.endsAt),
    timeLimitationType: c.timeLimitationType as Campaign['timeLimitationType'],
    daysOfWeek: (c.daysOfWeek as number[] | null) ?? null,
    startTime: (c.startTime as string | null) ?? null,
    endTime: (c.endTime as string | null) ?? null,
    targetAudienceType: c.targetAudienceType as Campaign['targetAudienceType'],
    targetAudienceConfig: (c.targetAudienceConfig as Record<string, unknown> | null) ?? {},
    locationScope: c.locationScope as Campaign['locationScope'],
    locationIds: (c.locationIds as string[] | null) ?? [],
    promotionImage: (c.promotionImage as string | null) ?? null,
    active: c.active as boolean,
    isDraft: c.isDraft as boolean,
    createdAt: iso(c.createdAt),
  };
}

const byOrder = (a: Promotion, b: Promotion): number => a.displayOrder - b.displayOrder || (a.id < b.id ? -1 : 1);

/** Every campaign with its conditions, newest first. */
export async function listCampaigns(deps: BoDeps): Promise<CampaignWithConditions[]> {
  const [campaigns, conditions] = await Promise.all([
    selectAll(deps.gw, 'campaigns', { order: [{ col: 'created_at', desc: true }, { col: 'name' }, { col: 'id' }] }),
    selectAll(deps.gw, 'promotions', { order: [{ col: 'campaign_id' }, { col: 'display_order' }, { col: 'id' }] }),
  ]);
  return grouped(campaigns, conditions);
}

/** Campaign rows and condition rows, put together. */
function grouped(campaigns: Row[], conditions: Row[]): CampaignWithConditions[] {
  const byCampaign = new Map<string, Promotion[]>();
  for (const row of conditions) {
    const p = asCondition(row);
    const list = byCampaign.get(p.campaignId);
    if (list) list.push(p);
    else byCampaign.set(p.campaignId, [p]);
  }
  return campaigns.map((r) => {
    const campaign = asCampaign(r);
    return { campaign, conditions: (byCampaign.get(campaign.id) ?? []).sort(byOrder) };
  });
}

/** One campaign with its conditions, or null when there is none with that id. */
export async function getCampaign(deps: BoDeps, id: string): Promise<CampaignWithConditions | null> {
  const [rows, conditions] = await Promise.all([
    selectAll(deps.gw, 'campaigns', { filters: [{ col: 'id', op: 'eq', value: id }] }),
    selectAll(deps.gw, 'promotions', { filters: [{ col: 'campaign_id', op: 'eq', value: id }] }),
  ]);
  if (rows.length === 0) return null;
  return { campaign: asCampaign(rows[0]!), conditions: conditions.map(asCondition).sort(byOrder) };
}

/** Every variant and category id a condition mentions must exist, and no variant may be a clearance one. */
async function checkCatalogRefs(deps: BoDeps, conditions: Promotion[]): Promise<void> {
  const variantIds = new Set<string>();
  const categoryIds = new Set<string>();
  const take = (s: { variantIds: string[]; categoryIds: string[] }): void => {
    s.variantIds.forEach((v) => variantIds.add(v));
    s.categoryIds.forEach((c) => categoryIds.add(c));
  };
  for (const p of conditions) {
    if (p.scope.kind === 'items') take(p.scope);
    if (p.rule.type === 'bxgy_different') take({ variantIds: p.rule.rewardVariantIds, categoryIds: p.rule.rewardCategoryIds });
    if (p.rule.type === 'combo_fixed') p.rule.slots.forEach(take);
  }
  if (variantIds.size === 0 && categoryIds.size === 0) return;
  const { variants, categories } = await loadCatalog(deps);
  const byId = new Map(variants.map((v) => [v.id, v]));
  const knownCategories = new Set(categories.map((c) => c.id));
  for (const vid of variantIds) {
    const v = byId.get(vid);
    if (!v) throw new ValidationError('Unknown variant in a discount condition');
    if (v.isClearance) throw new ValidationError(`${v.name}: clearance items are excluded from promotions`);
  }
  for (const cid of categoryIds) {
    if (!knownCategories.has(cid)) throw new ValidationError('Unknown category in a discount condition');
  }
}

function sameCampaign(now: CampaignWithConditions, input: CampaignInput, conditions: ConditionInput[]): boolean {
  const at = (v: unknown) => (typeof v === 'string' && v !== '' ? new Date(v).getTime() : null);
  const head = (c: CampaignInput) => [
    c.name.trim(), c.description ?? '', c.triggerType, at(c.startsAt), at(c.endsAt), c.timeLimitationType, c.daysOfWeek ?? null,
    c.startTime?.slice(0, 5) ?? null, c.endTime?.slice(0, 5) ?? null, c.targetAudienceType, c.targetAudienceConfig ?? {}, c.locationScope,
    c.locationIds ?? [], c.promotionImage ?? null, c.active, c.isDraft,
  ];
  const lines = (list: ConditionInput[]) => list.map((p) => [p.name.trim(), p.discountType, p.rule, p.scope, p.optionalSettings ?? {}]);
  return snapshot(head(now.campaign)) === snapshot(head(input)) && snapshot(lines(now.conditions)) === snapshot(lines(conditions));
}

/**
 * Saves a campaign and its conditions in one step: the campaign's conditions become exactly
 * `conditions` (listed ids updated, new ids added, the rest deleted), in that order. Validates
 * first (a draft may have no conditions); a bad save changes nothing.
 */
export async function saveCampaign(
  deps: BoDeps,
  input: CampaignInput,
  conditions: ConditionInput[],
  /** The campaign as the screen loaded it, when editing one. */
  was?: CampaignWithConditions,
): Promise<CampaignWithConditions> {
  const id = input.id ?? deps.newId();
  if (was) {
    const now = await getCampaign(deps, id);
    // Already stored as the form says (own save, answer lost): save again rather than blame someone else.
    if (!now || sameCampaign(now, input, conditions) === false) assertUnchanged(snapshot(was), now);
  }
  const name = input.name.trim();
  const campaign: Campaign = { ...input, id, name, createdAt: deps.now().toISOString() };
  const list: Promotion[] = conditions.map((c, i) => ({
    ...c,
    id: c.id ?? deps.newId(),
    campaignId: id,
    name: c.name.trim(),
    displayOrder: i,
  }));
  const errors = validateCampaign(campaign, list);
  if (errors.length > 0) throw new ValidationError(errors.join('; '));
  await checkCatalogRefs(deps, list);

  const saved = await deps.gw.rpc<{ campaign: Row; conditions: Row[] }>('bo_save_campaign', {
    p_campaign: toSnake({
      id,
      name,
      description: campaign.description,
      triggerType: campaign.triggerType,
      startsAt: campaign.startsAt,
      endsAt: campaign.endsAt,
      timeLimitationType: campaign.timeLimitationType,
      daysOfWeek: campaign.daysOfWeek,
      startTime: campaign.startTime,
      endTime: campaign.endTime,
      targetAudienceType: campaign.targetAudienceType,
      targetAudienceConfig: campaign.targetAudienceConfig,
      locationScope: campaign.locationScope,
      locationIds: campaign.locationIds,
      promotionImage: campaign.promotionImage,
      active: campaign.active,
      isDraft: campaign.isDraft,
    }),
    p_conditions: list.map((p) =>
      toSnake({ id: p.id, name: p.name, discountType: p.discountType, rule: p.rule, scope: p.scope, optionalSettings: p.optionalSettings }),
    ),
  });
  return { campaign: asCampaign(saved.campaign), conditions: saved.conditions.map(asCondition).sort(byOrder) };
}

export async function setCampaignActive(deps: BoDeps, id: string, active: boolean): Promise<void> {
  const rows = await deps.gw.update('campaigns', { active, updated_at: deps.now().toISOString() }, [
    { col: 'id', op: 'eq', value: id },
  ]);
  if (rows.length === 0) throw new Error('Campaign not found');
}

/** A copy (named "Copy of …" unless `name` is given) with new ids for the campaign and every condition, saved as a draft and switched off. */
export async function duplicateCampaign(deps: BoDeps, id: string, name?: string): Promise<CampaignWithConditions> {
  const source = await getCampaign(deps, id);
  if (!source) throw new Error('Campaign not found');
  const { id: _id, createdAt: _created, ...rest } = source.campaign;
  return saveCampaign(
    deps,
    { ...rest, name: name?.trim() || `Copy of ${source.campaign.name}`, active: false, isDraft: true },
    source.conditions.map(({ id: _cid, campaignId: _camp, displayOrder: _order, ...c }) => c),
  );
}

/** Deletes a campaign and its conditions (the tablets drop them on their next sync). Sales history keeps its ids. */
export async function deleteCampaign(deps: BoDeps, id: string): Promise<void> {
  const n = await deps.gw.remove('campaigns', [{ col: 'id', op: 'eq', value: id }]);
  if (n === 0) throw new Error('Campaign not found');
}

/** What the campaign did, from the sale lines that carry its conditions' ids (see bo_campaign_analytics). */
export async function campaignAnalytics(deps: BoDeps, id: string): Promise<CampaignAnalytics> {
  const r = await deps.gw.rpc<CampaignAnalytics>('bo_campaign_analytics', { p_campaign_id: id });
  return {
    salesCount: Number(r.salesCount),
    revenueSen: Number(r.revenueSen),
    discountSen: Number(r.discountSen),
    unitsDiscounted: Number(r.unitsDiscounted),
  };
}

/** Every campaign and every condition as flat lists. */
export async function listPricingRules(deps: BoDeps): Promise<{ campaigns: Campaign[]; promotions: Promotion[] }> {
  return flat(await listCampaigns(deps));
}

/** Campaign and condition rows as the flat lists pricing a cart (pre-orders) needs. */
export function pricingRulesOf(campaigns: Row[], conditions: Row[]): { campaigns: Campaign[]; promotions: Promotion[] } {
  return flat(grouped(campaigns, conditions));
}

function flat(rows: CampaignWithConditions[]): { campaigns: Campaign[]; promotions: Promotion[] } {
  return { campaigns: rows.map((r) => r.campaign), promotions: rows.flatMap((r) => r.conditions) };
}
